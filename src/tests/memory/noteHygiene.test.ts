import request from 'supertest';
import { randomUUID } from 'crypto';
import { getDb, resetDb } from '../../lib/db';
import { createApp } from '../../app';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import { createNote, getNotesByFile, listNotes, retireNote } from '../../memory/noteStore';
import { getNoteHygiene, NOTE_HYGIENE_CONSTANTS } from '../../memory/noteHygiene';
import { normalizePathForRateLimit } from '../../middleware/rateLimiter';

describe('Curated Note Hygiene, Retirement, and Staleness Detection (NB-16)', () => {
  const originalEnv = { ...process.env };
  const testApiKey = 'hygiene_test_key_xyz789';
  let app: any;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_REQUIRE_API_KEY = '1';
    process.env.BRAIN_EMBED = 'none';

    resetDb();
    const db = getDb();
    db.prepare(`
      INSERT INTO api_keys (id, name, key, created_at)
      VALUES (?, 'hygiene-test-key', ?, datetime('now'))
    `).run(randomUUID(), testApiKey);

    verifyOrCreateStoreMeta();
    app = createApp();
  });

  afterEach(() => {
    resetDb();
    process.env = { ...originalEnv };
  });

  describe('retireNote() & /inject exclusion', () => {
    it('excludes retired notes from /inject while still returning them from GET /notes by default', async () => {
      const lesson = createNote({
        scope: 'project',
        projectId: 'hygiene-app',
        type: 'lesson',
        title: 'Stale lesson to retire',
        content: 'Old deployment quirk no longer applicable',
        files: ['src/deploy.ts'],
      });
      const activeFact = createNote({
        scope: 'project',
        projectId: 'hygiene-app',
        type: 'fact',
        title: 'Active architecture fact',
        content: 'Still true today',
        files: ['src/deploy.ts'],
      });

      const db = getDb();
      const embedBefore = (
        db.prepare(`SELECT COUNT(*) AS cnt FROM embed_queue WHERE record_id = ?`).get(lesson.id) as { cnt: number }
      ).cnt;

      const retired = retireNote(lesson.id);
      expect(retired.valid_until).toBeTruthy();

      // retireNote must NOT enqueue a Qdrant re-embed
      const embedAfter = (
        db.prepare(`SELECT COUNT(*) AS cnt FROM embed_queue WHERE record_id = ?`).get(lesson.id) as { cnt: number }
      ).cnt;
      expect(embedAfter).toBe(embedBefore);

      // /inject excludes retired note
      const injectRes = await request(app)
        .get('/inject?project_id=hygiene-app&limit=20')
        .set('Authorization', `Bearer ${testApiKey}`);
      expect(injectRes.status).toBe(200);
      expect(injectRes.body.lessons.map((n: any) => n.id)).not.toContain(lesson.id);
      expect(injectRes.body.notes.map((n: any) => n.id)).toContain(activeFact.id);

      // GET /notes still displays retired note by default (excludeExpired defaults to false)
      const notesRes = await request(app)
        .get('/notes?project_id=hygiene-app')
        .set('Authorization', `Bearer ${testApiKey}`);
      expect(notesRes.status).toBe(200);
      expect(notesRes.body.map((n: any) => n.id)).toContain(lesson.id);
      expect(notesRes.body.map((n: any) => n.id)).toContain(activeFact.id);

      // GET /notes?exclude_expired=true hides retired note
      const activeOnlyRes = await request(app)
        .get('/notes?project_id=hygiene-app&exclude_expired=true')
        .set('Authorization', `Bearer ${testApiKey}`);
      expect(activeOnlyRes.status).toBe(200);
      expect(activeOnlyRes.body.map((n: any) => n.id)).not.toContain(lesson.id);
      expect(activeOnlyRes.body.map((n: any) => n.id)).toContain(activeFact.id);

      // getNotesByFile / GET /files/:path/notes supports excludeExpired (default false)
      expect(getNotesByFile('src/deploy.ts', 'hygiene-app').map((n) => n.id)).toContain(lesson.id);
      expect(
        getNotesByFile('src/deploy.ts', 'hygiene-app', 50, { excludeExpired: true }).map((n) => n.id)
      ).not.toContain(lesson.id);

      const fileNotesRes = await request(app)
        .get('/files/src%2Fdeploy.ts/notes?project_id=hygiene-app&exclude_expired=true')
        .set('Authorization', `Bearer ${testApiKey}`);
      expect(fileNotesRes.status).toBe(200);
      expect(fileNotesRes.body.map((n: any) => n.id)).not.toContain(lesson.id);
      expect(fileNotesRes.body.map((n: any) => n.id)).toContain(activeFact.id);
    });

    it('is idempotent on already-past valid_until, clamps to future valid_from, and supports valid_until: null undo', () => {
      const earlierPast = '2025-01-15T12:00:00.000Z';
      const note = createNote({
        scope: 'project',
        projectId: 'hygiene-app',
        type: 'fact',
        title: 'Already expired note',
        content: 'Historical fact',
        valid_until: earlierPast,
      });

      // Calling retireNote on an already-past valid_until must NOT extend it
      const afterFirstRetire = retireNote(note.id);
      expect(afterFirstRetire.valid_until).toBe(earlierPast);

      const afterExplicitLater = retireNote(note.id, '2026-06-01T00:00:00Z');
      expect(afterExplicitLater.valid_until).toBe(earlierPast);

      // Undo retirement via valid_until: null restores active status
      const restored = retireNote(note.id, null);
      expect(restored.valid_until).toBeNull();
      expect(listNotes({ projectId: 'hygiene-app', excludeExpired: true }).map((n) => n.id)).toContain(note.id);

      // Future valid_from clamping: valid_until clamps to valid_from instead of going earlier
      const futureStart = '2099-05-01T00:00:00.000Z';
      const futureNote = createNote({
        scope: 'project',
        projectId: 'hygiene-app',
        type: 'workflow',
        title: 'Scheduled future policy',
        content: 'Takes effect in 2099',
        valid_from: futureStart,
      });
      const clamped = retireNote(futureNote.id);
      expect(clamped.valid_until).toBe(futureStart);
    });
  });

  describe('GET /notes/hygiene detection', () => {
    it('registers GET /notes/hygiene before GET /notes/:id and detects expired, sibling-head conflicts, and bounded overlaps excluding hot files', async () => {
      // 1. Expired note (project + global)
      const expiredProj = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'fact',
        title: 'Expired API fact',
        content: 'Old v1 endpoint',
        valid_until: '2025-01-01T00:00:00.000Z',
      });
      const expiredGlobal = createNote({
        scope: 'global',
        type: 'preference',
        title: 'Expired global preference',
        content: 'Old style',
        valid_until: '2025-02-01T00:00:00.000Z',
      });

      // 2. Sibling-head conflict (two active is_latest=1 notes superseding the same parent)
      const parent = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'architecture',
        title: 'Auth flow v1',
        content: 'Initial design',
      });
      const forkA = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'architecture',
        title: 'Auth flow v2 (Agent A)',
        content: 'JWT sessions',
        supersedes: parent.id,
      });
      const forkB = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'architecture',
        title: 'Auth flow v2 (Agent B)',
        content: 'Cookie sessions',
        supersedes: parent.id,
      });

      // 3. Potential file overlap (same project_id, same type, non-hot shared file)
      const overlapA = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'bug',
        title: 'Retry bug A',
        content: 'Retry timeout on socket reset',
        files: ['src/client/retry.ts'],
      });
      const overlapB = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'bug',
        title: 'Retry bug B',
        content: 'Backoff overflow on socket reset',
        files: ['src/client/retry.ts'],
      });
      // Different type on same file -> should NOT overlap
      createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'fact',
        title: 'Retry file overview',
        content: 'Module overview',
        files: ['src/client/retry.ts'],
      });
      // Different subproject with same file & type -> should NOT overlap
      createNote({
        scope: 'project',
        projectId: 'acme',
        type: 'bug',
        title: 'Root retry bug',
        content: 'Different project_id',
        files: ['src/client/retry.ts'],
      });
      // Global notes sharing a file -> excluded from potential overlaps
      createNote({
        scope: 'global',
        type: 'bug',
        title: 'Global file bug 1',
        content: 'A',
        files: ['src/shared.ts'],
      });
      createNote({
        scope: 'global',
        type: 'bug',
        title: 'Global file bug 2',
        content: 'B',
        files: ['src/shared.ts'],
      });

      // 4. Hot file referenced by > HOT_FILE_MAX_ACTIVE_NOTES active notes -> excluded from overlaps
      const hotCount = NOTE_HYGIENE_CONSTANTS.HOT_FILE_MAX_ACTIVE_NOTES + 1;
      for (let i = 0; i < hotCount; i++) {
        createNote({
          scope: 'project',
          projectId: 'acme/api',
          type: 'pattern',
          title: `Hot hub note ${i}`,
          content: `Touches hub file ${i}`,
          files: ['src/hub/index.ts'],
        });
      }

      const res = await request(app)
        .get('/notes/hygiene?project_id=acme/api')
        .set('Authorization', `Bearer ${testApiKey}`);

      expect(res.status).toBe(200);
      expect(res.body.thresholds.hot_file_max_active_notes).toBe(NOTE_HYGIENE_CONSTANTS.HOT_FILE_MAX_ACTIVE_NOTES);

      // Expired includes project + global (include_global default true)
      const expiredIds = res.body.expired.map((n: any) => n.id);
      expect(expiredIds).toContain(expiredProj.id);
      expect(expiredIds).toContain(expiredGlobal.id);

      // Sibling-head conflict caught for parent with both active heads
      expect(res.body.sibling_head_conflicts).toHaveLength(1);
      expect(res.body.sibling_head_conflicts[0].parent_id).toBe(parent.id);
      const headIds = res.body.sibling_head_conflicts[0].heads.map((h: any) => h.id);
      expect(headIds).toEqual(expect.arrayContaining([forkA.id, forkB.id]));

      // Potential overlaps: ONLY (overlapA, overlapB) on src/client/retry.ts — hot file & cross-subproject & global excluded
      expect(res.body.potential_overlaps).toHaveLength(1);
      expect(res.body.potential_overlaps[0].label).toBe('potential overlap');
      expect(res.body.potential_overlaps[0].project_id).toBe('acme/api');
      expect(res.body.potential_overlaps[0].type).toBe('bug');
      expect(res.body.potential_overlaps[0].shared_files).toEqual(['src/client/retry.ts']);
      expect([res.body.potential_overlaps[0].note_a.id, res.body.potential_overlaps[0].note_b.id].sort()).toEqual(
        [overlapA.id, overlapB.id].sort()
      );
    });

    it('rejects unauthenticated GET /notes/hygiene with 401 and honors overlapLimit cap', async () => {
      const unauth = await request(app).get('/notes/hygiene');
      expect(unauth.status).toBe(401);

      // Create 3 same-type notes on a non-hot file -> 3 pairs, cap to 1
      for (let i = 0; i < 3; i++) {
        createNote({
          scope: 'project',
          projectId: 'cap-proj',
          type: 'fact',
          title: `Note ${i}`,
          content: `Content ${i}`,
          files: ['src/single.ts'],
        });
      }

      const capped = getNoteHygiene({ projectId: 'cap-proj', overlapLimit: 1 });
      expect(capped.potential_overlaps).toHaveLength(1);
      expect(capped.truncated.potential_overlaps).toBe(true);
    });

    it('enforces Rule 4 sibling-project isolation and Rule 7 user_id isolation across expired, sibling_head_conflicts, and potential_overlaps', async () => {
      // --- Rule 4: Cross-project sibling-head isolation ---
      const sharedParent = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'architecture',
        title: 'Base API spec',
        content: 'v1',
      });
      // One head in acme/api, one head in sibling acme/web -> NOT a conflict inside acme/api
      const apiHeadOnly = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'architecture',
        title: 'API head',
        content: 'v2 api',
        supersedes: sharedParent.id,
      });
      createNote({
        scope: 'project',
        projectId: 'acme/web',
        type: 'architecture',
        title: 'Web sibling head (must not leak)',
        content: 'v2 web',
        supersedes: sharedParent.id,
      });

      // Another parent with 2 heads in acme/api PLUS 1 head in acme/web -> only the 2 acme/api heads may appear
      const parent2 = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'fact',
        title: 'Parent 2',
        content: 'v1',
      });
      const p2ApiA = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'fact',
        title: 'P2 API A',
        content: 'a',
        supersedes: parent2.id,
      });
      const p2ApiB = createNote({
        scope: 'project',
        projectId: 'acme/api',
        type: 'fact',
        title: 'P2 API B',
        content: 'b',
        supersedes: parent2.id,
      });
      const p2WebLeak = createNote({
        scope: 'project',
        projectId: 'acme/web',
        type: 'fact',
        title: 'P2 Web Leak',
        content: 'web',
        supersedes: parent2.id,
      });

      const projRes = await request(app)
        .get('/notes/hygiene?project_id=acme/api&include_global=false')
        .set('Authorization', `Bearer ${testApiKey}`);
      expect(projRes.status).toBe(200);
      expect(projRes.body.sibling_head_conflicts).toHaveLength(1);
      expect(projRes.body.sibling_head_conflicts[0].parent_id).toBe(parent2.id);
      const returnedHeadIds = projRes.body.sibling_head_conflicts[0].heads.map((h: any) => h.id);
      expect(returnedHeadIds.sort()).toEqual([p2ApiA.id, p2ApiB.id].sort());
      expect(returnedHeadIds).not.toContain(p2WebLeak.id);
      expect(returnedHeadIds).not.toContain(apiHeadOnly.id);

      // --- Rule 7: user_id isolation across ALL THREE sections ---
      // 1. Expired notes for alice vs bob
      const aliceExpired = createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'alice',
        type: 'fact',
        title: 'Alice expired',
        content: 'old alice',
        valid_until: '2025-01-01T00:00:00.000Z',
      });
      const bobExpired = createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'bob',
        type: 'fact',
        title: 'Bob expired (must not leak)',
        content: 'old bob',
        valid_until: '2025-01-01T00:00:00.000Z',
      });

      // 2. Sibling heads: cross-user fork (1 alice + 1 bob) must NOT conflict for alice;
      //    alice's 2-head fork + 1 bob head must ONLY return alice's 2 heads
      const crossUserParent = createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'alice',
        type: 'pattern',
        title: 'Cross-user parent',
        content: 'base',
      });
      createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'alice',
        type: 'pattern',
        title: 'Alice single head',
        content: 'a',
        supersedes: crossUserParent.id,
      });
      createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'bob',
        type: 'pattern',
        title: 'Bob head (must not leak)',
        content: 'b',
        supersedes: crossUserParent.id,
      });

      const aliceForkParent = createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'alice',
        type: 'pattern',
        title: 'Alice fork parent',
        content: 'base',
      });
      const aliceHead1 = createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'alice',
        type: 'pattern',
        title: 'Alice head 1',
        content: 'h1',
        supersedes: aliceForkParent.id,
      });
      const aliceHead2 = createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'alice',
        type: 'pattern',
        title: 'Alice head 2',
        content: 'h2',
        supersedes: aliceForkParent.id,
      });
      const bobExtraHead = createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'bob',
        type: 'pattern',
        title: 'Bob extra head (must not leak)',
        content: 'hb',
        supersedes: aliceForkParent.id,
      });

      // 3. Potential file overlaps: cross-user & null-user notes must NOT pair with alice
      createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'alice',
        type: 'bug',
        title: 'Alice cross-file bug',
        content: 'a',
        files: ['src/cross-user.ts'],
      });
      createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'bob',
        type: 'bug',
        title: 'Bob cross-file bug (must not leak)',
        content: 'b',
        files: ['src/cross-user.ts'],
      });
      createNote({
        scope: 'project',
        projectId: 'iso-proj',
        type: 'bug',
        title: 'Null-user cross-file bug (must not leak)',
        content: 'n',
        files: ['src/cross-user.ts'],
      });
      const aliceOv1 = createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'alice',
        type: 'bug',
        title: 'Alice overlap 1',
        content: 'o1',
        files: ['src/alice-only.ts'],
      });
      const aliceOv2 = createNote({
        scope: 'project',
        projectId: 'iso-proj',
        userId: 'alice',
        type: 'bug',
        title: 'Alice overlap 2',
        content: 'o2',
        files: ['src/alice-only.ts'],
      });

      const aliceRes = await request(app)
        .get('/notes/hygiene?project_id=iso-proj&user_id=alice&include_global=false')
        .set('Authorization', `Bearer ${testApiKey}`);
      expect(aliceRes.status).toBe(200);

      // Expired: only aliceExpired
      expect(aliceRes.body.expired.map((n: any) => n.id)).toEqual([aliceExpired.id]);
      expect(aliceRes.body.expired.map((n: any) => n.id)).not.toContain(bobExpired.id);

      // Sibling-head conflicts: only aliceForkParent with aliceHead1 & aliceHead2
      expect(aliceRes.body.sibling_head_conflicts).toHaveLength(1);
      expect(aliceRes.body.sibling_head_conflicts[0].parent_id).toBe(aliceForkParent.id);
      const aliceConflictHeads = aliceRes.body.sibling_head_conflicts[0].heads.map((h: any) => h.id);
      expect(aliceConflictHeads.sort()).toEqual([aliceHead1.id, aliceHead2.id].sort());
      expect(aliceConflictHeads).not.toContain(bobExtraHead.id);

      // Potential overlaps: only (aliceOv1, aliceOv2) on src/alice-only.ts
      expect(aliceRes.body.potential_overlaps).toHaveLength(1);
      expect(aliceRes.body.potential_overlaps[0].shared_files).toEqual(['src/alice-only.ts']);
      expect(
        [
          aliceRes.body.potential_overlaps[0].note_a.id,
          aliceRes.body.potential_overlaps[0].note_b.id,
        ].sort()
      ).toEqual([aliceOv1.id, aliceOv2.id].sort());
    });

    it('rejects repeated string query params on GET /notes/hygiene with 400 SCHEMA_INVALID', async () => {
      const res = await request(app)
        .get('/notes/hygiene?project_id=a&project_id=b')
        .set('Authorization', `Bearer ${testApiKey}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('SCHEMA_INVALID');
    });
  });

  describe('Dashboard CSRF-protected retire & supersede wrappers + rate limiter rules', () => {
    it('enforces exact checkDashboardCsrf rejection on /dashboard/api/notes/:id/{retire,supersede}', async () => {
      const note = createNote({
        scope: 'project',
        projectId: 'csrf-proj',
        type: 'fact',
        title: 'Protected note',
        content: 'Must require CSRF check',
      });

      // Cross-origin without X-Requested-With and non-JSON content-type -> 403 CSRF_REJECTED
      const csrfRetire = await request(app)
        .post(`/dashboard/api/notes/${note.id}/retire`)
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('Origin', 'https://evil.example')
        .set('Host', '127.0.0.1:3737')
        .set('Content-Type', 'text/plain')
        .send('{}');
      expect(csrfRetire.status).toBe(403);
      expect(csrfRetire.body.error.code).toBe('CSRF_REJECTED');

      const csrfSupersede = await request(app)
        .post(`/dashboard/api/notes/${note.id}/supersede`)
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('Origin', 'https://evil.example')
        .set('Host', '127.0.0.1:3737')
        .set('Content-Type', 'text/plain')
        .send('{"title":"Hijacked"}');
      expect(csrfSupersede.status).toBe(403);
      expect(csrfSupersede.body.error.code).toBe('CSRF_REJECTED');

      // Invalid Origin header -> 403 CSRF_REJECTED
      const invalidOriginRes = await request(app)
        .post(`/dashboard/api/notes/${note.id}/retire`)
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('Origin', 'not-a-valid-url')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({});
      expect(invalidOriginRes.status).toBe(403);
      expect(invalidOriginRes.body.error.code).toBe('CSRF_REJECTED');
    });

    it('returns 409 on dashboard supersede when parent already has is_latest = 0, and supports retire + undo', async () => {
      const parent = createNote({
        scope: 'project',
        projectId: 'dash-proj',
        type: 'architecture',
        title: 'Initial note',
        content: 'v1 content',
        files: ['src/core.ts'],
      });

      // Retire via dashboard API
      const retireRes = await request(app)
        .post(`/dashboard/api/notes/${parent.id}/retire`)
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({});
      expect(retireRes.status).toBe(200);
      expect(retireRes.body.note.valid_until).toBeTruthy();

      // Undo retire via valid_until: null
      const undoRes = await request(app)
        .post(`/dashboard/api/notes/${parent.id}/retire`)
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ valid_until: null });
      expect(undoRes.status).toBe(200);
      expect(undoRes.body.note.valid_until).toBeNull();

      // First supersede succeeds (201) and strictly inherits parent scope/project_id
      const firstSup = await request(app)
        .post(`/dashboard/api/notes/${parent.id}/supersede`)
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({
          scope: 'project',
          project_id: 'hijack-other-proj',
          title: 'Updated note v2',
          content: 'v2 content',
        });
      expect(firstSup.status).toBe(201);
      expect(firstSup.body.note.supersedes).toBe(parent.id);
      expect(firstSup.body.note.scope).toBe('project');
      expect(firstSup.body.note.project_id).toBe('dash-proj');
      expect(firstSup.body.note.version).toBe(2);
      expect(firstSup.body.superseded_id).toBe(parent.id);

      // Second supersede on same non-latest parent returns 409 ALREADY_SUPERSEDED
      const secondSup = await request(app)
        .post(`/dashboard/api/notes/${parent.id}/supersede`)
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ title: 'Stale double-click fork', content: 'Should fail' });
      expect(secondSup.status).toBe(409);
      expect(secondSup.body.error.code).toBe('ALREADY_SUPERSEDED');
    });

    it('restores a prior future valid_until on Dashboard Retire Undo (restore: true) while keeping normal retire idempotent', async () => {
      const futureExpiry = '2027-06-01T00:00:00.000Z';
      const note = createNote({
        scope: 'project',
        projectId: 'undo-future-proj',
        type: 'fact',
        title: 'Future-dated active note',
        content: 'Valid until mid-2027',
        valid_until: futureExpiry,
      });

      // Retire now -> valid_until moves to <= now and note disappears from /inject
      const retireRes = await request(app)
        .post(`/dashboard/api/notes/${note.id}/retire`)
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({});
      expect(retireRes.status).toBe(200);
      const retiredUntil = retireRes.body.note.valid_until;
      expect(retiredUntil).not.toBe(futureExpiry);

      const injectAfterRetire = await request(app)
        .get('/inject?project_id=undo-future-proj')
        .set('Authorization', `Bearer ${testApiKey}`);
      expect(injectAfterRetire.body.notes.map((n: any) => n.id)).not.toContain(note.id);

      // Normal retire call (without restore: true) must remain idempotent and NOT extend already-past valid_until
      const idempotentRes = await request(app)
        .post(`/dashboard/api/notes/${note.id}/retire`)
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ valid_until: futureExpiry });
      expect(idempotentRes.status).toBe(200);
      expect(idempotentRes.body.note.valid_until).toBe(retiredUntil);

      // Dashboard Undo sends restore: true -> atomically restores original future valid_until
      const undoRes = await request(app)
        .post(`/dashboard/api/notes/${note.id}/retire`)
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ valid_until: futureExpiry, restore: true });
      expect(undoRes.status).toBe(200);
      expect(undoRes.body.note.valid_until).toBe(futureExpiry);

      const injectAfterUndo = await request(app)
        .get('/inject?project_id=undo-future-proj')
        .set('Authorization', `Bearer ${testApiKey}`);
      expect(injectAfterUndo.body.notes.map((n: any) => n.id)).toContain(note.id);
    });

    it('normalizes rate-limiter paths properly for /notes/hygiene and dashboard note action routes', () => {
      expect(normalizePathForRateLimit('/notes/hygiene')).toBe('/notes/hygiene');
      expect(normalizePathForRateLimit('/notes/note_abc123')).toBe('/notes/:id');
      expect(normalizePathForRateLimit('/dashboard/api/notes/note_abc123/retire')).toBe(
        '/dashboard/api/notes/:id/retire'
      );
      expect(normalizePathForRateLimit('/dashboard/api/notes/note_abc123/supersede')).toBe(
        '/dashboard/api/notes/:id/supersede'
      );
    });

    it('serves Long Term hygiene UI controls in /dashboard and /dashboard/app.js without innerHTML', async () => {
      const htmlRes = await request(app).get('/dashboard');
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.text).toContain('id="btnNotesPillExpired"');
      expect(htmlRes.text).toContain('id="btnNotesPillConflicts"');
      expect(htmlRes.text).toContain('id="btnNotesPillOverlaps"');
      expect(htmlRes.text).toContain('id="hygieneBannerContainer"');

      const jsRes = await request(app).get('/dashboard/app.js');
      expect(jsRes.status).toBe(200);
      expect(jsRes.text).toContain('/notes/hygiene');
      expect(jsRes.text).toContain('/dashboard/api/notes/');
      expect(jsRes.text).toContain('POTENTIAL OVERLAP');
      expect(jsRes.text).toContain('SIBLING CONFLICT');
      expect(jsRes.text).not.toMatch(/\.innerHTML\s*=/);
    });
  });
});
