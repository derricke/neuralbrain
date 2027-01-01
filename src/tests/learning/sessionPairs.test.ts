import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { createApp } from '../../app';
import { getDb, resetDb } from '../../lib/db';
import { openDatabase } from '../../lib/sqlite';
import { inspectSchemaAlignment } from '../../lib/storeDiagnostics';
import { hybridSearch } from '../../learning/search';
import { createBrainMcpHandlers } from '../../mcp/server';
import { captureObservations, getObservation } from '../../memory/observationStore';
import { runRetentionCleanup } from '../../memory/trajectoryStore';
import { createDirectBrainMcpHandlers } from '../../routes/mcp';

describe('A5 Dialogue-Pair & Session-Coherence Schema', () => {
  const originalEnv = { ...process.env };
  let tmpDir: string | null = null;

  beforeEach(() => {
    resetDb();
    process.env = { ...originalEnv };
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_EMBED = 'none';
    delete process.env.BRAIN_API_KEY;
  });

  afterEach(() => {
    resetDb();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
    process.env = { ...originalEnv };
  });

  describe('schema, migrations, archive preservation, and Rule 4 nullability', () => {
    it('creates pair_id, turn_index, and session/pair indexes on a fresh DB', () => {
      const db = getDb();

      const colNames = (table: string) =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
          (c) => c.name
        );

      expect(colNames('observations')).toEqual(expect.arrayContaining(['pair_id', 'turn_index']));
      expect(colNames('observations_archive')).toEqual(
        expect.arrayContaining(['pair_id', 'turn_index'])
      );

      const obsIndexes = (
        db.prepare(`PRAGMA index_list(observations)`).all() as Array<{ name: string }>
      ).map((i) => i.name);
      expect(obsIndexes).toContain('idx_obs_session_turn');
      expect(obsIndexes).toContain('idx_obs_pair');

      const diag = inspectSchemaAlignment(db);
      expect(diag.aligned).toBe(true);
    });

    it('migrates a pre-existing DB missing pair_id and turn_index safely without losing rows', () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-pair-mig-'));
      const dbPath = path.join(tmpDir, 'legacy.db');

      const legacy = openDatabase(dbPath);
      try {
        legacy.exec(`
          CREATE TABLE observations (
            id TEXT PRIMARY KEY,
            scope TEXT NOT NULL CHECK (scope IN ('project','global','unknown')),
            project_id TEXT,
            user_id TEXT,
            agent_id TEXT,
            note_ref TEXT,
            task_ref TEXT,
            session_id TEXT,
            agent TEXT,
            kind TEXT NOT NULL CHECK (kind IN ('tool_call','prompt','response')),
            tool_name TEXT,
            file_path TEXT,
            input TEXT,
            output TEXT,
            condensed_text TEXT,
            resolved_dates_json TEXT,
            signal_tags TEXT,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            failed INTEGER NOT NULL DEFAULT 0,
            event_at TEXT,
            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
            archived_at INTEGER,
            CHECK ((scope = 'project') = (project_id IS NOT NULL))
          );
          CREATE TABLE observations_archive (
            id TEXT PRIMARY KEY,
            original_observation_id TEXT NOT NULL UNIQUE,
            scope TEXT NOT NULL CHECK (scope IN ('project','global','unknown')),
            project_id TEXT,
            user_id TEXT,
            agent_id TEXT,
            note_ref TEXT,
            task_ref TEXT,
            session_id TEXT,
            agent TEXT,
            kind TEXT NOT NULL CHECK (kind IN ('tool_call','prompt','response')),
            tool_name TEXT,
            file_path TEXT,
            input TEXT,
            output TEXT,
            condensed_text TEXT,
            resolved_dates_json TEXT,
            signal_tags TEXT,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            failed INTEGER NOT NULL DEFAULT 0,
            event_at TEXT,
            created_at INTEGER NOT NULL,
            archived_at INTEGER NOT NULL,
            CHECK ((scope = 'project') = (project_id IS NOT NULL))
          );
          INSERT INTO observations (id, scope, project_id, session_id, kind, input, created_at)
          VALUES ('obs-legacy-1', 'project', 'alpha', 'sess-legacy', 'prompt', 'Legacy prompt', 1700000000);
        `);
        const preDiag = inspectSchemaAlignment(legacy);
        expect(preDiag.issues).toContain('observations.pair_id missing');
        expect(preDiag.issues).toContain('observations.turn_index missing');
        expect(preDiag.issues).toContain('observations_archive.pair_id missing');
        expect(preDiag.issues).toContain('observations_archive.turn_index missing');
      } finally {
        legacy.close();
      }

      process.env.DATABASE_URL = dbPath;
      const migrated = getDb();

      const row = migrated
        .prepare('SELECT id, pair_id, turn_index, input FROM observations WHERE id = ?')
        .get('obs-legacy-1') as {
        id: string;
        pair_id: string | null;
        turn_index: number | null;
        input: string;
      };
      expect(row).toEqual({
        id: 'obs-legacy-1',
        pair_id: null,
        turn_index: null,
        input: 'Legacy prompt',
      });

      const obsIndexes = (
        migrated.prepare(`PRAGMA index_list(observations)`).all() as Array<{ name: string }>
      ).map((i) => i.name);
      expect(obsIndexes).toContain('idx_obs_session_turn');
      expect(obsIndexes).toContain('idx_obs_pair');
      expect(inspectSchemaAlignment(migrated).aligned).toBe(true);
    });

    it('preserves pair_id and turn_index when archiving observations', () => {
      const oldTs = Math.floor(Date.now() / 1000) - 40 * 86400;
      const res = captureObservations([
        {
          id: 'obs-arc-p',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-arc',
          kind: 'prompt',
          input: 'What port does Postgres listen on?',
          created_at: oldTs,
        },
        {
          id: 'obs-arc-r',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-arc',
          kind: 'response',
          output: 'Postgres listens on port 5432 by default.',
          created_at: oldTs + 1,
        },
      ]);
      expect(res.accepted).toBe(2);

      runRetentionCleanup();

      const db = getDb();
      const archived = db
        .prepare(
          'SELECT original_observation_id, pair_id, turn_index FROM observations_archive ORDER BY turn_index ASC'
        )
        .all() as Array<{
        original_observation_id: string;
        pair_id: string | null;
        turn_index: number | null;
      }>;

      expect(archived).toEqual([
        { original_observation_id: 'obs-arc-p', pair_id: 'pair_sess-arc_0', turn_index: 0 },
        { original_observation_id: 'obs-arc-r', pair_id: 'pair_sess-arc_0', turn_index: 1 },
      ]);
    });

    it('keeps pair_id and turn_index strictly null when session_id is null (Rule 4)', () => {
      const res = captureObservations([
        {
          id: 'obs-nosess-1',
          scope: 'project',
          project_id: 'alpha',
          kind: 'prompt',
          input: 'Standalone prompt without session',
        },
        {
          id: 'obs-nosess-2',
          scope: 'project',
          project_id: 'alpha',
          kind: 'response',
          output: 'Standalone response without session',
          pair_id: 'explicit-ignored',
          turn_index: 5,
        },
      ]);
      expect(res.accepted).toBe(2);

      const p = getObservation('obs-nosess-1');
      const r = getObservation('obs-nosess-2');
      expect(p?.session_id).toBeNull();
      expect(p?.pair_id).toBeNull();
      expect(p?.turn_index).toBeNull();
      expect(r?.session_id).toBeNull();
      expect(r?.pair_id).toBeNull();
      expect(r?.turn_index).toBeNull();
    });
  });

  describe('captureObservations auto-assignment (batch and incremental)', () => {
    it('assigns consecutive turn_index and links adjacent prompt+response in a single batch', () => {
      const res = captureObservations([
        {
          id: 'b-0',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-batch',
          kind: 'prompt',
          input: 'Run the test suite',
        },
        {
          id: 'b-1',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-batch',
          kind: 'tool_call',
          tool_name: 'bash',
          input: 'npm test',
          output: 'PASS',
        },
        {
          id: 'b-2',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-batch',
          kind: 'prompt',
          input: 'Explain the cache key format',
        },
        {
          id: 'b-3',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-batch',
          kind: 'response',
          output: 'Cache keys use tenant:resource:hash.',
        },
      ]);
      expect(res.accepted).toBe(4);

      const o0 = getObservation('b-0')!;
      const o1 = getObservation('b-1')!;
      const o2 = getObservation('b-2')!;
      const o3 = getObservation('b-3')!;

      expect([o0.turn_index, o1.turn_index, o2.turn_index, o3.turn_index]).toEqual([0, 1, 2, 3]);
      // Prompt followed by tool_call is not paired
      expect(o0.pair_id).toBeNull();
      expect(o1.pair_id).toBeNull();
      // Adjacent prompt (turn 2) + response (turn 3) share one pair_id
      expect(o2.pair_id).toBe('pair_sess-batch_2');
      expect(o3.pair_id).toBe('pair_sess-batch_2');
    });

    it('links an incoming response to an already-persisted unpaired prompt across separate calls', () => {
      const first = captureObservations([
        {
          id: 'inc-0',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-inc',
          kind: 'prompt',
          input: 'Which Redis eviction policy do we use?',
        },
      ]);
      expect(first.accepted).toBe(1);
      expect(getObservation('inc-0')?.turn_index).toBe(0);
      expect(getObservation('inc-0')?.pair_id).toBeNull();

      const second = captureObservations([
        {
          id: 'inc-1',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-inc',
          kind: 'response',
          output: 'We use allkeys-lru in production.',
        },
      ]);
      expect(second.accepted).toBe(1);

      const promptAfter = getObservation('inc-0')!;
      const responseAfter = getObservation('inc-1')!;
      expect(promptAfter.turn_index).toBe(0);
      expect(responseAfter.turn_index).toBe(1);
      expect(promptAfter.pair_id).toBe('pair_sess-inc_0');
      expect(responseAfter.pair_id).toBe('pair_sess-inc_0');

      // Explicit pair_id and turn_index are preserved when supplied
      const third = captureObservations([
        {
          id: 'inc-custom',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-inc',
          kind: 'prompt',
          input: 'Custom turn',
          pair_id: 'custom-pair-99',
          turn_index: 10,
        },
      ]);
      expect(third.accepted).toBe(1);
      expect(getObservation('inc-custom')?.pair_id).toBe('custom-pair-99');
      expect(getObservation('inc-custom')?.turn_index).toBe(10);
    });

    it('pairs prompt and response across intervening tool_call observations (batch and incremental) without double-pairing', () => {
      // Single batch: prompt(0) -> tool_call(1) -> tool_call(2) -> response(3) -> response(4)
      const batch = captureObservations([
        {
          id: 'tc-0',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-tc-batch',
          kind: 'prompt',
          input: 'Check why rerank timed out',
        },
        {
          id: 'tc-1',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-tc-batch',
          kind: 'tool_call',
          tool_name: 'read_file',
          input: 'docker/embedder-gpu.models.ini',
          output: 'parallel=4',
        },
        {
          id: 'tc-2',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-tc-batch',
          kind: 'tool_call',
          tool_name: 'run_command',
          input: 'docker logs embedder',
          output: 'slot timeout',
        },
        {
          id: 'tc-3',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-tc-batch',
          kind: 'response',
          output: 'llama-server defaulted to parallel=4; raised to 16.',
        },
        {
          id: 'tc-4',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-tc-batch',
          kind: 'response',
          output: 'Follow-up note without a new prompt.',
        },
      ]);
      expect(batch.accepted).toBe(5);

      expect(getObservation('tc-0')?.pair_id).toBe('pair_sess-tc-batch_0');
      expect(getObservation('tc-1')?.pair_id).toBeNull();
      expect(getObservation('tc-2')?.pair_id).toBeNull();
      expect(getObservation('tc-3')?.pair_id).toBe('pair_sess-tc-batch_0');
      expect(getObservation('tc-4')?.pair_id).toBeNull();

      // Incremental across separate capture calls: prompt(0) -> tool_call(1) -> response(2)
      captureObservations([
        {
          id: 'tci-0',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-tc-inc',
          kind: 'prompt',
          input: 'Inspect hook capture behavior',
        },
      ]);
      captureObservations([
        {
          id: 'tci-1',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-tc-inc',
          kind: 'tool_call',
          tool_name: 'read_file',
          input: 'plugin/hooks/sessionStart.js',
          output: 'ok',
        },
      ]);
      captureObservations([
        {
          id: 'tci-2',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-tc-inc',
          kind: 'response',
          output: 'Added BRAIN_CAPTURE=0 opt-out.',
        },
      ]);

      expect(getObservation('tci-0')?.turn_index).toBe(0);
      expect(getObservation('tci-1')?.turn_index).toBe(1);
      expect(getObservation('tci-2')?.turn_index).toBe(2);
      expect(getObservation('tci-0')?.pair_id).toBe('pair_sess-tc-inc_0');
      expect(getObservation('tci-1')?.pair_id).toBeNull();
      expect(getObservation('tci-2')?.pair_id).toBe('pair_sess-tc-inc_0');
    });

    it('rejects negative or non-integer turn_index values', () => {
      const res = captureObservations([
        {
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-bad',
          kind: 'prompt',
          input: 'Bad turn',
          turn_index: -1,
        },
        {
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-bad',
          kind: 'prompt',
          input: 'Float turn',
          turn_index: 1.5,
        },
      ]);
      expect(res.accepted).toBe(0);
      expect(res.rejected).toHaveLength(2);
      expect(res.rejected[0].error).toContain('turn_index');
    });
  });

  describe('session-sibling expansion (expand_session_neighbors)', () => {
    it('promotes relevant ±3-turn siblings missed by FTS top-K while ignoring turns outside ±3', async () => {
      // Seed 210 filler observations matching "deployment" so FTS5's 200-row cap
      // excludes a low-BM25 sibling in the target session unless sibling expansion runs.
      const fillers = Array.from({ length: 210 }, (_, i) => ({
        id: `filler-${i}`,
        scope: 'project' as const,
        project_id: 'alpha',
        session_id: `sess-filler-${i}`,
        kind: 'prompt' as const,
        input: `deployment deployment deployment pipeline checklist item ${i}`,
      }));
      captureObservations(fillers);

      // Target session: turn 2 is a strong seed hit (unique token "kestrel"),
      // turn 4 (+2, within ±3) mentions "deployment" with low BM25 (pushed out of FTS top-200),
      // turn 7 (+5, outside ±3) also mentions "deployment" and must NOT be promoted.
      captureObservations([
        {
          id: 'sib-t0',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-expand',
          kind: 'prompt',
          input: 'Unrelated opening greeting about coffee.',
        },
        {
          id: 'sib-t1',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-expand',
          kind: 'response',
          output: 'Unrelated reply about morning weather.',
        },
        {
          id: 'sib-seed',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-expand',
          kind: 'prompt',
          input: 'Investigating kestrel bluegreen cutover failure on staging.',
        },
        {
          id: 'sib-t3',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-expand',
          kind: 'tool_call',
          tool_name: 'read',
          input: 'noop file',
        },
        {
          id: 'sib-near',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-expand',
          kind: 'prompt',
          input:
            'After checking the logs, the canary deployment rolled back cleanly with zero errors across forty background workers and twenty edge nodes.',
        },
        {
          id: 'sib-t5',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-expand',
          kind: 'response',
          output: 'Acknowledged.',
        },
        {
          id: 'sib-t6',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-expand',
          kind: 'prompt',
          input: 'Closing out the ticket.',
        },
        {
          id: 'sib-far',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-expand',
          kind: 'prompt',
          input:
            'Later note about the deployment schedule for next quarter with many extra words so bm25 stays low.',
        },
      ]);

      const baseRes = await hybridSearch({
        q: 'kestrel deployment',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        include_global: false,
        expand_session_neighbors: false,
        limit: 10,
      });
      const baseIds = baseRes.results.map((r) => r.id);
      expect(baseIds).toContain('sib-seed');
      expect(baseIds).not.toContain('sib-near');
      expect(baseIds).not.toContain('sib-far');

      const expandedRes = await hybridSearch({
        q: 'kestrel deployment',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        include_global: false,
        expand_session_neighbors: true,
        limit: 10,
      });
      const expandedIds = expandedRes.results.map((r) => r.id);
      expect(expandedIds).toContain('sib-seed');
      expect(expandedIds).toContain('sib-near');
      expect(expandedIds).not.toContain('sib-far');
    });

    it('respects user_id isolation and never filters on agent_id (Rule 7) during sibling expansion', async () => {
      const fillers = Array.from({ length: 210 }, (_, i) => ({
        id: `u-filler-${i}`,
        scope: 'project' as const,
        project_id: 'alpha',
        user_id: 'user-a',
        session_id: `sess-uf-${i}`,
        kind: 'prompt' as const,
        input: `webhook webhook webhook retry handler ${i}`,
      }));
      captureObservations(fillers);

      captureObservations([
        {
          id: 'u-seed',
          scope: 'project',
          project_id: 'alpha',
          user_id: 'user-a',
          agent_id: 'agent-1',
          session_id: 'sess-iso',
          kind: 'prompt',
          input: 'Debugging zephyr webhook signature mismatch.',
        },
        {
          id: 'u-sib-cross-agent',
          scope: 'project',
          project_id: 'alpha',
          user_id: 'user-a',
          agent_id: 'agent-2',
          session_id: 'sess-iso',
          kind: 'prompt',
          input:
            'Confirmed the webhook secret rotation happened ten minutes ago during routine maintenance across all regions.',
        },
        {
          id: 'u-sib-other-user',
          scope: 'project',
          project_id: 'alpha',
          user_id: 'user-b',
          agent_id: 'agent-1',
          session_id: 'sess-iso',
          kind: 'prompt',
          input: 'Other user private webhook configuration note.',
        },
      ]);

      const res = await hybridSearch({
        q: 'zephyr webhook',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        user_id: 'user-a',
        include_global: false,
        expand_session_neighbors: true,
        limit: 10,
      });

      const ids = res.results.map((r) => r.id);
      expect(ids).toContain('u-seed');
      // Same user, different agent_id -> MUST be promoted (Rule 7)
      expect(ids).toContain('u-sib-cross-agent');
      // Different user_id -> MUST NOT be promoted
      expect(ids).not.toContain('u-sib-other-user');
    });

    it('promotes adjacent ±1/±2 siblings with zero lexical overlap and ±3 siblings with lexical overlap, while excluding ±3 without overlap', async () => {
      // Seed 210 fillers matching "failover" so FTS5's 200-row cap excludes the low-BM25 -3 sibling
      // unless session-sibling expansion runs and admits it via the lexical gate at ±3.
      const fillers = Array.from({ length: 210 }, (_, i) => ({
        id: `adj-filler-${i}`,
        scope: 'project' as const,
        project_id: 'alpha',
        session_id: `sess-adj-filler-${i}`,
        kind: 'prompt' as const,
        input: `failover failover failover runbook step ${i}`,
      }));
      captureObservations(fillers);

      captureObservations([
        {
          id: 'adj-minus3-lexical',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-adj',
          kind: 'prompt',
          input:
            'After checking forty background worker logs across twenty staging regions, the failover alert cleared cleanly with zero retries.',
        },
        {
          id: 'adj-minus2',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-adj',
          kind: 'prompt',
          input: 'Unrelated status check two turns earlier.',
        },
        {
          id: 'adj-minus1',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-adj',
          kind: 'prompt',
          input: 'Unrelated status check one turn earlier.',
        },
        {
          id: 'adj-seed',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-adj',
          kind: 'prompt',
          input: 'Investigating albatross failover anomaly.',
        },
        {
          id: 'adj-plus1',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-adj',
          kind: 'prompt',
          input: 'Yes, restarting the background worker cleared the stall.',
        },
        {
          id: 'adj-plus2',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-adj',
          kind: 'prompt',
          input: 'Monitoring dashboards look steady now.',
        },
        {
          id: 'adj-plus3',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-adj',
          kind: 'prompt',
          input: 'Great, heading out for lunch.',
        },
      ]);

      const offRes = await hybridSearch({
        q: 'albatross failover',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        include_global: false,
        expand_session_neighbors: false,
        limit: 15,
      });
      const offIds = offRes.results.map((r) => r.id);
      expect(offIds).toContain('adj-seed');
      expect(offIds).not.toContain('adj-minus3-lexical');
      expect(offIds).not.toContain('adj-plus1');
      expect(offIds).not.toContain('adj-plus2');
      expect(offIds).not.toContain('adj-plus3');

      const onRes = await hybridSearch({
        q: 'albatross failover',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        include_global: false,
        expand_session_neighbors: true,
        limit: 15,
      });
      const onIds = onRes.results.map((r) => r.id);
      expect(onIds).toContain('adj-seed');
      expect(onIds).toContain('adj-minus3-lexical');
      expect(onIds).toContain('adj-plus1');
      expect(onIds).toContain('adj-plus2');
      expect(onIds).not.toContain('adj-plus3');
      // ±1 distance decay (0.35) should rank adj-plus1 ahead of adj-plus2
      expect(onIds.indexOf('adj-plus1')).toBeLessThan(onIds.indexOf('adj-plus2'));
    });

    it('boosts an already-gathered lower-ranked candidate within ±2 turns of a top seed without duplicating it', async () => {
      // 12 decoys matching "quartz" fill the remaining seed slots (top-10) and outrank boost-existing by BM25 alone.
      const decoys = Array.from({ length: 12 }, (_, i) => ({
        id: `boost-decoy-${i}`,
        scope: 'project' as const,
        project_id: 'alpha',
        session_id: `sess-boost-decoy-${i}`,
        kind: 'prompt' as const,
        input: `quartz quartz quartz scheduler configuration item ${i}`,
      }));
      captureObservations(decoys);

      captureObservations([
        {
          id: 'boost-seed',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-boost',
          kind: 'prompt',
          input: 'obsidian obsidian obsidian quartz primary root cause',
        },
        {
          id: 'boost-existing',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-boost',
          kind: 'prompt',
          input:
            'After reviewing all logs across thirty regions and forty background workers, a minor quartz note appeared once.',
        },
      ]);

      const baseRes = await hybridSearch({
        q: 'obsidian quartz',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        include_global: false,
        expand_session_neighbors: false,
        limit: 20,
      });
      const baseIds = baseRes.results.map((r) => r.id);
      const baseIdx = baseIds.indexOf('boost-existing');
      expect(baseIdx).toBeGreaterThan(10);

      const boostedRes = await hybridSearch({
        q: 'obsidian quartz',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        include_global: false,
        expand_session_neighbors: true,
        limit: 20,
      });
      const boostedIds = boostedRes.results.map((r) => r.id);
      const boostedIdx = boostedIds.indexOf('boost-existing');
      expect(boostedIdx).toBeGreaterThanOrEqual(0);
      expect(boostedIdx).toBeLessThan(baseIdx);
      expect(boostedIds.filter((id) => id === 'boost-existing')).toHaveLength(1);
    });
  });

  describe('same-pair deduplication / bundling (opt-in dedupe_pairs)', () => {
    it('preserves both turns by default, bundles with dedupe_pairs: true, preserves both in raw mode, and isolates identical pair_ids across sessions/projects', async () => {
      captureObservations([
        {
          id: 'pair-prompt',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-pair',
          kind: 'prompt',
          input: 'Why did the aurora database failover stall during aurora maintenance?',
        },
        {
          id: 'pair-response',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-pair',
          kind: 'response',
          output:
            'The aurora failover stalled because read-replica promotion waited on an open long-running analytics transaction.\nSecond line with extra detail.',
        },
        {
          id: 'distinct-obs',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-other',
          kind: 'prompt',
          input: 'Aurora backup retention is configured to 14 days.',
        },
      ]);

      // Default (dedupe_pairs omitted / false): preserves both turns with no partner_preview
      const defaultRes = await hybridSearch({
        q: 'aurora failover',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        include_global: false,
        limit: 3,
      });
      const defaultIds = defaultRes.results.map((r) => r.id);
      expect(defaultIds).toContain('pair-prompt');
      expect(defaultIds).toContain('pair-response');
      expect(defaultRes.results.every((r) => r.partner_preview === undefined)).toBe(true);

      // Opt-in dedupe_pairs: true with limit=2: pair collapses to 1 slot + distinct-obs fills slot 2
      const bundledRes = await hybridSearch({
        q: 'aurora failover',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        include_global: false,
        dedupe_pairs: true,
        limit: 2,
      });

      expect(bundledRes.results).toHaveLength(2);
      const bundledIds = bundledRes.results.map((r) => r.id);
      // Only one of the pair turns appears; the freed slot goes to distinct-obs
      const pairHits = bundledRes.results.filter(
        (r) => r.id === 'pair-prompt' || r.id === 'pair-response'
      );
      expect(pairHits).toHaveLength(1);
      expect(bundledIds).toContain('distinct-obs');

      const primary = pairHits[0];
      expect(primary.partner_preview).toBeDefined();
      expect(primary.partner_preview).not.toContain('\n');
      expect(primary.partner_preview!.length).toBeLessThanOrEqual(160);
      if (primary.id === 'pair-prompt') {
        expect(primary.partner_preview).toContain('[response]');
        expect(primary.partner_preview).toContain('read-replica');
      } else {
        expect(primary.partner_preview).toContain('[prompt]');
        expect(primary.partner_preview).toContain('maintenance');
      }

      // Raw mode must NEVER drop an individual turn from the pair even when dedupe_pairs: true
      const rawRes = await hybridSearch({
        q: 'aurora failover',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        include_global: false,
        dedupe_pairs: true,
        snippet_mode: 'raw',
        limit: 3,
      });
      const rawIds = rawRes.results.map((r) => r.id);
      expect(rawIds).toContain('pair-prompt');
      expect(rawIds).toContain('pair-response');
      expect(rawRes.results.every((r) => r.partner_preview === undefined)).toBe(true);

      // Cross-session and cross-project isolation for identical client pair_id ("1")
      captureObservations([
        {
          id: 'iso-s1-prompt',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-iso-1',
          kind: 'prompt',
          pair_id: '1',
          input: 'Quasar telemetry exporter latency spike in session one.',
        },
        {
          id: 'iso-s2-response',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-iso-2',
          kind: 'response',
          pair_id: '1',
          output: 'Quasar telemetry exporter resolved in session two.',
        },
        {
          id: 'iso-global-response',
          scope: 'global',
          session_id: 'sess-iso-1',
          kind: 'response',
          pair_id: '1',
          output: 'Quasar telemetry exporter global note.',
        },
      ]);

      const isoRes = await hybridSearch({
        q: 'quasar telemetry exporter',
        record_types: ['observation'],
        project_id: 'alpha',
        scope: 'project',
        include_global: true,
        dedupe_pairs: true,
        limit: 5,
      });
      const isoIds = isoRes.results.map((r) => r.id);
      expect(isoIds).toContain('iso-s1-prompt');
      expect(isoIds).toContain('iso-s2-response');
      expect(isoIds).toContain('iso-global-response');
      expect(isoRes.results.every((r) => r.partner_preview === undefined)).toBe(true);
    });
  });

  describe('HTTP POST /search and MCP brain_search parity', () => {
    it('validates and passes expand_session_neighbors and dedupe_pairs on HTTP POST /search and MCP brain_search', async () => {
      captureObservations([
        {
          id: 'http-p',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-http',
          kind: 'prompt',
          input: 'How do we rotate the vault transit key?',
        },
        {
          id: 'http-r',
          scope: 'project',
          project_id: 'alpha',
          session_id: 'sess-http',
          kind: 'response',
          output: 'Run vault write -f transit/keys/app/rotate.',
        },
      ]);

      const apiKey = 'test-session-pairs-key';
      getDb()
        .prepare('INSERT INTO api_keys (id, name, key) VALUES (?, ?, ?)')
        .run('key-session-pairs', 'session-pairs', apiKey);
      const app = createApp();

      // Invalid types rejected with 400
      const badRes = await request(app)
        .post('/search')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({
          q: 'vault transit',
          record_types: ['observation'],
          project_id: 'alpha',
          expand_session_neighbors: 'yes',
        });
      expect(badRes.status).toBe(400);
      expect(badRes.body.error.code).toBe('SCHEMA_INVALID');

      const badDedupeRes = await request(app)
        .post('/search')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({
          q: 'vault transit',
          record_types: ['observation'],
          project_id: 'alpha',
          dedupe_pairs: 'yes',
        });
      expect(badDedupeRes.status).toBe(400);
      expect(badDedupeRes.body.error.code).toBe('SCHEMA_INVALID');

      // Valid HTTP POST /search with expand_session_neighbors: true and dedupe_pairs: true
      const okRes = await request(app)
        .post('/search')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({
          q: 'vault transit',
          record_types: ['observation'],
          project_id: 'alpha',
          scope: 'project',
          include_global: false,
          expand_session_neighbors: true,
          dedupe_pairs: true,
          limit: 5,
        });
      expect(okRes.status).toBe(200);
      expect(okRes.body.results).toHaveLength(1);
      expect(okRes.body.results[0].partner_preview).toBeDefined();

      // Direct in-process MCP handler (/mcp)
      const directHandlers = createDirectBrainMcpHandlers('alpha');
      const directResult = await directHandlers.brainSearch({
        q: 'vault transit',
        record_types: ['observation'],
        project_id: 'alpha',
        include_global: false,
        expand_session_neighbors: true,
        dedupe_pairs: true,
        limit: 5,
      });
      const directParsed = JSON.parse(directResult.content[0].text);
      expect(directParsed.results).toHaveLength(1);
      expect(directParsed.results[0].partner_preview).toBeDefined();

      // Stdio MCP REST client forwards expand_session_neighbors and dedupe_pairs in JSON body
      let capturedBody: Record<string, any> | null = null;
      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify({ results: [], mode: 'bm25' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const stdioHandlers = createBrainMcpHandlers({
        apiBaseUrl: 'http://127.0.0.1:3737',
        defaultProjectId: 'alpha',
        fetchFn: mockFetch,
      });
      await stdioHandlers.brainSearch({
        q: 'vault transit',
        record_types: ['observation'],
        expand_session_neighbors: true,
        dedupe_pairs: true,
      });
      expect(capturedBody).not.toBeNull();
      expect(capturedBody!.expand_session_neighbors).toBe(true);
      expect(capturedBody!.dedupe_pairs).toBe(true);
    });
  });
});
