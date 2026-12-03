import request from 'supertest';
import { createApp } from '../../app';
import { getDb, resetDb } from '../../lib/db';
import { logger } from '../../lib/logger';
import { serializeEmbedding, setCustomEmbedder } from '../../learning/embedding';
import * as embedWorker from '../../learning/embedWorker';
import { hybridSearch } from '../../learning/search';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import type { SearchStageTimingsMs } from '../../learning/types';
import { createNote } from '../../memory/noteStore';

const EXPECTED_TIMING_KEYS: ReadonlyArray<keyof SearchStageTimingsMs> = [
  'total',
  'parse',
  'fts',
  'temporal',
  'embed',
  'qdrant',
  'dense_hydrate',
  'dense_fallback',
  'entity_graph',
  'cosine_backfill',
  'fusion',
  'rerank',
  'post_process',
];

function expectValidTimings(timings: SearchStageTimingsMs | undefined): asserts timings is SearchStageTimingsMs {
  expect(timings).toBeDefined();
  expect(Object.keys(timings!).sort()).toEqual([...EXPECTED_TIMING_KEYS].sort());
  for (const key of EXPECTED_TIMING_KEYS) {
    const val = timings![key];
    expect(typeof val).toBe('number');
    expect(Number.isFinite(val)).toBe(true);
    expect(val).toBeGreaterThanOrEqual(0);
    // Rounded to at most 2 decimal places
    expect(Math.round(val * 100) / 100).toBe(val);
  }
}

describe('SearchResponse timings_ms (S1)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_EMBED = 'none';
    resetDb();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    setCustomEmbedder(null);
    resetDb();
    process.env = { ...originalEnv };
  });

  it('populates all stage timings in BM25-only mode (BRAIN_EMBED=none)', async () => {
    createNote({
      scope: 'project',
      projectId: 'timings-proj',
      type: 'fact',
      title: 'SQLite WAL checkpoint policy',
      content: 'WAL checkpoints run automatically after 1000 pages.',
    });

    const res = await hybridSearch({
      q: 'SQLite WAL checkpoint',
      project_id: 'timings-proj',
      record_types: ['note'],
    });

    expect(res.mode).toBe('bm25');
    expect(res.results.length).toBe(1);
    expectValidTimings(res.timings_ms);
    expect(res.timings_ms.qdrant).toBe(0);
    expect(res.timings_ms.dense_hydrate).toBe(0);
    expect(res.timings_ms.dense_fallback).toBe(0);
    expect(res.timings_ms.rerank).toBe(0);
  });

  it('populates timings on early returns (invalid record_types and zero-candidate queries)', async () => {
    const invalidTypesRes = await hybridSearch({
      q: 'anything',
      record_types: ['not_a_real_type' as any],
    });
    expect(invalidTypesRes.results).toEqual([]);
    expect(invalidTypesRes.mode).toBe('bm25');
    expectValidTimings(invalidTypesRes.timings_ms);
    expect(invalidTypesRes.timings_ms.fts).toBe(0);
    expect(invalidTypesRes.timings_ms.fusion).toBe(0);
    expect(invalidTypesRes.timings_ms.post_process).toBe(0);

    const noMatchesRes = await hybridSearch({
      q: 'zxqvbnm_nonexistent_token_98765',
      project_id: 'timings-proj',
      record_types: ['note'],
    });
    expect(noMatchesRes.results).toEqual([]);
    expectValidTimings(noMatchesRes.timings_ms);
    expect(noMatchesRes.timings_ms.cosine_backfill).toBe(0);
    expect(noMatchesRes.timings_ms.fusion).toBe(0);
    expect(noMatchesRes.timings_ms.post_process).toBe(0);
  });

  it('populates embed, qdrant, and dense_hydrate timings when Qdrant returns hits', async () => {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();

    const note = createNote({
      scope: 'project',
      projectId: 'timings-qdrant',
      type: 'architecture',
      title: 'Vector index layout',
      content: 'Points are stored in Qdrant with SQLite as source of truth.',
    });

    setCustomEmbedder(async () => [1, 0, 0, 0]);
    const mockSearch = jest.fn().mockResolvedValue([
      {
        id: 'pt-1',
        score: 0.91,
        payload: { record_id: note.id, record_type: 'note' },
      },
    ]);
    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: mockSearch,
    } as any);

    const res = await hybridSearch({
      q: 'completely unrelated semantic query',
      project_id: 'timings-qdrant',
      record_types: ['note'],
    });

    expect(res.mode).toBe('hybrid');
    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(res.results.map((r) => r.id)).toEqual([note.id]);
    expectValidTimings(res.timings_ms);
    expect(res.timings_ms.dense_fallback).toBe(0);
  });

  it('populates dense_fallback and cosine_backfill when Qdrant fails', async () => {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();

    const note = createNote({
      scope: 'project',
      projectId: 'timings-fallback',
      type: 'fact',
      title: 'Fallback vector note',
      content: 'Stored with SQLite embedding blob for fallback scoring.',
    });
    getDb()
      .prepare('UPDATE notes SET embedding = ? WHERE id = ?')
      .run(serializeEmbedding([1, 0, 0, 0]), note.id);

    setCustomEmbedder(async () => [1, 0, 0, 0]);
    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    } as any);

    const res = await hybridSearch({
      q: 'semantic query without lexical overlap',
      project_id: 'timings-fallback',
      record_types: ['note'],
    });

    expect(res.mode).toBe('hybrid');
    expect(res.results.map((r) => r.id)).toEqual([note.id]);
    expectValidTimings(res.timings_ms);
    expect(res.timings_ms.dense_hydrate).toBe(0);
  });

  it('populates timings cleanly when embedQuery throws and falls back to BM25', async () => {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();

    const note = createNote({
      scope: 'project',
      projectId: 'timings-err',
      type: 'bug',
      title: 'Embedder outage recovery',
      content: 'Search degrades gracefully to BM25 when embedding throws.',
    });

    setCustomEmbedder(async () => {
      throw new Error('ONNX runtime failure');
    });

    const res = await hybridSearch({
      q: 'Embedder outage recovery',
      project_id: 'timings-err',
      record_types: ['note'],
    });

    expect(res.mode).toBe('bm25');
    expect(res.results.map((r) => r.id)).toEqual([note.id]);
    expectValidTimings(res.timings_ms);
    expect(res.timings_ms.qdrant).toBe(0);
    expect(res.timings_ms.dense_hydrate).toBe(0);
    expect(res.timings_ms.dense_fallback).toBe(0);
    expect(res.timings_ms.rerank).toBe(0);
  });

  it('passes timings_ms through untouched on POST /search', async () => {
    const note = createNote({
      scope: 'project',
      projectId: 'timings-http',
      type: 'fact',
      title: 'HTTP search timings passthrough',
      content: 'POST /search returns timings_ms directly from hybridSearch.',
    });

    const apiKey = 'test-timings-http-key';
    getDb()
      .prepare('INSERT INTO api_keys (id, name, key) VALUES (?, ?, ?)')
      .run('key-timings-http', 'timings-http', apiKey);

    const app = createApp();
    const httpRes = await request(app)
      .post('/search')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({
        q: 'HTTP search timings passthrough',
        project_id: 'timings-http',
        record_types: ['note'],
      });

    expect(httpRes.status).toBe(200);
    expect(httpRes.body.results.map((r: any) => r.id)).toEqual([note.id]);
    expectValidTimings(httpRes.body.timings_ms);
  });

  it('starts dense query embedding before SQLite FTS5 executes so I/O overlaps', async () => {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();

    const note = createNote({
      scope: 'project',
      projectId: 'timings-overlap',
      type: 'fact',
      title: 'Overlapped embedding and FTS5',
      content: 'Embedding request starts before synchronous SQLite FTS5 runs.',
    });

    const events: string[] = [];
    const db = getDb();
    const origPrepare = db.prepare.bind(db);
    jest.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('fts_notes MATCH')) {
        events.push('fts_prepare');
      }
      return origPrepare(sql);
    }) as any);

    setCustomEmbedder(async () => {
      events.push('embed_start');
      await new Promise((r) => setTimeout(r, 5));
      events.push('embed_resolve');
      return [1, 0, 0, 0];
    });

    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: jest.fn().mockResolvedValue([
        {
          id: 'pt-overlap',
          score: 0.95,
          payload: { record_id: note.id, record_type: 'note' },
        },
      ]),
    } as any);

    const res = await hybridSearch({
      q: 'Overlapped embedding FTS5',
      project_id: 'timings-overlap',
      record_types: ['note'],
    });

    expect(res.mode).toBe('hybrid');
    expect(res.results.map((r) => r.id)).toEqual([note.id]);
    expectValidTimings(res.timings_ms);
    expect(res.timings_ms.embed).toBeGreaterThanOrEqual(4);
    expect(events[0]).toBe('embed_start');
    expect(events.indexOf('fts_prepare')).toBeGreaterThan(events.indexOf('embed_start'));
    expect(events.indexOf('embed_resolve')).toBeGreaterThan(events.indexOf('fts_prepare'));
  });

  it('yields before FTS5 so async embedQuery advances past initial microtasks before SQLite runs', async () => {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();

    const note = createNote({
      scope: 'project',
      projectId: 'timings-yield',
      type: 'fact',
      title: 'Microtask dispatch before SQLite FTS5',
      content: 'Verifies embedQuery flushes past internal awaits before SQLite blocks.',
    });

    const events: string[] = [];
    const db = getDb();
    const origPrepare = db.prepare.bind(db);
    jest.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('fts_notes MATCH')) {
        events.push('fts_prepare');
      }
      return origPrepare(sql);
    }) as any);

    setCustomEmbedder(async () => {
      events.push('embed_start');
      // Simulate internal SDK / fetch microtask hops before socket write
      await Promise.resolve();
      await Promise.resolve();
      events.push('embed_dispatched');
      await new Promise((r) => setTimeout(r, 8));
      events.push('embed_resolve');
      return [1, 0, 0, 0];
    });

    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: jest.fn().mockResolvedValue([
        {
          id: 'pt-yield',
          score: 0.92,
          payload: { record_id: note.id, record_type: 'note' },
        },
      ]),
    } as any);

    const res = await hybridSearch({
      q: 'Microtask dispatch SQLite FTS5',
      project_id: 'timings-yield',
      record_types: ['note'],
    });

    expect(res.mode).toBe('hybrid');
    expect(res.results.map((r) => r.id)).toEqual([note.id]);
    expect(events[0]).toBe('embed_start');
    expect(events.indexOf('embed_dispatched')).toBeGreaterThan(events.indexOf('embed_start'));
    expect(events.indexOf('fts_prepare')).toBeGreaterThan(events.indexOf('embed_dispatched'));
    expect(events.indexOf('embed_resolve')).toBeGreaterThan(events.indexOf('fts_prepare'));
  });

  it('does not yield via setImmediate on BM25-only (BRAIN_EMBED=none) or store_meta mismatch paths', async () => {
    createNote({
      scope: 'project',
      projectId: 'timings-no-yield',
      type: 'fact',
      title: 'Zero-yield BM25 search',
      content: 'BM25-only search avoids event-loop yield overhead.',
    });

    const immediateSpy = jest.spyOn(global, 'setImmediate');
    const bm25Res = await hybridSearch({
      q: 'Zero-yield BM25 search',
      project_id: 'timings-no-yield',
      record_types: ['note'],
    });
    expect(bm25Res.mode).toBe('bm25');
    expect(bm25Res.results).toHaveLength(1);
    expect(immediateSpy).not.toHaveBeenCalled();

    // Also verify store_meta mismatch short-circuit does not yield
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    verifyOrCreateStoreMeta();
    // Change configured dim to trigger mismatch against persisted store_meta
    process.env.BRAIN_EMBED_DIM = '8';
    immediateSpy.mockClear();

    const mismatchRes = await hybridSearch({
      q: 'Zero-yield BM25 search',
      project_id: 'timings-no-yield',
      record_types: ['note'],
    });
    expect(mismatchRes.mode).toBe('bm25');
    expect(mismatchRes.degraded).toBeDefined();
    expect(immediateSpy).not.toHaveBeenCalled();
  });

  it('degrades cleanly to BM25 and logs a warning when SQLite dense fallback scan throws', async () => {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();

    const note = createNote({
      scope: 'project',
      projectId: 'timings-fallback-err',
      type: 'fact',
      title: 'Dense fallback resilience',
      content: 'Search still returns BM25 hits when fallback scan fails.',
    });

    setCustomEmbedder(async () => [1, 0, 0, 0]);
    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: jest.fn().mockRejectedValue(new Error('Qdrant timeout')),
    } as any);

    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation((() => {}) as any);
    const db = getDb();
    const origPrepare = db.prepare.bind(db);
    jest.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('embedding IS NOT NULL')) {
        throw new Error('simulated SQLite fallback scan error');
      }
      return origPrepare(sql);
    }) as any);

    const res = await hybridSearch({
      q: 'Dense fallback resilience',
      project_id: 'timings-fallback-err',
      record_types: ['note'],
    });

    expect(res.mode).toBe('bm25');
    expect(res.results.map((r) => r.id)).toEqual([note.id]);
    expectValidTimings(res.timings_ms);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Qdrant timeout' }),
      expect.stringContaining('Qdrant dense search failed')
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'simulated SQLite fallback scan error' }),
      expect.stringContaining('SQLite dense fallback scan failed')
    );
  });
});
