import fs from 'fs';
import os from 'os';
import path from 'path';
import { initializeBrainHome } from '../../cli';
import * as embedding from '../../learning/embedding';
import * as embedWorker from '../../learning/embedWorker';
import {
  LOCAL_RERANK_MODEL_ID,
  REMOTE_RERANK_MODEL_ID,
  VENDOR_RERANK_MODELS,
  calibrateRerankScore,
  getRerankerAvailability,
  isRerankerAvailable,
  rerankPassages,
  resetRerankerState,
  resolveRerankerConfig,
  setCustomReranker,
  sigmoid,
} from '../../learning/rerank';
import { hybridSearch } from '../../learning/search';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import * as condenser from '../../lib/condenser';
import { getDb, resetDb } from '../../lib/db';
import { logger } from '../../lib/logger';
import { createNote } from '../../memory/noteStore';
import { captureObservations } from '../../memory/observationStore';
import { captureTrajectories } from '../../memory/trajectoryStore';

describe('Cross-Encoder Reranker (A4)', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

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
    resetRerankerState();
    embedding.setCustomEmbedder(null);
    resetDb();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = originalFetch;
    resetRerankerState();
    embedding.setCustomEmbedder(null);
    resetDb();
    process.env = { ...originalEnv };
  });

  describe('resolveRerankerConfig & score calibration', () => {
    it('couples tier and pinned model directly to BRAIN_EMBED with zero new flags', () => {
      process.env.BRAIN_EMBED = 'none';
      expect(resolveRerankerConfig()).toEqual({
        tier: 'none',
        model: null,
        endpoint: null,
        vendor: null,
      });

      process.env.BRAIN_EMBED = 'local';
      expect(resolveRerankerConfig()).toEqual({
        tier: 'local',
        model: LOCAL_RERANK_MODEL_ID,
        endpoint: null,
        vendor: null,
      });

      process.env.BRAIN_EMBED = 'local-gpu';
      process.env.BRAIN_GPU_ENDPOINT = 'http://127.0.0.1:7997/';
      expect(resolveRerankerConfig()).toEqual({
        tier: 'local-gpu',
        model: REMOTE_RERANK_MODEL_ID,
        endpoint: 'http://127.0.0.1:7997',
        vendor: null,
      });

      process.env.BRAIN_EMBED = 'remote';
      process.env.BRAIN_ENDPOINT = 'http://gpu-box.local:7997/';
      expect(resolveRerankerConfig()).toEqual({
        tier: 'remote',
        model: REMOTE_RERANK_MODEL_ID,
        endpoint: 'http://gpu-box.local:7997',
        vendor: null,
      });

      process.env.BRAIN_EMBED = 'vendor';
      process.env.BRAIN_VENDOR = 'openai';
      expect(resolveRerankerConfig()).toEqual({
        tier: 'vendor',
        model: VENDOR_RERANK_MODELS.openai,
        endpoint: null,
        vendor: 'openai',
      });

      process.env.BRAIN_VENDOR = 'google';
      expect(resolveRerankerConfig()).toEqual({
        tier: 'vendor',
        model: VENDOR_RERANK_MODELS.google,
        endpoint: null,
        vendor: 'google',
      });
    });

    it('calibrates logits via sigmoid and clamps normalized scores to [0, 1]', () => {
      expect(sigmoid(0)).toBeCloseTo(0.5, 6);
      expect(sigmoid(4)).toBeGreaterThan(0.98);
      expect(sigmoid(-4)).toBeLessThan(0.02);
      expect(sigmoid(NaN)).toBe(0);

      expect(calibrateRerankScore(2.5, true)).toBeCloseTo(sigmoid(2.5), 6);
      expect(calibrateRerankScore(0.75, false)).toBe(0.75);
      expect(calibrateRerankScore(1.5, false)).toBe(1);
      expect(calibrateRerankScore(-0.2, false)).toBe(0);
    });
  });

  describe('all 5 BRAIN_EMBED tiers', () => {
    it('BRAIN_EMBED=none returns null without invoking network or ONNX', async () => {
      process.env.BRAIN_EMBED = 'none';
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as any;

      const scores = await rerankPassages('citrus fruits', ['fresh limes and lemons', 'guitar strings']);
      expect(scores).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('BRAIN_EMBED=local lazy-loads ONNX cross-encoder once and calibrates raw logits', async () => {
      process.env.BRAIN_EMBED = 'local';

      const mockTokenizer = jest.fn((queries: string[], opts: any) => ({ queries, opts }));
      const mockModel = jest.fn(async () => ({
        logits: {
          dims: [2, 1],
          data: new Float32Array([-3.0, 3.5]),
        },
      }));
      const fromPretrainedTok = jest.fn().mockResolvedValue(mockTokenizer);
      const fromPretrainedModel = jest.fn().mockResolvedValue(mockModel);

      const loadSpy = jest.spyOn(embedding, 'loadTransformers').mockResolvedValue({
        env: {},
        AutoTokenizer: { from_pretrained: fromPretrainedTok },
        AutoModelForSequenceClassification: { from_pretrained: fromPretrainedModel },
      } as any);

      const first = await rerankPassages('citrus fruits', ['old bicycle', 'fresh lime and lemon']);
      expect(first).not.toBeNull();
      expect(first!.length).toBe(2);
      expect(first![0].index).toBe(0);
      expect(first![0].score).toBeLessThan(0.1);
      expect(first![1].index).toBe(1);
      expect(first![1].score).toBeGreaterThan(0.95);
      expect(fromPretrainedTok).toHaveBeenCalledWith(LOCAL_RERANK_MODEL_ID);
      expect(fromPretrainedModel).toHaveBeenCalledWith(LOCAL_RERANK_MODEL_ID, { dtype: 'q8' });

      // Second call reuses cached singleton without reloading model
      const second = await rerankPassages('citrus fruits', ['old bicycle', 'fresh lime and lemon']);
      expect(second).not.toBeNull();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(fromPretrainedModel).toHaveBeenCalledTimes(1);
      expect(mockModel).toHaveBeenCalledTimes(2);
    });

    it('BRAIN_EMBED=local-gpu calls /rerank with BAAI/bge-reranker-v2-m3', async () => {
      process.env.BRAIN_EMBED = 'local-gpu';
      process.env.BRAIN_GPU_ENDPOINT = 'http://127.0.0.1:7997';

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            { index: 1, relevance_score: 0.94 },
            { index: 0, relevance_score: 0.12 },
          ],
        }),
      });
      global.fetch = fetchMock as any;

      const scores = await rerankPassages('musical instruments', ['coffee mug', 'Fender Stratocaster']);
      expect(scores).toEqual([
        { index: 1, score: 0.94 },
        { index: 0, score: 0.12 },
      ]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('http://127.0.0.1:7997/rerank');
      const body = JSON.parse(init.body);
      expect(body.model).toBe(REMOTE_RERANK_MODEL_ID);
      expect(body.query).toBe('musical instruments');
      expect(body.documents).toEqual(['coffee mug', 'Fender Stratocaster']);
    });

    it('BRAIN_EMBED=remote calls /rerank with auth header and calibrates raw logits if returned', async () => {
      process.env.BRAIN_EMBED = 'remote';
      process.env.BRAIN_ENDPOINT = 'https://embed.example.com/v1';
      process.env.BRAIN_ENDPOINT_API_KEY = 'secret-remote-key';

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            { index: 0, relevance_score: -2.0 },
            { index: 1, relevance_score: 4.0 },
          ],
        }),
      });
      global.fetch = fetchMock as any;

      const scores = await rerankPassages('health devices', ['desk lamp', 'rechargeable hearing aids']);
      expect(scores).not.toBeNull();
      expect(scores![0].score).toBeCloseTo(sigmoid(-2.0), 5);
      expect(scores![1].score).toBeCloseTo(sigmoid(4.0), 5);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://embed.example.com/v1/rerank');
      expect(init.headers.Authorization).toBe('Bearer secret-remote-key');
      expect(JSON.parse(init.body).model).toBe(REMOTE_RERANK_MODEL_ID);
    });

    it('BRAIN_EMBED=vendor (openai) uses gpt-4o-mini structured JSON and validates output strictly', async () => {
      process.env.BRAIN_EMBED = 'vendor';
      process.env.BRAIN_VENDOR = 'openai';
      process.env.OPENAI_API_KEY = 'sk-test-key';

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  scores: [
                    { index: 0, score: 0.15 },
                    { index: 1, score: 0.91 },
                    { index: 99, score: 0.99 }, // invalid out-of-range index ignored
                    { index: 1, score: 0.01 }, // duplicate index ignored
                  ],
                }),
              },
            },
          ],
        }),
      });
      global.fetch = fetchMock as any;

      const scores = await rerankPassages('baked goods', ['motor oil', 'sourdough baguette']);
      expect(scores).toEqual([
        { index: 0, score: 0.15 },
        { index: 1, score: 0.91 },
      ]);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://api.openai.com/v1/chat/completions');
      expect(init.headers.Authorization).toBe('Bearer sk-test-key');
      const body = JSON.parse(init.body);
      expect(body.model).toBe(VENDOR_RERANK_MODELS.openai);
      expect(body.response_format).toEqual({ type: 'json_object' });
    });

    it('BRAIN_EMBED=vendor (google) uses gemini-2.5-flash-lite structured JSON', async () => {
      process.env.BRAIN_EMBED = 'vendor';
      process.env.BRAIN_VENDOR = 'google';
      process.env.GOOGLE_API_KEY = 'AIza-test-key';

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      scores: [
                        { index: 0, score: 0.88 },
                        { index: 1, score: 0.05 },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      });
      global.fetch = fetchMock as any;

      const scores = await rerankPassages('citrus fruits', ['fresh lemon zest', 'hiking boots']);
      expect(scores).toEqual([
        { index: 0, score: 0.88 },
        { index: 1, score: 0.05 },
      ]);

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toContain(VENDOR_RERANK_MODELS.google);
      expect(init.headers['x-goog-api-key']).toBe('AIza-test-key');
      const body = JSON.parse(init.body);
      expect(body.generationConfig.responseMimeType).toBe('application/json');
    });
  });

  describe('fail-open & 404 cooldown short-circuit', () => {
    it('fails open on network error, timeout, and malformed JSON', async () => {
      process.env.BRAIN_EMBED = 'local-gpu';
      process.env.BRAIN_GPU_ENDPOINT = 'http://127.0.0.1:7997';
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation((() => {}) as any);

      // Network error
      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as any;
      expect(await rerankPassages('query', ['a', 'b'])).toBeNull();

      // Timeout / AbortError
      resetRerankerState();
      const abortErr = new Error('The operation was aborted due to timeout');
      abortErr.name = 'TimeoutError';
      global.fetch = jest.fn().mockRejectedValue(abortErr) as any;
      expect(await rerankPassages('query', ['a', 'b'])).toBeNull();

      // Malformed JSON
      resetRerankerState();
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ unexpected: true }),
      }) as any;
      expect(await rerankPassages('query', ['a', 'b'])).toBeNull();

      expect(warnSpy).toHaveBeenCalled();
    });

    it('applies transient cooldown on timeout, HTTP 5xx, and local ONNX load failure across all tiers', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation((() => {}) as any);

      // 1. Timeout on local-gpu -> cooldown -> isRerankerAvailable() === false & short-circuit
      process.env.BRAIN_EMBED = 'local-gpu';
      process.env.BRAIN_GPU_ENDPOINT = 'http://127.0.0.1:7997';
      expect(isRerankerAvailable()).toBe(true);

      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      const timeoutFetch = jest.fn().mockRejectedValue(timeoutErr);
      global.fetch = timeoutFetch as any;
      expect(await rerankPassages('query timeout', ['a', 'b'])).toBeNull();
      expect(isRerankerAvailable()).toBe(false);
      expect(await rerankPassages('query timeout 2', ['a', 'b'])).toBeNull();
      expect(timeoutFetch).toHaveBeenCalledTimes(1);

      // 2. HTTP 503 on remote -> cooldown -> isRerankerAvailable() === false
      resetRerankerState();
      process.env.BRAIN_EMBED = 'remote';
      process.env.BRAIN_ENDPOINT = 'https://embed.example.com/v1';
      expect(isRerankerAvailable()).toBe(true);

      const err503Fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
      });
      global.fetch = err503Fetch as any;
      expect(await rerankPassages('query 503', ['a', 'b'])).toBeNull();
      expect(isRerankerAvailable()).toBe(false);
      expect(await rerankPassages('query 503 2', ['a', 'b'])).toBeNull();
      expect(err503Fetch).toHaveBeenCalledTimes(1);

      // 3. Failed local ONNX model load -> cooldown -> isRerankerAvailable() === false
      resetRerankerState();
      process.env.BRAIN_EMBED = 'local';
      expect(isRerankerAvailable()).toBe(true);

      const loadSpy = jest
        .spyOn(embedding, 'loadTransformers')
        .mockRejectedValue(new Error('ONNX runtime failed to initialize'));
      expect(await rerankPassages('query local', ['a', 'b'])).toBeNull();
      expect(isRerankerAvailable()).toBe(false);
      expect(await rerankPassages('query local 2', ['a', 'b'])).toBeNull();
      expect(loadSpy).toHaveBeenCalledTimes(1);

      expect(warnSpy).toHaveBeenCalled();
    });

    it('caches cooldown on HTTP 404/400/501 so subsequent calls short-circuit without hitting fetch', async () => {
      process.env.BRAIN_EMBED = 'local-gpu';
      process.env.BRAIN_GPU_ENDPOINT = 'http://127.0.0.1:7997';
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation((() => {}) as any);

      const fetchMock = jest.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      });
      global.fetch = fetchMock as any;

      // First call hits /rerank, gets 404, logs one warning, sets cooldown
      expect(await rerankPassages('query 1', ['a', 'b'])).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Second call short-circuits immediately (0 fetch calls, 0 extra warnings)
      expect(await rerankPassages('query 2', ['c', 'd'])).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Resetting state clears cooldown
      resetRerankerState();
      expect(await rerankPassages('query 3', ['e', 'f'])).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('isRerankerAvailable() returns false while on 404/422 cooldown and skips passage building in hybridSearch()', async () => {
      process.env.BRAIN_EMBED = 'none';
      expect(isRerankerAvailable()).toBe(false);

      process.env.BRAIN_EMBED = 'local';
      expect(isRerankerAvailable()).toBe(true);
      embedding.setCustomEmbedder(async () => [1, 0, 0, 0]);
      expect(isRerankerAvailable()).toBe(false);
      setCustomReranker(async () => [{ index: 0, score: 0.9 }]);
      expect(isRerankerAvailable()).toBe(true);
      setCustomReranker(null);

      // local-gpu tier: available initially, false during 422 / 404 cooldown
      process.env.BRAIN_EMBED = 'local-gpu';
      process.env.BRAIN_GPU_ENDPOINT = 'http://127.0.0.1:7997';
      process.env.BRAIN_EMBED_MODEL = 'nomic';
      process.env.BRAIN_EMBED_DIM = '4';
      resetDb();
      verifyOrCreateStoreMeta();
      expect(isRerankerAvailable()).toBe(true);

      const projectId = 'rerank-cooldown-skip';
      const longFiller = 'background context details '.repeat(40);
      const noteA = createNote({
        scope: 'project',
        projectId,
        type: 'fact',
        title: 'Alpha cooldown note',
        content: `Alpha cache policy details. ${longFiller}`,
      });
      const noteB = createNote({
        scope: 'project',
        projectId,
        type: 'fact',
        title: 'Beta cooldown note',
        content: `Beta cache policy details. ${longFiller}`,
      });

      jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
        search: jest.fn().mockResolvedValue([
          { id: 'ca', score: 0.9, payload: { record_id: noteA.id, record_type: 'note' } },
          { id: 'cb', score: 0.8, payload: { record_id: noteB.id, record_type: 'note' } },
        ]),
      } as any);
      jest.spyOn(logger, 'warn').mockImplementation((() => {}) as any);

      const fetchMock = jest.fn().mockResolvedValue({
        ok: false,
        status: 422,
        statusText: 'Unprocessable Entity',
      });
      global.fetch = fetchMock as any;

      const snippetSpy = jest.spyOn(condenser, 'extractQueryFocusedSnippet');

      // First hybridSearch builds passages and triggers 422 cooldown
      const first = await hybridSearch({
        q: 'cache policy',
        project_id: projectId,
        record_types: ['note'],
        limit: 10,
      });
      expect(first.mode).toBe('hybrid');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(snippetSpy).toHaveBeenCalled();
      expect(isRerankerAvailable()).toBe(false);

      // Second hybridSearch while on cooldown skips buildRerankPassage and fetch entirely
      snippetSpy.mockClear();
      const second = await hybridSearch({
        q: 'cache policy',
        project_id: projectId,
        record_types: ['note'],
        limit: 10,
      });
      expect(second.mode).toBe('hybrid');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(snippetSpy).not.toHaveBeenCalled();

      // Also verify 404 triggers cooldown and flips isRerankerAvailable() to false
      resetRerankerState();
      expect(isRerankerAvailable()).toBe(true);
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      });
      expect(await rerankPassages('query 404', ['a', 'b'])).toBeNull();
      expect(isRerankerAvailable()).toBe(false);
    });
  });

  describe('hybridSearch() integration across all record types', () => {
    it('reranks observations, notes, trajectories, and summaries and records timings_ms.rerank', async () => {
      process.env.BRAIN_EMBED = 'local';
      process.env.BRAIN_EMBED_MODEL = 'nomic';
      process.env.BRAIN_EMBED_DIM = '4';
      resetDb();
      verifyOrCreateStoreMeta();

      const projectId = 'rerank-integration';

      // Note: high lexical match for "kitchen" but semantically about paint
      const noteDistractor = createNote({
        scope: 'project',
        projectId,
        type: 'fact',
        title: 'Kitchen wall paint',
        content: 'Painted the kitchen cabinets white last weekend. '.repeat(20),
      });

      // Note: taxonomic match for "citrus fruits" ("lime and lemon")
      const noteTarget = createNote({
        scope: 'project',
        projectId,
        type: 'fact',
        title: 'Groceries note',
        content: 'Bought fresh lime and lemon for the kitchen tart recipe.',
      });

      // Observation: long body to verify crisp passage extraction
      const obsTargetId = captureObservations([
        {
          scope: 'project',
          project_id: projectId,
          kind: 'prompt',
          input: 'In the kitchen I squeezed grapefruit and tangerine juice. ' + 'filler text '.repeat(80),
          output: 'Recorded citrus preparation details.',
        },
      ]).ids[0];

      // Trajectory
      const trajTargetId = captureTrajectories([
        {
          scope: 'project',
          project_id: projectId,
          task_type: 'cooking',
          description: 'Prepare kitchen citrus marinade with blood orange',
          result: 'Marinade completed successfully.',
          success: true,
        },
      ]).ids[0];

      // Summary with claim
      const db = getDb();
      const summaryId = 'sum-rerank-1';
      db.prepare(
        `INSERT INTO summaries (id, scope, project_id, kind, outcome, producer_tier, producer_model, prompt_version, is_latest, created_at)
         VALUES (?, 'project', ?, 'session', 'success', 'agent', 'test-agent', 'v1', 1, strftime('%s','now'))`
      ).run(summaryId, projectId);
      db.prepare(
        `INSERT INTO summary_claims (id, summary_id, text, ordinal) VALUES (?, ?, ?, 0)`
      ).run('claim-rerank-1', summaryId, 'Kitchen inventory includes key lime and Meyer lemon.');
      db.prepare(
        `INSERT INTO fts_summaries (record_id, text) VALUES (?, ?)`
      ).run(summaryId, 'Kitchen inventory includes key lime and Meyer lemon.');

      embedding.setCustomEmbedder(async () => [1, 0, 0, 0]);
      jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
        search: jest.fn().mockResolvedValue([
          { id: 'p1', score: 0.95, payload: { record_id: noteDistractor.id, record_type: 'note' } },
          { id: 'p2', score: 0.70, payload: { record_id: noteTarget.id, record_type: 'note' } },
          { id: 'p3', score: 0.65, payload: { record_id: obsTargetId, record_type: 'observation' } },
          { id: 'p4', score: 0.60, payload: { record_id: trajTargetId, record_type: 'trajectory' } },
          { id: 'p5', score: 0.55, payload: { record_id: summaryId, record_type: 'summary' } },
        ]),
      } as any);

      let capturedPassages: string[] = [];
      setCustomReranker(async (_query, passages) => {
        capturedPassages = passages;
        // Score citrus passages much higher than the wall paint distractor
        return passages.map((p, index) => ({
          index,
          score: /lime|lemon|grapefruit|orange/i.test(p) ? 0.95 : 0.05,
        }));
      });

      const res = await hybridSearch({
        q: 'kitchen citrus fruits',
        project_id: projectId,
        record_types: ['note', 'observation', 'trajectory', 'summary'],
        limit: 10,
      });

      expect(res.mode).toBe('hybrid');
      expect(res.reranked).toBe(true);
      expect(res.timings_ms).toBeDefined();
      expect(res.timings_ms!.rerank).toBeGreaterThanOrEqual(0);
      expect(capturedPassages.length).toBe(5);
      // Every passage sent to the cross-encoder is crisply bounded (<= 400 chars)
      for (const p of capturedPassages) {
        expect(p.length).toBeGreaterThan(10);
        expect(p.length).toBeLessThanOrEqual(400);
      }

      // Distractor was rank 1 in RRF/Qdrant, but reranker demoted it to last
      expect(res.results[res.results.length - 1].id).toBe(noteDistractor.id);
      expect(res.results.slice(0, 4).map((r) => r.id)).toEqual(
        expect.arrayContaining([noteTarget.id, obsTargetId, trajTargetId, summaryId])
      );
    });

    it('fails open to exact RRF order when reranker throws, and skips rerank in BM25-only mode', async () => {
      process.env.BRAIN_EMBED = 'local';
      process.env.BRAIN_EMBED_MODEL = 'nomic';
      process.env.BRAIN_EMBED_DIM = '4';
      resetDb();
      verifyOrCreateStoreMeta();

      const projectId = 'rerank-failopen';
      const noteA = createNote({
        scope: 'project',
        projectId,
        type: 'fact',
        title: 'Alpha cache policy',
        content: 'Alpha cache uses LRU eviction.',
      });
      const noteB = createNote({
        scope: 'project',
        projectId,
        type: 'fact',
        title: 'Beta cache policy',
        content: 'Beta cache uses FIFO eviction.',
      });

      embedding.setCustomEmbedder(async () => [1, 0, 0, 0]);
      jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
        search: jest.fn().mockResolvedValue([
          { id: 'qa', score: 0.95, payload: { record_id: noteA.id, record_type: 'note' } },
          { id: 'qb', score: 0.50, payload: { record_id: noteB.id, record_type: 'note' } },
        ]),
      } as any);

      // Baseline without reranker
      const rrfOnly = await hybridSearch({
        q: 'cache policy',
        project_id: projectId,
        record_types: ['note'],
      });
      expect(rrfOnly.results.map((r) => r.id)).toEqual([noteA.id, noteB.id]);

      // Reranker throws -> exact RRF order preserved, reranked: false, and reranker-scale min_score fails open
      jest.spyOn(logger, 'warn').mockImplementation((() => {}) as any);
      setCustomReranker(async () => {
        throw new Error('simulated reranker outage');
      });
      const failedOpen = await hybridSearch({
        q: 'cache policy',
        project_id: projectId,
        record_types: ['note'],
        min_score: 0.2, // Reranker-scale floor (well above raw RRF ~0.03); must fail open!
      });
      expect(failedOpen.mode).toBe('hybrid');
      expect(failedOpen.reranked).toBe(false);
      expect(failedOpen.results.map((r) => r.id)).toEqual([noteA.id, noteB.id]);

      // When reranking succeeds, min_score filters on calibrated reranked scores as expected
      setCustomReranker(async (_q, passages) =>
        passages.map((p, index) => ({
          index,
          score: p.includes('Alpha') ? 0.9 : 0.01,
        }))
      );
      const rerankedFiltered = await hybridSearch({
        q: 'cache policy',
        project_id: projectId,
        record_types: ['note'],
        min_score: 0.5,
      });
      expect(rerankedFiltered.mode).toBe('hybrid');
      expect(rerankedFiltered.reranked).toBe(true);
      expect(rerankedFiltered.results.map((r) => r.id)).toEqual([noteA.id]);

      // BM25-only mode never invokes reranker and preserves min_score behavior
      process.env.BRAIN_EMBED = 'none';
      const spyReranker = jest.fn();
      setCustomReranker(spyReranker);
      const bm25Res = await hybridSearch({
        q: 'cache policy',
        project_id: projectId,
        record_types: ['note'],
      });
      expect(bm25Res.mode).toBe('bm25');
      expect(bm25Res.reranked).toBe(false);
      expect(spyReranker).not.toHaveBeenCalled();
      expect(bm25Res.timings_ms!.rerank).toBe(0);
    });

    it('keeps failing open on min_score across consecutive searches during reranker cooldown', async () => {
      process.env.BRAIN_EMBED = 'local-gpu';
      process.env.BRAIN_GPU_ENDPOINT = 'http://127.0.0.1:7997';
      process.env.BRAIN_EMBED_MODEL = 'nomic';
      process.env.BRAIN_EMBED_DIM = '4';
      resetDb();
      verifyOrCreateStoreMeta();

      const projectId = 'rerank-cooldown-min-score';
      const noteA = createNote({
        scope: 'project',
        projectId,
        type: 'fact',
        title: 'Alpha cache policy',
        content: 'Alpha cache uses LRU eviction.',
      });
      const noteB = createNote({
        scope: 'project',
        projectId,
        type: 'fact',
        title: 'Beta cache policy',
        content: 'Beta cache uses FIFO eviction.',
      });

      embedding.setCustomEmbedder(async () => [1, 0, 0, 0]);
      jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
        search: jest.fn().mockResolvedValue([
          { id: 'qa', score: 0.95, payload: { record_id: noteA.id, record_type: 'note' } },
          { id: 'qb', score: 0.50, payload: { record_id: noteB.id, record_type: 'note' } },
        ]),
      } as any);
      jest.spyOn(logger, 'warn').mockImplementation((() => {}) as any);

      const fetchMock = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      global.fetch = fetchMock as any;

      expect(getRerankerAvailability()).toBe('available');

      // Search 1: reranker fails, enters cooldown, and fails open on reranker-scale min_score
      const first = await hybridSearch({
        q: 'cache policy',
        project_id: projectId,
        record_types: ['note'],
        min_score: 0.2,
      });
      expect(first.mode).toBe('hybrid');
      expect(first.reranked).toBe(false);
      expect(first.results.map((r) => r.id)).toEqual([noteA.id, noteB.id]);
      expect(getRerankerAvailability()).toBe('cooldown');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Search 2: while on cooldown, short-circuits fetch AND still fails open on min_score
      const second = await hybridSearch({
        q: 'cache policy',
        project_id: projectId,
        record_types: ['note'],
        min_score: 0.2,
      });
      expect(second.mode).toBe('hybrid');
      expect(second.reranked).toBe(false);
      expect(second.results.map((r) => r.id)).toEqual([noteA.id, noteB.id]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('initializeBrainHome embedder-tier configuration', () => {
    it('writes remote and vendor embedder settings cleanly with zero new reranker flags', () => {
      const tmpHome1 = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-rerank-remote-'));
      const tmpHome2 = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-rerank-vendor-'));
      try {
        const resRemote = initializeBrainHome({
          homeDir: tmpHome1,
          mode: 'docker',
          embedTier: 'remote',
          endpoint: 'http://gpu.lan:7997/',
        });
        const envRemote = fs.readFileSync(resRemote.envPath, 'utf8');
        expect(envRemote).toContain('BRAIN_EMBED=remote');
        expect(envRemote).toContain('BRAIN_ENDPOINT=http://gpu.lan:7997');
        expect(envRemote).not.toContain('BRAIN_RERANK');

        const resVendor = initializeBrainHome({
          homeDir: tmpHome2,
          mode: 'qdrant-docker',
          embedTier: 'vendor',
          vendor: 'openai',
          vendorApiKey: 'sk-install-test',
        });
        const envVendor = fs.readFileSync(resVendor.envPath, 'utf8');
        expect(envVendor).toContain('BRAIN_EMBED=vendor');
        expect(envVendor).toContain('BRAIN_VENDOR=openai');
        expect(envVendor).toContain('OPENAI_API_KEY=sk-install-test');
        expect(envVendor).not.toContain('BRAIN_RERANK');

        // Switching from local (nomic/512) to vendor or remote strips stale local BRAIN_EMBED_MODEL & BRAIN_EMBED_DIM
        const tmpSwitch = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-rerank-switch-'));
        try {
          const localRes = initializeBrainHome({
            homeDir: tmpSwitch,
            mode: 'qdrant-docker',
            embedTier: 'local',
          });
          const envLocal = fs.readFileSync(localRes.envPath, 'utf8');
          expect(envLocal).toContain('BRAIN_EMBED_MODEL=nomic');
          expect(envLocal).toContain('BRAIN_EMBED_DIM=512');

          initializeBrainHome({
            homeDir: tmpSwitch,
            mode: 'qdrant-docker',
            embedTier: 'vendor',
            vendor: 'openai',
            vendorApiKey: 'sk-switch-test',
          });
          const envAfterSwitch = fs.readFileSync(localRes.envPath, 'utf8');
          expect(envAfterSwitch).toContain('BRAIN_EMBED=vendor');
          expect(envAfterSwitch).not.toContain('BRAIN_EMBED_MODEL=');
          expect(envAfterSwitch).not.toContain('BRAIN_EMBED_DIM=');

          // Switching between vendors (openai -> google) also clears stale vendor BRAIN_EMBED_MODEL / BRAIN_EMBED_DIM
          fs.appendFileSync(
            localRes.envPath,
            'BRAIN_EMBED_MODEL=text-embedding-3-small\nBRAIN_EMBED_DIM=1536\n',
            'utf8'
          );
          initializeBrainHome({
            homeDir: tmpSwitch,
            mode: 'qdrant-docker',
            embedTier: 'vendor',
            vendor: 'google',
            vendorApiKey: 'AIza-switch-test',
          });
          const envAfterVendorSwitch = fs.readFileSync(localRes.envPath, 'utf8');
          expect(envAfterVendorSwitch).toContain('BRAIN_EMBED=vendor');
          expect(envAfterVendorSwitch).toContain('BRAIN_VENDOR=google');
          expect(envAfterVendorSwitch).not.toContain('BRAIN_EMBED_MODEL=');
          expect(envAfterVendorSwitch).not.toContain('BRAIN_EMBED_DIM=');
        } finally {
          fs.rmSync(tmpSwitch, { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(tmpHome1, { recursive: true, force: true });
        fs.rmSync(tmpHome2, { recursive: true, force: true });
      }
    });
  });

  it('caps oversized queries to 512 chars before invoking the reranker', async () => {
    process.env.BRAIN_EMBED = 'local-gpu';
    let seenQuery = '';
    setCustomReranker(async (q, passages) => {
      seenQuery = q;
      return passages.map((_, index) => ({ index, score: 0.9 }));
    });
    const longQuery = 'architecture decision '.repeat(60); // >1300 chars
    const scores = await rerankPassages(longQuery, ['short passage']);
    expect(scores).toHaveLength(1);
    expect(seenQuery.length).toBeLessThanOrEqual(512);
    expect(seenQuery.length).toBeGreaterThan(0);
  });
});
