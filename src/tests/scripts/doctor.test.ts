import fs from 'fs';
import os from 'os';
import path from 'path';
import { getDb, resetDb } from '../../lib/db';
import { openDatabase } from '../../lib/sqlite';
import { runDoctor } from '../../scripts/doctor';
import { createNote } from '../../memory/noteStore';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import { installAgentIntegration } from '../../scripts/installAgent';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('neuralbrain doctor', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    resetDb();
  });

  describe('local mode against a provided connection', () => {
    beforeEach(() => {
      process.env.DATABASE_URL = ':memory:';
      process.env.BRAIN_EMBED = 'none';
      resetDb();
      verifyOrCreateStoreMeta();
      // A small store for the counts doctor reports: 3 project-scoped notes, 2 unknown.
      for (let i = 0; i < 5; i++) {
        createNote({
          id: `note-doctor-${i}`,
          scope: i < 3 ? 'project' : 'unknown',
          projectId: i < 3 ? 'demo-project' : undefined,
          type: 'fact',
          title: `Doctor fixture ${i}`,
          content: `Fixture note ${i} for doctor diagnostics.`,
        });
      }
    });

    it('passes all checks with one consistent verdict', async () => {
      const report = await runDoctor({ mode: 'local', db: getDb(), ai: true, quiet: true });

      expect(report.source).toBe('local');
      expect(report.dbOk).toBe(true);
      expect(report.schemaAligned).toBe(true);
      expect(report.storeMetaMatch).toBe(true);
      expect(report.noteCount).toBe(5);
      expect(report.unknownScopeCount).toBe(2);
      expect(report.aiDiagnostics.all_passing).toBe(true);
      expect(report.aiDiagnostics.total_count).toBe(8);
      expect(report.aiDiagnostics.passed_count).toBe(8);

      // Never "N/M passing" and "all passing" at once.
      expect(report.allPassing).toBe(report.checks.every((c) => c.pass) && report.aiDiagnostics.all_passing);
      expect(report.allPassing).toBe(true);
      expect(report.version).toBeTruthy();
      expect(report.install.version).toBe(report.version);
      expect(report.install.installKind).toBe('checkout');
      expect(report.install.isGlobal).toBe(false);
      expect(report.install.location).toBe(fs.realpathSync(path.resolve(__dirname, '../../..')));
    });

    it('runs the AI fixtures in a throwaway database, leaving the inspected store untouched', async () => {
      const db = getDb();
      const count = (table: string) =>
        (db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number }).c;
      const before = {
        observations: count('observations'),
        summaries: count('summaries'),
        leases: count('consolidation_leases'),
        deadLetters: count('dead_letters'),
        embedQueue: count('embed_queue'),
      };
      const urlBefore = process.env.DATABASE_URL;

      const report = await runDoctor({ mode: 'local', db, ai: true, quiet: true });
      expect(report.aiDiagnostics.passed_count).toBe(8);

      // Same connection, same rows, same env.
      expect(getDb()).toBe(db);
      expect(process.env.DATABASE_URL).toBe(urlBefore);
      expect({
        observations: count('observations'),
        summaries: count('summaries'),
        leases: count('consolidation_leases'),
        deadLetters: count('dead_letters'),
        embedQueue: count('embed_queue'),
      }).toEqual(before);
    });

    it('reports a store_meta mismatch and never claims all passing', async () => {
      process.env.BRAIN_EMBED = 'local';
      const db = getDb();
      db.prepare('UPDATE store_meta SET embed_dim = 99999 WHERE id = 1').run();

      const report = await runDoctor({ mode: 'local', db, ai: false, quiet: true });
      expect(report.allPassing).toBe(false);
      const check = report.checks.find((c) => c.name === 'Store Meta Consistency');
      expect(check?.pass).toBe(false);
      expect(check?.message).toContain('dim=99999');
    });

    it('detects schema misalignment in columns and nullability (Q27)', async () => {
      const db = getDb();
      db.exec(`
        DROP TABLE trajectories;
        CREATE TABLE trajectories (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          project_id TEXT,
          success INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);

      const report = await runDoctor({ mode: 'local', db, ai: false, quiet: true });
      expect(report.schemaAligned).toBe(false);
      expect(report.allPassing).toBe(false);
      const check = report.checks.find((c) => c.name === 'Schema Alignment');
      expect(check?.pass).toBe(false);
      expect(check?.message).toContain('trajectories.success is not nullable');
      expect(check?.message).toContain('trajectories.session_id missing');
    });

    it('detects missing entities, FTS5 tables, and action/note reminder/temporal columns', async () => {
      const db = getDb();
      db.exec(`
        DROP TABLE IF EXISTS fts_entities;
        DROP TABLE IF EXISTS entity_edges;
        DROP TABLE IF EXISTS entities;
      `);

      const report = await runDoctor({ mode: 'local', db, ai: false, quiet: true });
      const check = report.checks.find((c) => c.name === 'Schema Alignment');
      expect(check?.pass).toBe(false);
      expect(check?.message).toContain('table entities does not exist');
      expect(check?.message).toContain('table entity_edges does not exist');
      expect(check?.message).toContain('FTS5 table fts_entities does not exist');
    });
  });

  describe('local mode against a database file', () => {
    let dir: string;
    let dbPath: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-doctor-'));
      dbPath = path.join(dir, 'brain.db');
      process.env.DATABASE_URL = dbPath;
      process.env.BRAIN_EMBED = 'none';
      resetDb();
      verifyOrCreateStoreMeta();
      createNote({
        id: 'note-file-1',
        scope: 'global',
        type: 'fact',
        title: 'File-backed doctor fixture',
        content: 'Lives in a real file so the read-only open is exercised.',
      });
      // Close the writer, as when the service is stopped.
      resetDb();
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('opens the file read-only and writes nothing to it, even with --ai', async () => {
      const mtimeBefore = fs.statSync(dbPath).mtimeMs;
      const sizeBefore = fs.statSync(dbPath).size;

      const report = await runDoctor({ mode: 'local', dbPath, ai: true, quiet: true });

      expect(report.source).toBe('local');
      expect(report.target).toBe(path.resolve(dbPath));
      expect(report.dbOk).toBe(true);
      expect(report.schemaAligned).toBe(true);
      expect(report.noteCount).toBe(1);
      expect(report.aiDiagnostics.passed_count).toBe(8);
      expect(report.allPassing).toBe(true);

      expect(fs.statSync(dbPath).mtimeMs).toBe(mtimeBefore);
      expect(fs.statSync(dbPath).size).toBe(sizeBefore);
      const ro = openDatabase(dbPath, { readOnly: true });
      try {
        const obs = ro.prepare('SELECT COUNT(*) as c FROM observations').get() as { c: number };
        expect(obs.c).toBe(0);
      } finally {
        ro.close();
      }
    });

    it('reports a missing database file instead of creating one', async () => {
      const missing = path.join(dir, 'absent.db');
      const report = await runDoctor({ mode: 'local', dbPath: missing, ai: false, quiet: true });

      expect(report.dbOk).toBe(false);
      expect(report.allPassing).toBe(false);
      expect(report.checks.find((c) => c.name === 'Database Health')?.message).toContain('No database at');
      expect(fs.existsSync(missing)).toBe(false);
    });

    it('falls back to local mode when the service does not answer /health', async () => {
      const unreachable = (async () => {
        throw new Error('connect ECONNREFUSED');
      }) as unknown as typeof fetch;

      const report = await runDoctor({ apiUrl: 'http://127.0.0.1:1', fetchFn: unreachable, dbPath, ai: false, quiet: true });
      expect(report.source).toBe('local');
      expect(report.noteCount).toBe(1);
    });
  });

  describe('service mode', () => {
    const aiReport = {
      status: 'ok',
      all_passing: true,
      passed_count: 8,
      total_count: 8,
      results: [{ name: 'gate: reject unresolved citation with 422', pass: true }],
    };

    function fakeService(overrides: Record<string, () => Response> = {}) {
      const calls: Array<{ url: string; auth: string | null }> = [];
      const routes: Record<string, () => Response> = {
        '/health': () =>
          jsonResponse(200, {
            status: 'ok',
            db: 'ok',
            store_meta: { match: true, embed_tier: 'local-gpu', embed_dim: 512, mismatch_reason: null },
          }),
        '/diagnostics/store': () =>
          jsonResponse(200, {
            db: { ok: true, journal_mode: 'wal' },
            schema: { aligned: true, issues: [] },
            counts: { dead_letters: 3, unknown_scope_notes: 1, notes: 42, trajectories: 7, observations: 900 },
          }),
        '/diagnostics/ai-config': () =>
          jsonResponse(200, { summarize: { ok: true, tier: 'agent' }, consolidate: { ok: true, tier: 'agent' } }),
        '/diagnostics/resources': () =>
          jsonResponse(200, {
            limit_bytes: 1536 * 1024 * 1024,
            limit_source: 'process_constrained',
            mem_available_bytes: 700 * 1024 * 1024,
            rss_bytes: 320 * 1024 * 1024,
            embed_tier: 'local-gpu',
            embed_model: 'qwen3',
            budget_bytes: null,
            warnings: [],
          }),
        '/diagnostics/ai': () => jsonResponse(200, aiReport),
        ...overrides,
      };
      const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        calls.push({ url: url.pathname, auth: headers.get('authorization') });
        const handler = routes[url.pathname];
        return handler ? handler() : jsonResponse(404, { error: { message: 'not found' } });
      }) as unknown as typeof fetch;
      return { fetchFn, calls };
    }

    it('takes every answer from the service and opens no database', async () => {
      // Any getDb() call would open this path; it must never come into existence.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-doctor-svc-'));
      process.env.DATABASE_URL = path.join(dir, 'must-not-exist.db');
      resetDb();

      const { fetchFn, calls } = fakeService();
      const report = await runDoctor({ apiUrl: 'http://brain.test', apiKey: 'k-123', fetchFn, ai: true, quiet: true });

      expect(report.source).toBe('service');
      expect(report.target).toBe('http://brain.test');
      expect(report.allPassing).toBe(true);
      expect(report.noteCount).toBe(42);
      expect(report.observationCount).toBe(900);
      expect(report.aiDiagnostics.passed_count).toBe(8);
      expect(calls.map((c) => c.url)).toEqual([
        '/health',
        '/diagnostics/store',
        '/diagnostics/ai-config',
        '/diagnostics/resources',
        '/diagnostics/ai',
      ]);
      expect(calls.filter((c) => c.url !== '/health').every((c) => c.auth === 'Bearer k-123')).toBe(true);
      expect(fs.existsSync(path.join(dir, 'must-not-exist.db'))).toBe(false);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('uses the service-resolved store_meta, not the host environment', async () => {
      process.env.BRAIN_EMBED = 'local'; // the host shell disagrees with the container
      const { fetchFn } = fakeService();
      const report = await runDoctor({ apiUrl: 'http://brain.test', apiKey: 'k', fetchFn, ai: false, quiet: true });
      expect(report.storeMetaMatch).toBe(true);
      expect(report.checks.find((c) => c.name === 'Store Meta Consistency')?.message).toContain('local-gpu');
    });

    it('reports a rejected API key instead of passing', async () => {
      const { fetchFn } = fakeService({
        '/diagnostics/store': () => jsonResponse(401, { error: { message: 'Unauthorized' } }),
      });
      const report = await runDoctor({ apiUrl: 'http://brain.test', apiKey: 'wrong', fetchFn, ai: false, quiet: true });
      expect(report.allPassing).toBe(false);
      expect(report.checks.find((c) => c.name === 'Database Health')?.message).toContain('BRAIN_API_KEY');
    });

    it('surfaces a service-side store_meta mismatch', async () => {
      const { fetchFn } = fakeService({
        '/health': () =>
          jsonResponse(503, {
            status: 'degraded',
            db: 'ok',
            store_meta: { match: false, mismatch_reason: 'vector search unavailable: dim differs' },
          }),
      });
      const report = await runDoctor({ apiUrl: 'http://brain.test', apiKey: 'k', fetchFn, ai: false, quiet: true });
      expect(report.source).toBe('service');
      expect(report.storeMetaMatch).toBe(false);
      expect(report.allPassing).toBe(false);
      expect(report.checks.find((c) => c.name === 'Store Meta Consistency')?.message).toContain('dim differs');
    });

    it('explains a service that predates /diagnostics/store instead of failing opaquely', async () => {
      const { fetchFn } = fakeService({
        '/diagnostics/store': () => jsonResponse(404, { error: { message: 'Not Found' } }),
      });
      const report = await runDoctor({ apiUrl: 'http://brain.test', apiKey: 'k', fetchFn, ai: false, quiet: true });
      expect(report.dbOk).toBe(true);
      expect(report.allPassing).toBe(false);
      expect(report.checks.find((c) => c.name === 'Schema Alignment')?.message).toContain('predates GET /diagnostics/store');
    });

    it('fails rather than falling back when --service is forced and nothing answers', async () => {
      const unreachable = (async () => {
        throw new Error('connect ECONNREFUSED');
      }) as unknown as typeof fetch;
      const report = await runDoctor({ mode: 'service', apiUrl: 'http://127.0.0.1:1', fetchFn: unreachable, ai: false, quiet: true });
      expect(report.source).toBe('service');
      expect(report.allPassing).toBe(false);
      expect(report.checks[0].name).toBe('Service Reachable');
    });

    it('displays Host Resources warnings as passing warning-level checks with honest pass/fail counts', async () => {
      const MIB = 1024 * 1024;
      const { fetchFn } = fakeService({
        '/diagnostics/resources': () =>
          jsonResponse(200, {
            limit_bytes: 1024 * MIB,
            limit_source: 'cgroup_v2',
            mem_available_bytes: 200 * MIB,
            rss_bytes: 900 * MIB,
            embed_tier: 'local',
            embed_model: 'nomic',
            budget_bytes: 860 * MIB,
            warnings: [
              {
                code: 'MEMORY_BUDGET_TIGHT',
                severity: 'warning',
                message: 'Steady-state RSS floor ~860 MiB is 84% of 1024 MiB limit.',
                remediation: 'Raise deploy.resources.limits.memory in docker-compose.yml.',
              },
            ],
          }),
      });

      const report = await runDoctor({
        apiUrl: 'http://brain.test',
        apiKey: 'k',
        fetchFn,
        ai: false,
        quiet: true,
        resourceProbes: {
          runtimeMode: 'qdrant-docker',
          hostMemory: {
            limit_bytes: 2048 * MIB,
            limit_source: 'host_total',
            is_container_limit: false,
            mem_available_bytes: 1024 * MIB,
            host_total_bytes: 2048 * MIB,
          },
        },
      });

      expect(report.allPassing).toBe(true);
      const check = report.checks.find((c) => c.name === 'Host Resources');
      expect(check?.pass).toBe(true);
      expect(check?.level).toBe('warn');
      expect(check?.warnings?.map((w) => w.code)).toEqual([
        'MEMORY_BUDGET_TIGHT',
        'HOST_QDRANT_BUDGET_TIGHT',
      ]);
    });

    it('reports local-gpu VRAM strictly as GPU VRAM without double-counting warm weights in service mode', async () => {
      const MIB = 1024 * 1024;
      const { fetchFn } = fakeService();

      // Healthy 2 GiB GPU with embedder-gpu already loaded (~700 MiB remaining free):
      // service mode must NOT emit a false-positive GPU_VRAM_FREE_LOW warning.
      const healthyReport = await runDoctor({
        apiUrl: 'http://brain.test',
        apiKey: 'k',
        fetchFn,
        ai: false,
        quiet: true,
        resourceProbes: {
          runtimeMode: 'docker',
          hostMemory: {
            limit_bytes: 16384 * MIB,
            limit_source: 'host_total',
            is_container_limit: false,
            mem_available_bytes: 10000 * MIB,
            host_total_bytes: 16384 * MIB,
          },
          gpuInfo: {
            available: true,
            gpus: [
              {
                name: 'NVIDIA MX550',
                memory_total_bytes: 2048 * MIB,
                memory_free_bytes: 700 * MIB,
                memory_used_bytes: 1348 * MIB,
              },
            ],
            max_vram_total_bytes: 2048 * MIB,
            max_vram_free_bytes: 700 * MIB,
            error: null,
          },
        },
      });

      expect(healthyReport.allPassing).toBe(true);
      const healthyCheck = healthyReport.checks.find((c) => c.name === 'Host Resources');
      expect(healthyCheck?.pass).toBe(true);
      expect(healthyCheck?.level).toBe('ok');
      expect(healthyCheck?.message).toContain('GPU VRAM: 2048 MiB total / 700 MiB free');
      expect(healthyCheck?.message).toContain('1536 MiB (process_constrained)');
      expect(healthyCheck?.warnings).toBeUndefined();

      // Undersized <1600 MiB total GPU VRAM triggers GPU_VRAM_TIGHT in service mode.
      const tightReport = await runDoctor({
        apiUrl: 'http://brain.test',
        apiKey: 'k',
        fetchFn,
        ai: false,
        quiet: true,
        resourceProbes: {
          runtimeMode: 'docker',
          hostMemory: {
            limit_bytes: 16384 * MIB,
            limit_source: 'host_total',
            is_container_limit: false,
            mem_available_bytes: 10000 * MIB,
            host_total_bytes: 16384 * MIB,
          },
          gpuInfo: {
            available: true,
            gpus: [
              {
                name: 'NVIDIA Small GPU',
                memory_total_bytes: 1536 * MIB,
                memory_free_bytes: 300 * MIB,
                memory_used_bytes: 1236 * MIB,
              },
            ],
            max_vram_total_bytes: 1536 * MIB,
            max_vram_free_bytes: 300 * MIB,
            error: null,
          },
        },
      });

      expect(tightReport.allPassing).toBe(true);
      const tightCheck = tightReport.checks.find((c) => c.name === 'Host Resources');
      expect(tightCheck?.pass).toBe(true);
      expect(tightCheck?.level).toBe('warn');
      expect(tightCheck?.warnings?.map((w) => w.code)).toEqual(['GPU_VRAM_TIGHT']);
    });

    it('handles older services without GET /diagnostics/resources cleanly', async () => {
      const { fetchFn } = fakeService({
        '/diagnostics/resources': () => jsonResponse(404, { error: { message: 'Not Found' } }),
      });
      const report = await runDoctor({ apiUrl: 'http://brain.test', apiKey: 'k', fetchFn, ai: false, quiet: true });
      expect(report.allPassing).toBe(true);
      const check = report.checks.find((c) => c.name === 'Host Resources');
      expect(check?.pass).toBe(true);
      expect(check?.level).toBe('warn');
      expect(check?.message).toContain('predates GET /diagnostics/resources');
    });
  });

  describe('local mode host resources checks', () => {
    const MIB = 1024 * 1024;

    beforeEach(() => {
      process.env.DATABASE_URL = ':memory:';
      process.env.BRAIN_EMBED = 'local';
      process.env.BRAIN_EMBED_MODEL = 'nomic';
      resetDb();
      verifyOrCreateStoreMeta();
    });

    it('labels output as host view with env source and uses docker inspect limit in docker mode', async () => {
      const report = await runDoctor({
        mode: 'local',
        db: getDb(),
        ai: false,
        quiet: true,
        resourceProbes: {
          runtimeMode: 'docker',
          envSource: '~/.neuralbrain/.env',
          hostMemory: {
            limit_bytes: 16384 * MIB,
            limit_source: 'host_total',
            is_container_limit: false,
            mem_available_bytes: 10000 * MIB,
            host_total_bytes: 16384 * MIB,
          },
          dockerContainerLimit: {
            ok: true,
            limit_bytes: 1024 * MIB,
            unlimited: false,
            error: null,
          },
        },
      });

      expect(report.allPassing).toBe(true);
      const check = report.checks.find((c) => c.name === 'Host Resources');
      expect(check?.pass).toBe(true);
      expect(check?.level).toBe('warn');
      expect(check?.message).toContain('host view, service not running');
      expect(check?.message).toContain('env: ~/.neuralbrain/.env');
      expect(check?.message).toContain('1024 MiB (docker_inspect)');
      expect(check?.warnings?.map((w) => w.code)).toEqual(['MEMORY_BUDGET_TIGHT']);
    });

    it('never misreports host RAM as the container limit in docker mode when docker inspect fails', async () => {
      const report = await runDoctor({
        mode: 'local',
        db: getDb(),
        ai: false,
        quiet: true,
        resourceProbes: {
          runtimeMode: 'docker',
          envSource: '~/.neuralbrain/.env',
          hostMemory: {
            limit_bytes: 32768 * MIB,
            limit_source: 'host_total',
            is_container_limit: false,
            mem_available_bytes: 20000 * MIB,
            host_total_bytes: 32768 * MIB,
          },
          dockerContainerLimit: {
            ok: false,
            limit_bytes: null,
            unlimited: false,
            error: 'No such object: neuralbrain',
          },
        },
      });

      expect(report.allPassing).toBe(true);
      const check = report.checks.find((c) => c.name === 'Host Resources');
      expect(check?.pass).toBe(true);
      expect(check?.level).toBe('warn');
      expect(check?.message).toContain('container limit could not be checked');
      expect(check?.message).toContain('host view, service not running');
      expect(check?.message).not.toContain('32768 MiB');
      expect(check?.warnings?.map((w) => w.code)).toEqual(['CONTAINER_LIMIT_UNKNOWN']);
    });

    it('runs static host budget and GPU VRAM checks cleanly in local-only / local-gpu mode', async () => {
      process.env.BRAIN_EMBED = 'local-gpu';
      process.env.BRAIN_EMBED_MODEL = 'qwen3';
      resetDb();
      verifyOrCreateStoreMeta();

      const report = await runDoctor({
        mode: 'local',
        db: getDb(),
        ai: false,
        quiet: true,
        resourceProbes: {
          runtimeMode: 'local-only',
          envSource: '/tmp/test.env',
          hostMemory: {
            limit_bytes: 16384 * MIB,
            limit_source: 'host_total',
            is_container_limit: false,
            mem_available_bytes: 12000 * MIB,
            host_total_bytes: 16384 * MIB,
          },
          gpuInfo: {
            available: false,
            gpus: [],
            max_vram_total_bytes: null,
            max_vram_free_bytes: null,
            error: 'nvidia-smi not found',
          },
        },
      });

      expect(report.allPassing).toBe(true);
      const check = report.checks.find((c) => c.name === 'Host Resources');
      expect(check?.pass).toBe(true);
      expect(check?.level).toBe('warn');
      expect(check?.message).toContain('host view, service not running');
      expect(check?.message).toContain('env: /tmp/test.env');
      expect(check?.message).toContain('GPU VRAM: unavailable');
      expect(check?.warnings?.map((w) => w.code)).toEqual(['GPU_VRAM_UNAVAILABLE']);

      // Pre-start (service stopped) low free GPU VRAM triggers GPU_VRAM_FREE_LOW.
      const lowFreeReport = await runDoctor({
        mode: 'local',
        db: getDb(),
        ai: false,
        quiet: true,
        resourceProbes: {
          runtimeMode: 'local-only',
          envSource: '/tmp/test.env',
          hostMemory: {
            limit_bytes: 16384 * MIB,
            limit_source: 'host_total',
            is_container_limit: false,
            mem_available_bytes: 12000 * MIB,
            host_total_bytes: 16384 * MIB,
          },
          gpuInfo: {
            available: true,
            gpus: [
              {
                name: 'NVIDIA GeForce RTX 4060',
                memory_total_bytes: 8192 * MIB,
                memory_free_bytes: 600 * MIB,
                memory_used_bytes: 7592 * MIB,
              },
            ],
            max_vram_total_bytes: 8192 * MIB,
            max_vram_free_bytes: 600 * MIB,
            error: null,
          },
        },
      });
      const lowFreeCheck = lowFreeReport.checks.find((c) => c.name === 'Host Resources');
      expect(lowFreeCheck?.pass).toBe(true);
      expect(lowFreeCheck?.level).toBe('warn');
      expect(lowFreeCheck?.warnings?.map((w) => w.code)).toEqual(['GPU_VRAM_FREE_LOW']);
    });

    it('does not crash doctor --local when embedder config throws EmbeddingConfigurationError', async () => {
      process.env.BRAIN_EMBED = 'vendor';
      process.env.BRAIN_VENDOR = 'anthropic';

      const report = await runDoctor({
        mode: 'local',
        db: getDb(),
        ai: false,
        quiet: true,
        resourceProbes: {
          runtimeMode: 'local-only',
          envSource: 'process environment',
          hostMemory: {
            limit_bytes: 16384 * MIB,
            limit_source: 'host_total',
            is_container_limit: false,
            mem_available_bytes: 12000 * MIB,
            host_total_bytes: 16384 * MIB,
          },
        },
      });

      expect(report.allPassing).toBe(false);
      const storeMeta = report.checks.find((c) => c.name === 'Store Meta Consistency');
      expect(storeMeta?.pass).toBe(false);
      const hostRes = report.checks.find((c) => c.name === 'Host Resources');
      expect(hostRes?.pass).toBe(true);
      expect(hostRes?.message).toContain('tier=vendor');
      expect(hostRes?.message).toContain('host view, service not running');
    });
  });
});

describe('doctor test isolation', () => {
  it('refuses to probe a real service from a test run', async () => {
    await expect(runDoctor({ ai: false, quiet: true })).rejects.toThrow('refusing to probe a real service');
  });

  it('refuses to read real os.homedir() for agent checks under test when homeDir is omitted', async () => {
    await expect(runDoctor({ mode: 'local', agents: {}, ai: false, quiet: true })).rejects.toThrow(
      'refusing to read real os.homedir()'
    );
  });
});

describe('doctor read-only agent integration checks', () => {
  const originalEnv = { ...process.env };
  const repoRoot = path.resolve(__dirname, '../../..');

  beforeEach(() => {
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_EMBED = 'none';
    resetDb();
    verifyOrCreateStoreMeta();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    resetDb();
  });

  it('passes ok, not installed, and not configured agents while failing drifted ones read-only', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-doctor-agents-'));
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    try {
      // Configure Claude Code only, leave Cursor dir present (not configured), Antigravity absent (not installed).
      installAgentIntegration({
        homeDir,
        brainRepoDir: repoRoot,
        apiUrl: 'http://127.0.0.1:3737',
        targets: ['claude'],
        enableHooks: true,
      });
      fs.mkdirSync(path.join(homeDir, '.cursor'), { recursive: true });

      const cleanReport = await runDoctor({
        mode: 'local',
        db: getDb(),
        ai: false,
        quiet: true,
        apiUrl: 'http://127.0.0.1:3737',
        agents: { homeDir, brainRepoDir: repoRoot, apiUrl: 'http://127.0.0.1:3737' },
      });

      expect(cleanReport.allPassing).toBe(true);
      expect(cleanReport.checks.find((c) => c.name === 'Agent: Antigravity')).toMatchObject({
        pass: true,
        message: 'not installed',
      });
      expect(cleanReport.checks.find((c) => c.name === 'Agent: Cursor')).toMatchObject({
        pass: true,
        message: 'not configured',
      });
      expect(cleanReport.checks.find((c) => c.name === 'Agent: Claude Code')).toMatchObject({
        pass: true,
        message: 'ok',
      });
      expect(cleanReport.checks.find((c) => c.name === 'Agent: Runtime')).toMatchObject({
        pass: true,
        message: 'ok',
      });

      // Introduce drift in Claude rule block and verify doctor fails without modifying the file
      const claudeMdPath = path.join(homeDir, '.claude', 'CLAUDE.md');
      const staleContent = '<!-- neuralbrain:start -->\noutdated\n<!-- neuralbrain:end -->\n';
      fs.writeFileSync(claudeMdPath, staleContent, 'utf8');

      const driftedReport = await runDoctor({
        mode: 'local',
        db: getDb(),
        ai: false,
        quiet: true,
        apiUrl: 'http://127.0.0.1:3737',
        agents: { homeDir, brainRepoDir: repoRoot, apiUrl: 'http://127.0.0.1:3737' },
      });

      expect(driftedReport.allPassing).toBe(false);
      const claudeCheck = driftedReport.checks.find((c) => c.name === 'Agent: Claude Code');
      expect(claudeCheck?.pass).toBe(false);
      expect(claudeCheck?.message).toContain('rules-stale');
      expect(claudeCheck?.message).toContain('neuralbrain install-agent --sync');
      // Strictly read-only: file content untouched
      expect(fs.readFileSync(claudeMdPath, 'utf8')).toBe(staleContent);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
