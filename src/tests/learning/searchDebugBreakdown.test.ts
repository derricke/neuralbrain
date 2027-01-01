import { randomUUID } from 'crypto';
import request from 'supertest';
import { createApp } from '../../app';
import * as embedding from '../../learning/embedding';
import * as embedWorker from '../../learning/embedWorker';
import { resetRerankerState, setCustomReranker } from '../../learning/rerank';
import { hybridSearch } from '../../learning/search';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import { getDb, resetDb } from '../../lib/db';
import { logger } from '../../lib/logger';
import { createNote } from '../../memory/noteStore';
import { captureObservations } from '../../memory/observationStore';
import { createDirectBrainMcpHandlers } from '../../routes/mcp';

describe('Search debug score_breakdown (NB-14)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_EMBED = 'none';
    delete process.env.BRAIN_VENDOR;
    delete process.env.BRAIN_ENDPOINT;
    delete process.env.BRAIN_EMBED_ENDPOINT;
    delete process.env.BRAIN_ENDPOINT_API_KEY;
    delete process.env.BRAIN_EMBED_API_KEY;
    delete process.env.BRAIN_GPU_ENDPOINT;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.BRAIN_API_KEY;
    resetRerankerState();
    embedding.setCustomEmbedder(null);
    jest.restoreAllMocks();
  });

  afterAll(() => {
    process.env = originalEnv;
    resetRerankerState();
    embedding.setCustomEmbedder(null);
    jest.restoreAllMocks();
  });

  function setupHybridEnv(): void {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();
    embedding.setCustomEmbedder(async () => [1, 0, 0, 0]);
  }

  it('omits score_breakdown when debug is unset or false, and produces identical results/scores/packing', async () => {
    setupHybridEnv();
    const projectId = 'dbg-parity';
    const noteA = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Alpha caching strategy',
      content: 'Alpha uses write-through caching in Redis.',
    });
    const noteB = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Beta caching strategy',
      content: 'Beta uses LRU caching in memory.',
    });

    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: jest.fn().mockResolvedValue([
        { id: 'p1', score: 0.9, payload: { record_id: noteA.id, record_type: 'note' } },
        { id: 'p2', score: 0.6, payload: { record_id: noteB.id, record_type: 'note' } },
      ]),
    } as any);
    setCustomReranker(async (_q, passages) =>
      passages.map((_p, index) => ({ index, score: index === 0 ? 0.3 : 0.9 }))
    );

    const baseRes = await hybridSearch({
      q: 'caching strategy',
      project_id: projectId,
      record_types: ['note'],
      limit: 10,
      max_tokens: 200,
    });
    const falseRes = await hybridSearch({
      q: 'caching strategy',
      project_id: projectId,
      record_types: ['note'],
      limit: 10,
      max_tokens: 200,
      debug: false,
    });
    const debugRes = await hybridSearch({
      q: 'caching strategy',
      project_id: projectId,
      record_types: ['note'],
      limit: 10,
      max_tokens: 200,
      debug: true,
    });

    for (const r of baseRes.results) {
      expect('score_breakdown' in r).toBe(false);
    }
    for (const r of falseRes.results) {
      expect('score_breakdown' in r).toBe(false);
    }
    expect(debugRes.results.map((r) => r.id)).toEqual(baseRes.results.map((r) => r.id));
    expect(debugRes.results.map((r) => r.score)).toEqual(baseRes.results.map((r) => r.score));
    expect(debugRes.tokens_used).toBe(baseRes.tokens_used);
    expect(debugRes.truncated_by_budget).toBe(baseRes.truncated_by_budget);
    for (const r of debugRes.results) {
      expect(r.score_breakdown).toBeDefined();
    }
  });

  it('matches exact hybrid RRF fusion and rerank math (no redundant final_score)', async () => {
    setupHybridEnv();
    const projectId = 'dbg-math';
    const noteA = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Token rotation policy',
      content: 'Rotate API tokens every ninety days.',
    });
    const noteB = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Session cookie policy',
      content: 'Session cookies expire on key rotation.',
    });

    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: jest.fn().mockResolvedValue([
        { id: 'p1', score: 0.95, payload: { record_id: noteA.id, record_type: 'note' } },
        { id: 'p2', score: 0.55, payload: { record_id: noteB.id, record_type: 'note' } },
      ]),
    } as any);
    setCustomReranker(async (_q, passages) =>
      passages.map((p, index) => ({
        index,
        score: /Token rotation/i.test(p) ? 0.85 : 0.25,
      }))
    );

    const res = await hybridSearch({
      q: 'rotation policy',
      project_id: projectId,
      record_types: ['note'],
      limit: 10,
      debug: true,
    });

    expect(res.mode).toBe('hybrid');
    expect(res.reranked).toBe(true);
    const top = res.results[0];
    const bd = top.score_breakdown!;
    expect(bd.mode).toBe('hybrid');
    expect('final_score' in bd).toBe(false);
    expect('bm25_norm' in bd).toBe(false);
    expect('entity_boost' in bd).toBe(false);

    const expectedRrfSum =
      (bd.dense_rrf ?? 0) +
      (bd.bm25_rrf ?? 0) +
      (bd.entity_graph_rrf ?? 0) +
      (bd.replacement_rrf ?? 0) +
      (bd.temporal_rrf ?? 0) +
      (bd.neighbor_rrf ?? 0);
    expect(bd.base_score).toBeCloseTo(expectedRrfSum, 10);
    expect(bd.combined_multiplier).toBeCloseTo(
      bd.tier_multiplier *
        bd.temporal_multiplier *
        bd.kind_multiplier *
        bd.density_multiplier *
        bd.signal_multiplier,
      10
    );
    expect(bd.pre_rerank_score).toBeCloseTo(bd.base_score * bd.combined_multiplier, 10);
    expect(bd.rerank_status).toBe('reranked');
    expect(bd.reranker_ce_score).toBeCloseTo(0.85, 10);
    // Top-1 had normRrf = 1.0 before rerank
    expect(top.score).toBeCloseTo((0.9 * 0.85 + 0.1 * 1.0) * bd.combined_multiplier, 10);
  });

  it('emits bm25_only keys and never mislabels boosts as *_rrf in BM25-only mode', async () => {
    resetDb();
    const projectId = 'dbg-bm25';
    createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Backup snapshot procedure',
      content: 'Run online SQLite snapshots with VACUUM INTO.',
    });

    const res = await hybridSearch({
      q: 'backup snapshot',
      project_id: projectId,
      record_types: ['note'],
      limit: 10,
      debug: true,
    });

    expect(res.mode).toBe('bm25');
    expect(res.results.length).toBeGreaterThan(0);
    const bd = res.results[0].score_breakdown!;
    expect(bd.mode).toBe('bm25_only');
    expect(bd.bm25_norm).toBeGreaterThan(0);
    expect(bd.entity_boost).toBe(0);
    expect(bd.replacement_boost).toBe(0);
    expect(bd.temporal_boost).toBe(0);
    expect(bd.neighbor_boost).toBe(0);
    expect('dense_rrf' in bd).toBe(false);
    expect('bm25_rrf' in bd).toBe(false);
    expect('entity_graph_rrf' in bd).toBe(false);
    expect(bd.rerank_status).toBe('skipped');
    expect(bd.pre_rerank_score).toBeUndefined();
  });

  it('reports tail_scaled and not_in_rerank_pool when tail exceeds vendor rerank pool cap', async () => {
    process.env.BRAIN_EMBED = 'vendor';
    process.env.BRAIN_VENDOR = 'openai';
    process.env.OPENAI_API_KEY = 'test-key';
    resetDb();
    verifyOrCreateStoreMeta();
    embedding.setCustomEmbedder(async () => [1, 0, 0, 0]);

    const projectId = 'dbg-tail';
    // One high-multiplier prompt observation drives maxPoolRrf > 0.1 so low CE scores
    // produce tailCeiling < maxTailRrf and exercise tail_scaled.
    const boostedObsId = captureObservations([
      {
        scope: 'project',
        project_id: projectId,
        kind: 'prompt',
        input: 'Shared tailkeyword boosted prompt anchor.',
        output: 'Anchor response.',
      },
    ]).ids[0];
    const noteIds: string[] = [];
    for (let i = 0; i < 51; i++) {
      const n = createNote({
        scope: 'project',
        projectId,
        type: 'fact',
        title: `Tail test record ${i}`,
        content: `Shared tailkeyword entry number ${i}.`,
      });
      noteIds.push(n.id);
    }

    const qdrantHits = [
      { id: 'pt-obs', score: 0.99, payload: { record_id: boostedObsId, record_type: 'observation' } },
      ...noteIds.map((id, i) => ({
        id: `pt-${i}`,
        score: 0.95 - i * 0.005,
        payload: { record_id: id, record_type: 'note' },
      })),
    ];
    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: jest.fn().mockResolvedValue(qdrantHits),
    } as any);

    // Case A: very low pool CE scores + high maxPoolRrf force tailCeiling < maxTailRrf -> tail_scaled
    setCustomReranker(async (_q, passages) =>
      passages.map((_p, index) => ({ index, score: 0.0001 }))
    );
    const scaledRes = await hybridSearch({
      q: 'tailkeyword',
      project_id: projectId,
      record_types: ['observation', 'note'],
      kind_weights: { prompt: 10 },
      limit: 52,
      debug: true,
    });
    expect(scaledRes.results.length).toBe(52);
    const scaledTail = scaledRes.results.filter(
      (r) => r.score_breakdown?.rerank_status === 'tail_scaled'
    );
    expect(scaledTail.length).toBe(2);
    for (const item of scaledTail) {
      const bd = item.score_breakdown!;
      expect(bd.tail_scale).toBeDefined();
      expect(bd.tail_scale!).toBeGreaterThan(0);
      expect(bd.tail_scale!).toBeLessThan(1);
      expect(bd.pre_rerank_score).toBeDefined();
      expect(item.score).toBeCloseTo(bd.pre_rerank_score! * bd.tail_scale!, 10);
    }

    // Case B: high pool CE scores keep tailCeiling >= maxTailRrf -> not_in_rerank_pool
    setCustomReranker(async (_q, passages) =>
      passages.map((_p, index) => ({ index, score: 0.99 }))
    );
    const unscaledRes = await hybridSearch({
      q: 'tailkeyword',
      project_id: projectId,
      record_types: ['observation', 'note'],
      kind_weights: { prompt: 10 },
      limit: 52,
      debug: true,
    });
    const unscaledTail = unscaledRes.results.filter(
      (r) => r.score_breakdown?.rerank_status === 'not_in_rerank_pool'
    );
    expect(unscaledTail.length).toBe(2);
    for (const item of unscaledTail) {
      const bd = item.score_breakdown!;
      expect(bd.tail_scale).toBeUndefined();
      expect(bd.pre_rerank_score).toBeDefined();
      expect(item.score).toBeCloseTo(bd.pre_rerank_score!, 10);
    }
  });

  it('marks pool items missing a CE score as no_ce_score', async () => {
    setupHybridEnv();
    const projectId = 'dbg-noce';
    const noteA = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Primary widget spec',
      content: 'Primary widget handles requests.',
    });
    const noteB = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Secondary widget spec',
      content: 'Secondary widget logs events.',
    });

    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: jest.fn().mockResolvedValue([
        { id: 'p1', score: 0.9, payload: { record_id: noteA.id, record_type: 'note' } },
        { id: 'p2', score: 0.5, payload: { record_id: noteB.id, record_type: 'note' } },
      ]),
    } as any);
    // Only return a CE score for index 0
    setCustomReranker(async () => [{ index: 0, score: 0.8 }]);

    const res = await hybridSearch({
      q: 'widget spec',
      project_id: projectId,
      record_types: ['note'],
      limit: 10,
      debug: true,
    });
    const byId = new Map(res.results.map((r) => [r.id, r]));
    expect(byId.get(noteA.id)?.score_breakdown?.rerank_status).toBe('reranked');
    expect(byId.get(noteA.id)?.score_breakdown?.reranker_ce_score).toBeCloseTo(0.8, 10);
    expect(byId.get(noteB.id)?.score_breakdown?.rerank_status).toBe('no_ce_score');
    expect(byId.get(noteB.id)?.score_breakdown?.reranker_ce_score).toBeUndefined();
    expect(byId.get(noteB.id)?.score_breakdown?.pre_rerank_score).toBeDefined();
  });

  it('marks rerank_status as failed_open and omits pre_rerank_score when reranker returns empty/throws', async () => {
    setupHybridEnv();
    const projectId = 'dbg-failopen';
    const noteA = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Gamma queue worker',
      content: 'Gamma processes async jobs.',
    });
    const noteB = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Delta queue worker',
      content: 'Delta drains retry queues.',
    });

    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: jest.fn().mockResolvedValue([
        { id: 'p1', score: 0.9, payload: { record_id: noteA.id, record_type: 'note' } },
        { id: 'p2', score: 0.7, payload: { record_id: noteB.id, record_type: 'note' } },
      ]),
    } as any);
    jest.spyOn(logger, 'warn').mockImplementation((() => {}) as any);
    setCustomReranker(async () => []);

    const res = await hybridSearch({
      q: 'queue worker',
      project_id: projectId,
      record_types: ['note'],
      limit: 10,
      debug: true,
    });
    expect(res.reranked).toBe(false);
    expect(res.results.length).toBe(2);
    for (const r of res.results) {
      expect(r.score_breakdown?.rerank_status).toBe('failed_open');
      expect(r.score_breakdown?.pre_rerank_score).toBeUndefined();
    }
  });

  it('handles sub-query expanded multi-clause queries accurately', async () => {
    setupHybridEnv();
    const projectId = 'dbg-subquery';
    createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Redis eviction settings',
      content: 'Redis uses allkeys-lru eviction in production.',
    });
    createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'SQLite WAL checkpointing',
      content: 'SQLite runs WAL mode with periodic checkpoints.',
    });

    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: jest.fn().mockResolvedValue([]),
    } as any);
    setCustomReranker(async (_q, passages) =>
      passages.map((_p, index) => ({ index, score: 0.5 }))
    );

    const res = await hybridSearch({
      q: 'Compare Redis eviction and SQLite WAL checkpointing',
      project_id: projectId,
      record_types: ['note'],
      limit: 10,
      debug: true,
    });

    expect(res.results.length).toBe(2);
    for (const r of res.results) {
      const bd = r.score_breakdown!;
      expect(bd.mode).toBe('hybrid');
      expect(bd.bm25_score).toBeGreaterThan(0);
      expect(bd.bm25_rrf).toBeGreaterThan(0);
      expect(bd.base_score).toBeCloseTo(
        (bd.dense_rrf ?? 0) +
          (bd.bm25_rrf ?? 0) +
          (bd.entity_graph_rrf ?? 0) +
          (bd.replacement_rrf ?? 0) +
          (bd.temporal_rrf ?? 0) +
          (bd.neighbor_rrf ?? 0),
        10
      );
    }
  });

  it('returns 400 from POST /search on non-boolean debug values', async () => {
    resetDb();
    const apiKey = 'test_api_key_nb14';
    getDb()
      .prepare(`INSERT INTO api_keys (id, name, key, created_at) VALUES (?, 'nb14', ?, datetime('now'))`)
      .run(randomUUID(), apiKey);
    const app = createApp();
    const res = await request(app)
      .post('/search')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({ q: 'hello', debug: 'true' });
    expect(res.status).toBe(400);
    expect(res.body?.error?.code).toBe('SCHEMA_INVALID');
    expect(res.body?.error?.message).toContain('debug must be a boolean');
  });

  it('omits score_breakdown in MCP brain_search even if caller passes debug: true', async () => {
    resetDb();
    const projectId = 'dbg-mcp';
    createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'MCP lean response',
      content: 'MCP responses omit debug score breakdowns.',
    });

    const handlers = createDirectBrainMcpHandlers(projectId);
    const out = await handlers.brainSearch({
      q: 'MCP lean response',
      project_id: projectId,
      record_types: ['note'],
      debug: true,
    } as any);
    expect(out.isError).not.toBe(true);
    const parsed = JSON.parse(out.content[0].text);
    expect(parsed.results.length).toBeGreaterThan(0);
    for (const r of parsed.results) {
      expect('score_breakdown' in r).toBe(false);
    }
  });
});
