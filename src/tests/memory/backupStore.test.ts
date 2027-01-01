import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { getDb, getDbPath, resetDb, withIsolatedDb } from '../../lib/db';
import { openDatabase } from '../../lib/sqlite';
import { createNote } from '../../memory/noteStore';
import { createAction } from '../../memory/actionStore';
import { linkEntities, upsertEntity } from '../../memory/graphStore';
import { startSession } from '../../memory/sessionStore';
import { captureTrajectories } from '../../memory/trajectoryStore';
import { upsertFailurePattern } from '../../memory/failurePatternStore';
import {
  BACKUP_FILENAME_REGEX,
  BackupError,
  buildReadOnlyExport,
  createBackupSnapshot,
  formatExportMarkdown,
  listBackups,
  resolveBackupsDir,
  verifySqliteIntegrityReadOnly,
} from '../../memory/backupStore';

describe('backupStore — online VACUUM INTO backups & paged read-only exports', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    resetDb();
    process.env = { ...originalEnv };
  });

  it('creates an atomic verified SQLite snapshot via withIsolatedDb() with 0700 dir and 0600 file perms', () => {
    withIsolatedDb(() => {
      const note = createNote({
        scope: 'project',
        project_id: 'alpha',
        type: 'fact',
        title: 'Backup snapshot test note',
        content: 'Persisted before VACUUM INTO snapshot',
      });

      const result = createBackupSnapshot();
      expect(result.name).toMatch(BACKUP_FILENAME_REGEX);
      expect(result.size_bytes).toBeGreaterThan(0);
      expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(result.retention_keep).toBe(7);
      expect(result.pruned).toEqual([]);

      const backupsDir = resolveBackupsDir();
      const backupFile = path.join(backupsDir, result.name);
      expect(fs.existsSync(backupFile)).toBe(true);
      expect(fs.existsSync(`${backupFile}.tmp`)).toBe(false);

      // Verify POSIX permissions on Linux/macOS
      if (process.platform !== 'win32') {
        expect(fs.statSync(backupsDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(backupFile).mode & 0o777).toBe(0o600);
      }

      // Verify snapshot integrity and content via read-only handle
      verifySqliteIntegrityReadOnly(backupFile);
      const ro = openDatabase(backupFile, { readOnly: true });
      try {
        const row = ro.prepare('SELECT id, title FROM notes WHERE id = ?').get(note.id) as
          | { id: string; title: string }
          | undefined;
        expect(row).toEqual({ id: note.id, title: 'Backup snapshot test note' });
      } finally {
        ro.close();
      }

      const listed = listBackups();
      expect(listed).toHaveLength(1);
      expect(listed[0].name).toBe(result.name);
    });
  });

  it('handles sub-second filename collisions cleanly without overwriting earlier snapshots', () => {
    withIsolatedDb(() => {
      createNote({
        scope: 'global',
        type: 'fact',
        title: 'Collision test',
        content: 'v1',
      });

      const fixedNow = new Date('2026-12-18T04:15:30.456Z');
      const r1 = createBackupSnapshot({ now: fixedNow });
      const r2 = createBackupSnapshot({ now: fixedNow });
      const r3 = createBackupSnapshot({ now: fixedNow });

      expect(r1.name).toBe('brain-20261218-041530.db');
      expect(r2.name).toBe('brain-20261218-041530-456.db');
      expect(r3.name).toBe('brain-20261218-041530-1.db');
      for (const r of [r1, r2, r3]) {
        expect(r.name).toMatch(BACKUP_FILENAME_REGEX);
      }
      expect(new Set([r1.name, r2.name, r3.name]).size).toBe(3);
      expect(listBackups()).toHaveLength(3);
    });
  });

  it('escapes single quotes in resolved DB directory paths during VACUUM INTO', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brain-quote-'dir'-"));
    try {
      process.env.DATABASE_URL = path.join(tmpRoot, 'brain.db');
      resetDb();
      createNote({
        scope: 'global',
        type: 'fact',
        title: 'Quoted path note',
        content: 'Ensures single quotes in base path do not break VACUUM INTO',
      });

      const result = createBackupSnapshot();
      expect(result.name).toMatch(BACKUP_FILENAME_REGEX);
      const fullPath = path.join(resolveBackupsDir(), result.name);
      verifySqliteIntegrityReadOnly(fullPath);
    } finally {
      resetDb();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('leaves no partial or final file when VACUUM INTO fails', () => {
    withIsolatedDb(() => {
      getDb();
      const backupsDir = resolveBackupsDir();

      expect(() =>
        createBackupSnapshot({
          beforeVacuum: (tmpPath) => {
            // Pre-creating tmpPath causes SQLite VACUUM INTO to fail ("output file already exists")
            fs.writeFileSync(tmpPath, 'corrupt partial placeholder');
          },
        })
      ).toThrow();

      // No final .db file exists (and .tmp artifact cleaned up)
      expect(listBackups()).toEqual([]);
      const entries = fs.readdirSync(backupsDir);
      expect(entries.filter((e) => e.endsWith('.db'))).toEqual([]);
      expect(entries.filter((e) => e.endsWith('.tmp'))).toEqual([]);
    });
  });

  it('rejects backup with 507 when available disk space is insufficient', () => {
    withIsolatedDb(() => {
      getDb();
      try {
        createBackupSnapshot({ getAvailableBytes: () => 128 });
        throw new Error('expected insufficient disk space error');
      } catch (err) {
        expect(err).toBeInstanceOf(BackupError);
        expect((err as BackupError).status).toBe(507);
        expect((err as BackupError).code).toBe('INSUFFICIENT_DISK_SPACE');
      }
      expect(listBackups()).toEqual([]);
    });
  });

  it('enforces BRAIN_BACKUP_KEEP retention and prunes oldest backups', () => {
    withIsolatedDb(() => {
      getDb();
      process.env.BRAIN_BACKUP_KEEP = '2';

      const baseMs = Date.parse('2026-12-18T01:00:00.000Z');
      const createdNames: string[] = [];
      for (let i = 0; i < 4; i++) {
        const res = createBackupSnapshot({ now: new Date(baseMs + i * 1000) });
        createdNames.push(res.name);
        // Space mtimes deterministically so newest-first sort is unambiguous
        const filePath = path.join(resolveBackupsDir(), res.name);
        const ts = new Date(baseMs + i * 10_000);
        fs.utimesSync(filePath, ts, ts);
      }

      const remaining = listBackups().map((b) => b.name);
      expect(remaining).toHaveLength(2);
      expect(remaining).toEqual([createdNames[3], createdNames[2]]);
    });
  });

  it('sweeps orphan crash .tmp files and protects the just-created snapshot from pruning', () => {
    withIsolatedDb(() => {
      getDb();
      const backupsDir = resolveBackupsDir();
      fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });

      // Plant an orphan .tmp left by a simulated SIGKILL crash
      const orphanTmp = path.join(backupsDir, 'brain-20261201-000000.db.tmp');
      fs.writeFileSync(orphanTmp, 'orphan partial file');

      // Create an older backup whose mtime is stepped far into the future (clock skew)
      const first = createBackupSnapshot({ now: new Date('2026-12-18T01:00:00.000Z'), keep: 1 });
      const firstPath = path.join(backupsDir, first.name);
      const futureTime = new Date(Date.now() + 3_600_000);
      fs.utimesSync(firstPath, futureTime, futureTime);

      // Orphan .tmp must be gone after the first backup
      expect(fs.existsSync(orphanTmp)).toBe(false);

      // Second backup with keep=1 must keep the just-created snapshot, not prune it
      const second = createBackupSnapshot({ now: new Date('2026-12-18T01:01:00.000Z'), keep: 1 });
      const remaining = listBackups().map((b) => b.name);
      expect(remaining).toEqual([second.name]);
      expect(second.pruned).toEqual([first.name]);
    });
  });

  it('rejects :memory: databases with status 400', () => {
    process.env.DATABASE_URL = ':memory:';
    resetDb();
    getDb();

    try {
      createBackupSnapshot();
      throw new Error('expected 400 for :memory:');
    } catch (err) {
      expect(err).toBeInstanceOf(BackupError);
      expect((err as BackupError).status).toBe(400);
      expect((err as BackupError).code).toBe('MEMORY_DB_UNSUPPORTED');
    }
  });

  it('exports >200 rows without truncation, strips embedding BLOBs, and strictly excludes api_keys', () => {
    withIsolatedDb(() => {
      const db = getDb();

      // Seed an API key that MUST NEVER appear in any export
      const secretKeyHash = 'super_secret_api_key_hash_do_not_export_999';
      db.prepare(`INSERT INTO api_keys (id, name, key) VALUES (?, ?, ?)`).run(
        'key-secret-1',
        'secret-prod-key',
        secretKeyHash
      );

      const dummyBlob = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);

      // Seed 215 notes, 215 actions, and 215 entities (>200 limit clamp!)
      for (let i = 0; i < 215; i++) {
        const note = createNote({
          scope: 'project',
          project_id: 'scale-proj',
          type: 'fact',
          title: `Note #${i}`,
          content: `Content for note ${i}`,
          concepts: [`concept-${i % 5}`],
          files: [`src/file-${i % 5}.ts`],
        });
        db.prepare('UPDATE notes SET embedding = ? WHERE id = ?').run(dummyBlob, note.id);

        const action = createAction({
          scope: 'project',
          project_id: 'scale-proj',
          title: `Action #${i}`,
        });
        db.prepare('UPDATE actions SET embedding = ? WHERE id = ?').run(dummyBlob, action.id);

        const entity = upsertEntity({
          scope: 'project',
          project_id: 'scale-proj',
          entity_type: 'tool',
          name: `Tool-${i}`,
        });
        db.prepare('UPDATE entities SET embedding = ? WHERE id = ?').run(dummyBlob, entity.id);
      }

      // Also seed a trajectory with an embedding BLOB
      const trajRes = captureTrajectories([
        {
          scope: 'project',
          projectId: 'scale-proj',
          taskType: 'build',
          description: 'Large build trajectory',
          success: true,
        },
      ]);
      db.prepare('UPDATE trajectories SET embedding = ? WHERE id = ?').run(
        dummyBlob,
        trajRes.ids[0]
      );

      // Export with small pageSize to exercise multi-page cursor iteration explicitly
      const payload = buildReadOnlyExport({ pageSize: 50 });

      expect(payload.counts.notes).toBe(215);
      expect(payload.notes).toHaveLength(215);
      expect(payload.note_concepts).toHaveLength(215);
      expect(payload.note_files).toHaveLength(215);
      expect(payload.counts.actions).toBe(215);
      expect(payload.actions).toHaveLength(215);
      expect(payload.counts.entities).toBe(215);
      expect(payload.entities).toHaveLength(215);
      expect(payload.trajectories).toHaveLength(1);

      // Assert zero embedding BLOBs on any exported record
      for (const collection of [
        payload.notes,
        payload.actions,
        payload.entities,
        payload.trajectories,
        payload.summaries,
      ]) {
        for (const item of collection as unknown as Array<Record<string, unknown>>) {
          expect('embedding' in item).toBe(false);
        }
      }

      // Assert api_keys are strictly excluded from JSON and Markdown exports
      expect('api_keys' in (payload as unknown as Record<string, unknown>)).toBe(false);
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(secretKeyHash);
      expect(serialized).not.toContain('secret-prod-key');

      const md = formatExportMarkdown(payload);
      expect(md).not.toContain(secretKeyHash);
      expect(md).not.toContain('secret-prod-key');
      expect(md).toContain('Note #214');
    });
  });

  it('project filter excludes global, unknown, children, and siblings, and filters entity_edges to both endpoints', () => {
    withIsolatedDb(() => {
      // Ancestor, target, sibling, child, global, unknown records
      const ancestorNote = createNote({
        scope: 'project',
        project_id: 'acme',
        type: 'architecture',
        title: 'Ancestor note',
        content: 'Root org convention',
        concepts: ['org'],
      });
      const targetV1 = createNote({
        scope: 'project',
        project_id: 'acme/web',
        type: 'fact',
        title: 'Target v1',
        content: 'Old version',
        concepts: ['web-v1'],
        files: ['src/web.ts'],
      });
      const targetV2 = createNote({
        scope: 'project',
        project_id: 'acme/web',
        type: 'fact',
        title: 'Target v2',
        content: 'Latest version',
        supersedes: targetV1.id,
        concepts: ['web-v2'],
        files: ['src/web.ts'],
      });
      createNote({
        scope: 'project',
        project_id: 'acme/api',
        type: 'fact',
        title: 'Sibling note',
        content: 'Should not leak',
      });
      createNote({
        scope: 'project',
        project_id: 'acme/web/ui',
        type: 'fact',
        title: 'Child note',
        content: 'Should not leak',
      });
      createNote({
        scope: 'global',
        type: 'fact',
        title: 'Global note',
        content: 'Should not leak into project export',
      });
      createNote({
        scope: 'unknown',
        type: 'fact',
        title: 'Unknown note',
        content: 'Should not leak into project export',
      });

      // Entities & edges
      const entA = upsertEntity({
        scope: 'project',
        project_id: 'acme/web',
        entity_type: 'tool',
        name: 'WebApp',
      });
      const entB = upsertEntity({
        scope: 'project',
        project_id: 'acme/web',
        entity_type: 'asset',
        name: 'WebBundle',
      });
      const entSibling = upsertEntity({
        scope: 'project',
        project_id: 'acme/api',
        entity_type: 'tool',
        name: 'ApiService',
      });
      const entGlobal = upsertEntity({
        scope: 'global',
        entity_type: 'tool',
        name: 'GlobalCLI',
      });

      // Internal edge (both endpoints in acme/web) -> MUST be included
      const internalEdge = linkEntities({
        source_id: entA.id,
        target_id: entB.id,
        relation: 'owns',
      });
      // Cross-project edge (target is in sibling acme/api) -> MUST be excluded
      linkEntities({
        source_id: entA.id,
        target_id: entSibling.id,
        relation: 'depends_on',
      });
      // Entity-to-global edge -> MUST be excluded
      linkEntities({
        source_id: entA.id,
        target_id: entGlobal.id,
        relation: 'references',
      });
      // Entity-to-note edge (note is not in entities set) -> MUST be excluded
      linkEntities({
        source_type: 'entity',
        source_id: entA.id,
        target_type: 'note',
        target_id: targetV2.id,
        relation: 'references',
      });

      // Actions, sessions, failure patterns across scopes
      createAction({ scope: 'project', project_id: 'acme/web', title: 'Target action' });
      createAction({ scope: 'project', project_id: 'acme/api', title: 'Sibling action' });
      createAction({ scope: 'global', title: 'Global action' });
      startSession({ scope: 'project', project_id: 'acme/web' });
      startSession({ scope: 'global' });
      upsertFailurePattern({
        scope: 'project',
        projectId: 'acme/web',
        taskType: 'build',
        errorText: 'Web build failed',
      });
      upsertFailurePattern({
        scope: 'global',
        taskType: 'build',
        errorText: 'Global build failed',
      });

      // Default project export: exact project only, latest only
      const exactExport = buildReadOnlyExport({ project: 'acme/web' });
      expect(exactExport.filters).toEqual({
        project: 'acme/web',
        include_ancestors: false,
        include_superseded: false,
        scope_mode: 'project_filtered',
      });
      expect(exactExport.notes.map((n) => n.id)).toEqual([targetV2.id]);
      expect(exactExport.note_concepts).toEqual([{ note_id: targetV2.id, concept: 'web-v2' }]);
      expect(exactExport.note_files).toEqual([{ note_id: targetV2.id, file_path: 'src/web.ts' }]);
      expect(exactExport.actions.map((a) => a.title)).toEqual(['Target action']);
      expect(exactExport.entities.map((e) => e.id).sort()).toEqual([entA.id, entB.id].sort());
      expect(exactExport.entity_edges.map((e) => e.id)).toEqual([internalEdge.id]);
      expect(exactExport.sessions).toHaveLength(1);
      expect(exactExport.failure_patterns).toHaveLength(1);

      // With includeAncestors=true & includeSuperseded=true: includes ancestor + target v1/v2, still excludes sibling/child/global/unknown
      const expandedExport = buildReadOnlyExport({
        project: 'acme/web',
        includeAncestors: true,
        includeSuperseded: true,
      });
      expect(expandedExport.notes.map((n) => n.id).sort()).toEqual(
        [ancestorNote.id, targetV1.id, targetV2.id].sort()
      );

      // Without project: exports all scopes (project + global + unknown)
      const fullExport = buildReadOnlyExport();
      expect(fullExport.filters.scope_mode).toBe('all_scopes');
      expect(fullExport.notes.length).toBe(6); // all latest across all scopes
      expect(fullExport.actions.length).toBe(3);
      expect(fullExport.entities.length).toBe(4);
      // All 3 entity-to-entity edges have both endpoints in full entity set; entity-to-note excluded
      expect(fullExport.entity_edges.length).toBe(3);

      // Verify getDbPath inside isolated DB was a temp file
      expect(getDbPath()).toContain(os.tmpdir());
      expect(randomUUID().length).toBeGreaterThan(0);
    });
  });
});
