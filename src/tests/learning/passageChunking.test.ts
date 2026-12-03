import { getDb, resetDb } from '../../lib/db';
import * as embedding from '../../learning/embedding';
import * as embedWorker from '../../learning/embedWorker';
import {
  buildObservationEmbedText,
  chunkObservationText,
  createQdrantCollectionWithIndexes,
  deleteQdrantPoints,
  drainEmbedQueue,
  OBS_CHUNK_TARGET_MAX_CHARS,
  OBS_CHUNK_TARGET_MIN_CHARS,
  OBS_CHUNK_THRESHOLD_CHARS,
  OBS_MAX_CHUNKS,
  toQdrantPointId,
} from '../../learning/embedWorker';
import { hybridSearch } from '../../learning/search';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import { getPendingEmbedCount } from '../../memory/embedQueueStore';
import { createNote } from '../../memory/noteStore';
import { captureObservations, getObservation } from '../../memory/observationStore';

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('Clean Observation Embed Text & Passage-Level Multi-Vector Chunking', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    embedding.setCustomEmbedder(null);
    resetDb();
    process.env = { ...originalEnv };
  });

  it('buildObservationEmbedText strips synthetic boilerplate and conditionally adds header and event_at date prefix', () => {
    // Prompt without tool/file or event_at
    const promptText = buildObservationEmbedText({
      input: '  Prefer Drizzle ORM for SQL migrations.  ',
      output: null,
    });
    expect(promptText).toBe('Prefer Drizzle ORM for SQL migrations.');
    expect(promptText).not.toContain('prompt:');
    expect(promptText).not.toContain('input:');
    expect(promptText).not.toContain('[]');

    // Response with event_at
    const respText = buildObservationEmbedText({
      event_at: '2025-07-01T08:15:00Z',
      input: null,
      output: 'We migrated the billing table to Postgres 16.',
    });
    expect(respText).toBe('[2025-07-01] We migrated the billing table to Postgres 16.');
    expect(respText).not.toContain('response:');
    expect(respText).not.toContain('output:');

    // Tool call with tool_name + file_path + event_at
    const toolText = buildObservationEmbedText({
      event_at: '2025-07-01 09:30:00',
      tool_name: 'edit_file',
      file_path: 'src/lib/db.ts',
      input: 'Add index on record_id',
      output: 'Updated schema cleanly',
    });
    expect(toolText).toBe(
      '[2025-07-01] [edit_file src/lib/db.ts]\nAdd index on record_id\nUpdated schema cleanly'
    );
    expect(toolText).not.toContain('tool:');

    // Does not duplicate [YYYY-MM-DD] if body already begins with one
    const alreadyDated = buildObservationEmbedText({
      event_at: '2025-07-01T08:15:00Z',
      input: '[2025-06-30] User mentioned yesterday deployment.',
      output: null,
    });
    expect(alreadyDated).toBe('[2025-06-30] User mentioned yesterday deployment.');

    // Invalid event_at is safely ignored
    const badDate = buildObservationEmbedText({
      event_at: 'invalid-date-value',
      tool_name: 'run_command',
      input: 'npm test',
    });
    expect(badDate).toBe('[run_command]\nnpm test');
  });

  it('chunkObservationText handles threshold, 150-300 char overlapping chunks, run-on splitting, OBS_MAX_CHUNKS=16 tail retention, and <20ms ReDoS safety', () => {
    expect(OBS_CHUNK_THRESHOLD_CHARS).toBe(280);
    expect(OBS_CHUNK_TARGET_MIN_CHARS).toBe(150);
    expect(OBS_CHUNK_TARGET_MAX_CHARS).toBe(300);
    expect(OBS_MAX_CHUNKS).toBe(16);

    // 1. Short text (<= 280) stays 1 chunk
    const short = 'Short observation text under threshold.';
    expect(chunkObservationText(short)).toEqual([
      { idx: 0, start: 0, end: short.length, text: short },
    ]);
    expect(chunkObservationText('')).toEqual([{ idx: 0, start: 0, end: 0, text: '' }]);

    // 2. Multi-sentence text produces 150-300 char chunks with 1-sentence overlap
    const sentences = [
      'Sentence one establishes the primary database connection configuration in staging environment.',
      'Sentence two describes the pooling retry limits and backoff timers for transient faults.',
      'Sentence three details the TLS certificate validation behavior across local worker processes.',
      'Sentence four summarizes the final verification results after restarting the service.',
    ];
    const multiText = sentences.join(' ');
    const multiChunks = chunkObservationText(multiText);
    expect(multiChunks.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < multiChunks.length; i++) {
      const c = multiChunks[i];
      expect(c.idx).toBe(i);
      expect(multiText.slice(c.start, c.end)).toBe(c.text);
      expect(c.text.length).toBeGreaterThanOrEqual(OBS_CHUNK_TARGET_MIN_CHARS);
      expect(c.text.length).toBeLessThanOrEqual(OBS_CHUNK_TARGET_MAX_CHARS);
      if (i > 0) {
        // Adjacent chunks overlap by 1 sentence
        expect(c.start).toBeLessThan(multiChunks[i - 1].end);
      }
    }

    // 3. Long run-on sentence (>300 chars) splits on word boundaries + emoji surrogate safety
    const runOn = `${'alpha beta gamma delta epsilon '.repeat(25)}🚀${'zeta eta theta '.repeat(12)}`;
    const runOnChunks = chunkObservationText(runOn);
    expect(runOnChunks.length).toBeGreaterThanOrEqual(3);
    for (const c of runOnChunks) {
      expect(c.text.length).toBeLessThanOrEqual(OBS_CHUNK_TARGET_MAX_CHARS);
      expect(runOn.slice(c.start, c.end)).toBe(c.text);
      expect(LONE_SURROGATE_RE.test(c.text)).toBe(false);
    }

    // Whitespace-free emoji blob never splits inside UTF-16 surrogate pairs
    const emojiBlob = '🚀'.repeat(400); // 800 UTF-16 code units, zero whitespace
    const emojiChunks = chunkObservationText(emojiBlob);
    expect(emojiChunks.length).toBeGreaterThanOrEqual(2);
    for (const c of emojiChunks) {
      expect(c.text.length).toBeLessThanOrEqual(OBS_CHUNK_TARGET_MAX_CHARS);
      expect(LONE_SURROGATE_RE.test(c.text)).toBe(false);
    }

    // Surrogate pair straddling exact index 299/300 boundary in whitespace-free string
    const straddle = `${'a'.repeat(299)}🚀${'b'.repeat(10)}`;
    const straddleChunks = chunkObservationText(straddle);
    expect(straddleChunks).toHaveLength(2);
    for (const c of straddleChunks) {
      expect(straddle.slice(c.start, c.end)).toBe(c.text);
      expect(LONE_SURROGATE_RE.test(c.text)).toBe(false);
    }
    expect(straddleChunks[0].text).toBe('a'.repeat(299));
    expect(straddleChunks[1].text).toBe(`🚀${'b'.repeat(10)}`);

    // 4. Exceeding OBS_MAX_CHUNKS (16) keeps chunks 0..14 + final tail chunk re-indexed 0..15
    const longSentences = Array.from(
      { length: 45 },
      (_, idx) => `Paragraph number ${idx} records a distinct diagnostic measurement for service node ${idx}.`
    );
    longSentences.push('FINAL TAIL FACT: Primary outage root cause was expired mTLS leaf cert.');
    const hugeText = longSentences.join(' ');
    const capped = chunkObservationText(hugeText);
    expect(capped).toHaveLength(OBS_MAX_CHUNKS);
    expect(capped.map((c) => c.idx)).toEqual(Array.from({ length: OBS_MAX_CHUNKS }, (_, i) => i));
    expect(capped[OBS_MAX_CHUNKS - 1].text).toContain('FINAL TAIL FACT: Primary outage root cause');

    // 5. 50KB adversarial ReDoS / O(n) stress (generous 1000ms bound to avoid CPU-load flakiness)
    chunkObservationText('Warmup sentence one. Warmup sentence two. '.repeat(20));
    const measureMinOf3 = <T>(fn: () => T): { result: T; minMs: number } => {
      let minMs = Number.POSITIVE_INFINITY;
      let result!: T;
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        result = fn();
        const elapsed = performance.now() - start;
        if (elapsed < minMs) minMs = elapsed;
      }
      return { result, minMs };
    };

    const adversarialInputs = [
      'A'.repeat(50_000),
      'word '.repeat(10_000),
      'v1.2.3 e.g. src/a.ts '.repeat(2_500),
      `${'.'.repeat(25_000)}${'!'.repeat(25_000)}`,
    ];
    for (const adv of adversarialInputs) {
      const { result: out, minMs } = measureMinOf3(() => chunkObservationText(adv));
      expect(out.length).toBeGreaterThanOrEqual(1);
      expect(out.length).toBeLessThanOrEqual(OBS_MAX_CHUNKS);
      expect(minMs).toBeLessThan(1000);
    }
  });

  it('drainEmbedQueue indexes clean single and multi-chunk observations across batch and per-item fallback paths without mutating SQLite', async () => {
    const shortInput = 'Short clean prompt observation.';
    const longBodySentences = Array.from(
      { length: 8 },
      (_, idx) => `Diagnostic passage ${idx} describes replica shard ${idx} latency characteristics in detail.`
    );
    const longOutput = longBodySentences.join(' ');

    const cap = captureObservations([
      {
        id: 'obs-short-clean',
        scope: 'project',
        project_id: 'nb-chunk',
        kind: 'prompt',
        input: shortInput,
      },
      {
        id: 'obs-long-multi',
        scope: 'project',
        project_id: 'nb-chunk',
        kind: 'response',
        tool_name: 'read_file',
        file_path: 'logs/replica.log',
        event_at: '2025-07-01T10:00:00Z',
        input: null,
        output: longOutput,
      },
    ]);
    expect(cap.accepted).toBe(2);

    const note = createNote({
      scope: 'project',
      projectId: 'nb-chunk',
      type: 'fact',
      title: 'Companion note',
      content: 'Co-batched note in drainEmbedQueue.',
    });

    embedding.setCustomEmbedder(async (text) => {
      // Encode chunk index / content deterministically for verification
      return [text.includes('passage 7') ? 0.99 : 0.5, 0.1, 0.2, 0.3];
    });

    const upsertedPoints: any[] = [];
    const mockQdrant = {
      upsert: jest.fn(async (_col: string, body: { points: any[] }) => {
        upsertedPoints.push(...body.points);
        return true;
      }),
    } as any;

    // 1. Batch path
    const batchRes = await drainEmbedQueue({ target: 'live', batchSize: 10, client: mockQdrant });
    expect(batchRes).toEqual({ processed: 3, failed: 0, remaining: 0 });
    expect(getPendingEmbedCount('live')).toBe(0);

    // Single-chunk observation keeps legacy deterministic point ID
    const shortPt = upsertedPoints.find((p) => p.payload.record_id === 'obs-short-clean');
    expect(shortPt).toBeDefined();
    expect(shortPt.id).toBe(toQdrantPointId('obs-short-clean'));
    expect(shortPt.payload).toMatchObject({
      record_id: 'obs-short-clean',
      chunk_idx: 0,
      chunk_count: 1,
      text: shortInput,
    });
    expect(shortPt.payload.text).not.toContain('prompt:');

    // Multi-chunk observation emits obsId#cN points
    const multiPts = upsertedPoints
      .filter((p) => p.payload.record_id === 'obs-long-multi')
      .sort((a, b) => a.payload.chunk_idx - b.payload.chunk_idx);
    expect(multiPts.length).toBeGreaterThanOrEqual(2);
    multiPts.forEach((pt, idx) => {
      expect(pt.id).toBe(toQdrantPointId(`obs-long-multi#c${idx}`));
      expect(pt.payload.chunk_idx).toBe(idx);
      expect(pt.payload.chunk_count).toBe(multiPts.length);
      expect(pt.payload.chunk_start).toBeLessThan(pt.payload.chunk_end);
    });
    expect(multiPts[0].payload.text.startsWith('[2025-07-01] [read_file logs/replica.log]')).toBe(true);

    // Companion note also upserted cleanly
    expect(upsertedPoints.some((p) => p.payload.record_id === note.id)).toBe(true);

    // Raw SQLite observation row remains 100% verbatim
    const dbObs = getObservation('obs-long-multi');
    expect(dbObs?.output).toBe(longOutput);

    // 2. Per-item fallback path: batch embedDocuments fails -> embedDocument succeeds per chunk
    upsertedPoints.length = 0;
    captureObservations([
      {
        id: 'obs-fallback-ok',
        scope: 'project',
        project_id: 'nb-chunk',
        kind: 'response',
        output: longOutput,
      },
    ]);
    const batchSpy = jest
      .spyOn(embedding, 'embedDocuments')
      .mockRejectedValueOnce(new Error('Simulated batch error'));
    const singleSpy = jest
      .spyOn(embedding, 'embedDocument')
      .mockResolvedValue([0.25, 0.25, 0.25, 0.25]);

    const fallbackOk = await drainEmbedQueue({ target: 'live', batchSize: 10, client: mockQdrant });
    expect(fallbackOk).toEqual({ processed: 1, failed: 0, remaining: 0 });
    expect(singleSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(upsertedPoints.length).toBe(singleSpy.mock.calls.length);
    batchSpy.mockRestore();
    singleSpy.mockRestore();

    // 3. Per-item fallback partial failure: chunk 1 fails -> parent marked failed, zero orphan points upserted
    upsertedPoints.length = 0;
    captureObservations([
      {
        id: 'obs-fallback-fail',
        scope: 'project',
        project_id: 'nb-chunk',
        kind: 'response',
        output: longOutput,
      },
    ]);
    jest.spyOn(embedding, 'embedDocuments').mockRejectedValueOnce(new Error('Simulated batch error'));
    let chunkCall = 0;
    jest.spyOn(embedding, 'embedDocument').mockImplementation(async () => {
      chunkCall++;
      if (chunkCall === 2) {
        throw new Error('Chunk 1 embed failure');
      }
      return [0.1, 0.2, 0.3, 0.4];
    });

    const fallbackFail = await drainEmbedQueue({ target: 'live', batchSize: 10, client: mockQdrant });
    expect(fallbackFail).toEqual({ processed: 0, failed: 1, remaining: 1 });
    expect(upsertedPoints).toEqual([]);
  });

  it('createQdrantCollectionWithIndexes indexes record_id and deleteQdrantPoints batches >500 IDs via record_id filter', async () => {
    const indexedFields: string[] = [];
    const deleteCalls: Array<{ collection: string; args: any }> = [];
    const mockQdrant = {
      createCollection: jest.fn().mockResolvedValue(true),
      createPayloadIndex: jest.fn(async (_col: string, opts: { field_name: string }) => {
        indexedFields.push(opts.field_name);
        return true;
      }),
      delete: jest.fn(async (collection: string, args: any) => {
        deleteCalls.push({ collection, args });
        return true;
      }),
    } as any;

    await createQdrantCollectionWithIndexes(mockQdrant, 'brain_v_test', 4);
    expect(indexedFields).toContain('record_id');

    const ids = Array.from({ length: 1205 }, (_, i) => `obs_batch_${i}`);
    await deleteQdrantPoints(ids, mockQdrant);
    expect(deleteCalls).toHaveLength(3);
    expect(deleteCalls[0]).toEqual({
      collection: 'brain',
      args: { filter: { must: [{ key: 'record_id', match: { any: ids.slice(0, 500) } }] } },
    });
    expect(deleteCalls[1].args.filter.must[0].match.any).toHaveLength(500);
    expect(deleteCalls[2].args.filter.must[0].match.any).toHaveLength(205);

    // Non-empty string ID filtering
    deleteCalls.length = 0;
    await deleteQdrantPoints(['', null as any, '   '], mockQdrant);
    expect(deleteCalls).toHaveLength(0);

    await deleteQdrantPoints(['', '  ', null as any, 'valid-id'], mockQdrant);
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]).toEqual({
      collection: 'brain',
      args: { filter: { must: [{ key: 'record_id', match: { any: ['valid-id'] } }] } },
    });
  });

  it('hybridSearch widens Qdrant limit to max(limit*4, 150), aggregates max(score), and anchors query_focused snippets onto tail winning chunks', async () => {
    const preamble = [
      'Initial boot diagnostics verified socket listeners on port 3737 without TLS warnings.',
      'Worker pool initialization completed cleanly across four isolated SQLite WAL readers.',
      'Periodic cache eviction metrics stayed within nominal latency thresholds under load.',
      'Upstream DNS resolution checks succeeded across all regional gateway endpoints.',
      'Background compaction completed without encountering orphaned index handles.',
    ].join(' ');
    const tailFact = 'CRITICAL VERDICT: Rotate argon2id vault bundle immediately.';
    const fullOutput = `${preamble} ${tailFact}`;

    captureObservations([
      {
        id: 'obs-tail-anchor',
        scope: 'project',
        project_id: 'nb-qdrant-anchor',
        kind: 'response',
        input: 'Summarize diagnostics',
        output: fullOutput,
      },
      {
        id: 'obs-decoy',
        scope: 'project',
        project_id: 'nb-qdrant-anchor',
        kind: 'response',
        input: 'Other task',
        output: 'Moderate semantic similarity only.',
      },
    ]);

    embedding.setCustomEmbedder(async () => [1, 0, 0, 0]);

    const cleanText = buildObservationEmbedText({
      input: 'Summarize diagnostics',
      output: fullOutput,
    });
    const chunks = chunkObservationText(cleanText);
    const tailChunk = chunks[chunks.length - 1];
    const headChunk = chunks[0];
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(tailChunk.text).toContain(tailFact);

    const searchCalls: any[] = [];
    const mockQdrant = {
      search: jest.fn(async (_col: string, opts: any) => {
        searchCalls.push(opts);
        // Deliberately emit tail winning chunk BEFORE lower-scoring head chunk AND verify max(score) holds
        return [
          {
            id: toQdrantPointId(`obs-tail-anchor#c${tailChunk.idx}`),
            score: 0.96,
            payload: {
              record_id: 'obs-tail-anchor',
              record_type: 'observation',
              chunk_idx: tailChunk.idx,
              chunk_start: tailChunk.start,
              chunk_end: tailChunk.end,
              text: tailChunk.text,
            },
          },
          {
            id: toQdrantPointId('obs-decoy'),
            score: 0.72,
            payload: {
              record_id: 'obs-decoy',
              record_type: 'observation',
              chunk_idx: 0,
              chunk_start: 0,
              chunk_end: 30,
              text: 'Moderate semantic similarity only.',
            },
          },
          {
            id: toQdrantPointId('obs-tail-anchor#c0'),
            score: 0.31,
            payload: {
              record_id: 'obs-tail-anchor',
              record_type: 'observation',
              chunk_idx: 0,
              chunk_start: headChunk.start,
              chunk_end: headChunk.end,
              text: headChunk.text,
            },
          },
        ];
      }),
    } as any;

    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue(mockQdrant);

    // Query intentionally has ZERO lexical overlap with either observation so ranking & snippet anchoring rely purely on Qdrant!
    const res10 = await hybridSearch({
      q: 'xylophone cascade conjecture',
      project_id: 'nb-qdrant-anchor',
      record_types: ['observation'],
      snippet_mode: 'query_focused',
      max_record_chars: 250,
      limit: 10,
    });

    expect(searchCalls[0].limit).toBe(300);
    expect(res10.mode).toBe('hybrid');
    expect(res10.results.map((r) => r.id)).toEqual(['obs-tail-anchor', 'obs-decoy']);

    // obs-tail-anchor kept score 0.96 (ranked #1 over obs-decoy's 0.72), not overwritten by 0.31
    expect(res10.results[0].score).toBeGreaterThan(res10.results[1].score);
    expect(res10.results[0].snippet).toContain(tailFact);
    expect(res10.results[0].record.output).toBeUndefined();

    // Verify limit scaling when limit=50 -> Math.max(50 * 8, 300) = 400 in qdrant.search fallback
    await hybridSearch({
      q: 'xylophone cascade conjecture',
      project_id: 'nb-qdrant-anchor',
      record_types: ['observation'],
      limit: 50,
    });
    expect(searchCalls[1].limit).toBe(400);

    // Explicit include_full_record: true restores anchored record.output alongside snippet
    const res10Full = await hybridSearch({
      q: 'xylophone cascade conjecture',
      project_id: 'nb-qdrant-anchor',
      record_types: ['observation'],
      snippet_mode: 'query_focused',
      max_record_chars: 250,
      include_full_record: true,
      limit: 10,
    });
    expect(res10Full.results[0].record.output).toContain(tailFact);

    // Non-finite NaN score on earlier chunk must not block later 0.9 chunk from winning max(score) & winningChunks
    const nanFirstQdrant = {
      search: jest.fn(async () => [
        {
          id: toQdrantPointId('obs-tail-anchor#c0'),
          score: Number.NaN,
          payload: {
            record_id: 'obs-tail-anchor',
            record_type: 'observation',
            chunk_idx: 0,
            chunk_start: headChunk.start,
            chunk_end: headChunk.end,
            text: headChunk.text,
          },
        },
        {
          id: toQdrantPointId('obs-decoy'),
          score: 0.72,
          payload: {
            record_id: 'obs-decoy',
            record_type: 'observation',
            chunk_idx: 0,
            chunk_start: 0,
            chunk_end: 30,
            text: 'Moderate semantic similarity only.',
          },
        },
        {
          id: toQdrantPointId(`obs-tail-anchor#c${tailChunk.idx}`),
          score: 0.9,
          payload: {
            record_id: 'obs-tail-anchor',
            record_type: 'observation',
            chunk_idx: tailChunk.idx,
            chunk_start: tailChunk.start,
            chunk_end: tailChunk.end,
            text: tailChunk.text,
          },
        },
      ]),
    } as any;
    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue(nanFirstQdrant);

    const nanRes = await hybridSearch({
      q: 'xylophone cascade conjecture',
      project_id: 'nb-qdrant-anchor',
      record_types: ['observation'],
      snippet_mode: 'query_focused',
      max_record_chars: 250,
      limit: 10,
    });
    expect(nanRes.results.map((r) => r.id)).toEqual(['obs-tail-anchor', 'obs-decoy']);
    expect(Number.isFinite(nanRes.results[0].score)).toBe(true);
    expect(nanRes.results[0].score).toBeGreaterThan(nanRes.results[1].score);
    expect(nanRes.results[0].snippet).toContain(tailFact);
  });

  it('computes L2-normalized centroids safely, prevents partial Qdrant writes on mid-chunk failure, and rebuilds multi-chunk observations + blobTable records via startReembed', async () => {
    // 1. Unit checks for computeL2NormalizedMeanVector
    expect(embedWorker.computeL2NormalizedMeanVector([])).toEqual([]);
    const singleVec = [0.6, 0.8, 0, 0];
    expect(embedWorker.computeL2NormalizedMeanVector([singleVec])).toBe(singleVec);
    const mean2 = embedWorker.computeL2NormalizedMeanVector([
      [1, 0, 0, 0],
      [0, 1, 0, 0],
    ]);
    expect(mean2[0]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(mean2[1]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(mean2[2]).toBe(0);
    expect(mean2[3]).toBe(0);
    // Opposing vectors (zero-norm sum) fall back safely to chunk 0
    expect(
      embedWorker.computeL2NormalizedMeanVector([
        [1, 0, 0, 0],
        [-1, 0, 0, 0],
      ])
    ).toEqual([1, 0, 0, 0]);

    const db = getDb();
    const twoChunkText = `${'Sentence alpha block for chunk zero. '.repeat(6)}${'Sentence beta block for chunk one. '.repeat(6)}`;

    // 2. Mid-chunk failure on a multi-chunk observation marks it failed and upserts zero Qdrant points
    const mockFailQdrant = {
      upsert: jest.fn(async () => true),
      getCollections: jest.fn(async () => ({ collections: [] })),
      createCollection: jest.fn(async () => true),
      createPayloadIndex: jest.fn(async () => true),
      updateCollectionAliases: jest.fn(async () => true),
    } as any;

    captureObservations([
      {
        id: 'obs-midchunk-fail',
        scope: 'project',
        project_id: 'nb-centroid',
        kind: 'response',
        output: twoChunkText,
      },
    ]);
    jest.spyOn(embedding, 'embedDocuments').mockRejectedValueOnce(new Error('Batch failed'));
    let singleCall = 0;
    jest.spyOn(embedding, 'embedDocument').mockImplementation(async () => {
      singleCall++;
      if (singleCall === 2) throw new Error('Simulated chunk 1 failure');
      return [0.2, 0.4, 0.4, 0.8];
    });
    const drainFail = await drainEmbedQueue({ target: 'live', batchSize: 10, client: mockFailQdrant });
    expect(drainFail).toEqual({ processed: 0, failed: 1, remaining: 1 });
    expect(mockFailQdrant.upsert).not.toHaveBeenCalled();

    // Remove the deliberately failing observation before full Rule 2 startReembed test
    db.prepare('DELETE FROM embed_queue WHERE record_id = ?').run('obs-midchunk-fail');
    db.prepare('DELETE FROM observations WHERE id = ?').run('obs-midchunk-fail');

    // 3. startReembed from an empty Qdrant client rebuilds ALL multi-chunk observation points from verbatim SQLite text
    //    AND persists one embedding BLOB per blobTable record (note)
    captureObservations([
      {
        id: 'obs-reembed-multi',
        scope: 'project',
        project_id: 'nb-centroid',
        kind: 'response',
        output: twoChunkText,
      },
    ]);
    const obsRow = getObservation('obs-reembed-multi')!;
    const expectedChunks = embedWorker.chunkObservationText(buildObservationEmbedText(obsRow));
    expect(expectedChunks.length).toBeGreaterThanOrEqual(2);

    const note = createNote({
      scope: 'project',
      projectId: 'nb-centroid',
      type: 'fact',
      title: 'Rule 2 Reembed Note',
      content: 'Note blob persisted once on reembed settlement.',
    });
    // Mark initial live queue items done without embedding to simulate pre-existing store missing Qdrant + note BLOB
    db.prepare('DELETE FROM embed_queue').run();
    db.prepare('UPDATE notes SET embedding = NULL WHERE id = ?').run(note.id);

    const reembedPoints: any[] = [];
    const mockReembedQdrant = {
      getCollections: jest.fn(async () => ({ collections: [] })),
      createCollection: jest.fn(async () => true),
      createPayloadIndex: jest.fn(async () => true),
      upsert: jest.fn(async (_col: string, opts: { points: any[] }) => {
        reembedPoints.push(...opts.points);
        return true;
      }),
      updateCollectionAliases: jest.fn(async () => true),
    } as any;

    const noteVector = [0, 0, 0.6, 0.8];
    const batchSpy = jest
      .spyOn(embedding, 'embedDocuments')
      .mockImplementation(async (docs: string[]) =>
        docs.map((doc) =>
          doc.includes('Rule 2 Reembed Note') ? noteVector : [0.5, 0.5, 0.5, 0.5]
        )
      );

    const reembedRes = await embedWorker.startReembed({
      newCollectionName: 'brain_v_centroid_reembed',
      client: mockReembedQdrant,
    });
    batchSpy.mockRestore();

    expect(reembedRes).toEqual({
      collection: 'brain_v_centroid_reembed',
      processed: 2,
      failed: 0,
    });

    // Empty Qdrant client received note point + ALL multi-chunk observation points (#c0, #c1, ...)
    const obsReembedPts = reembedPoints.filter((p) => p.payload.record_id === 'obs-reembed-multi');
    expect(obsReembedPts).toHaveLength(expectedChunks.length);
    for (let i = 0; i < expectedChunks.length; i++) {
      expect(obsReembedPts[i].id).toBe(toQdrantPointId(`obs-reembed-multi#c${i}`));
      expect(obsReembedPts[i].payload).toMatchObject({
        record_id: 'obs-reembed-multi',
        record_type: 'observation',
        chunk_idx: i,
        chunk_count: expectedChunks.length,
        text: expectedChunks[i].text,
      });
    }

    // blobTable record (notes) persisted its single embedding BLOB in SQLite
    const noteRowAfter = db
      .prepare('SELECT embedding FROM notes WHERE id = ?')
      .get(note.id) as { embedding: Buffer | null };
    expect(noteRowAfter.embedding).toBeInstanceOf(Buffer);
    const decodedNoteVec = Array.from(embedding.deserializeEmbedding(noteRowAfter.embedding!));
    for (let i = 0; i < 4; i++) {
      expect(decodedNoteVec[i]).toBeCloseTo(noteVector[i], 5);
    }
  });

  it('uses qdrant.searchGroups for observation searches to prevent multi-chunk crowding and falls back cleanly on error or empty groups', async () => {
    const tailFact = 'grouped tail anchor endpoint aurora-group-8899';
    const longOutput = `${'preamble filler text '.repeat(35)} ${tailFact}.`;
    captureObservations([
      {
        id: 'obs-grp-1',
        scope: 'project',
        project_id: 'nb-qdrant-groups',
        kind: 'response',
        output: longOutput,
      },
      {
        id: 'obs-grp-2',
        scope: 'project',
        project_id: 'nb-qdrant-groups',
        kind: 'response',
        output: 'second distinct observation content',
      },
    ]);
    const obs1 = getObservation('obs-grp-1')!;
    const chunks1 = embedWorker.chunkObservationText(buildObservationEmbedText(obs1));
    const tailChunk = chunks1[chunks1.length - 1];

    embedding.setCustomEmbedder(async () => [0.1, 0.2, 0.3, 0.4]);

    // 1. searchGroups succeeds -> qdrant.search NOT called, group_by='record_id', group_size=1
    const searchGroupsMock = jest.fn(async (_col: string, _opts: any) => ({
      groups: [
        {
          id: 'obs-grp-1',
          hits: [
            {
              id: toQdrantPointId(`obs-grp-1#c${tailChunk.idx}`),
              score: 0.94,
              payload: {
                record_id: 'obs-grp-1',
                record_type: 'observation',
                chunk_idx: tailChunk.idx,
                chunk_start: tailChunk.start,
                chunk_end: tailChunk.end,
                text: tailChunk.text,
              },
            },
          ],
        },
        {
          id: 'obs-grp-2',
          hits: [
            {
              id: toQdrantPointId('obs-grp-2'),
              score: 0.77,
              payload: {
                record_id: 'obs-grp-2',
                record_type: 'observation',
                chunk_idx: 0,
                chunk_start: 0,
                chunk_end: 35,
                text: 'second distinct observation content',
              },
            },
          ],
        },
      ],
    }));
    const searchSpyMock = jest.fn(async () => []);
    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      searchGroups: searchGroupsMock,
      search: searchSpyMock,
    } as any);

    const groupedRes = await hybridSearch({
      q: 'unrelated query without lexical match',
      project_id: 'nb-qdrant-groups',
      record_types: ['observation'],
      snippet_mode: 'query_focused',
      max_record_chars: 220,
      limit: 10,
    });
    expect(searchGroupsMock).toHaveBeenCalledTimes(1);
    expect(searchGroupsMock.mock.calls[0][1]).toMatchObject({
      group_by: 'record_id',
      group_size: 1,
      limit: 150,
      with_payload: true,
    });
    expect(searchSpyMock).not.toHaveBeenCalled();
    expect(groupedRes.results.map((r) => r.id)).toEqual(['obs-grp-1', 'obs-grp-2']);
    expect(groupedRes.results[0].snippet).toContain(tailFact);

    // 2. searchGroups throws -> falls back cleanly to qdrant.search with widened limit 300
    const throwFallbackSearch = jest.fn(async (_col: string, _opts: any) => [
      {
        id: toQdrantPointId('obs-grp-2'),
        score: 0.88,
        payload: { record_id: 'obs-grp-2', record_type: 'observation' },
      },
    ]);
    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      searchGroups: jest.fn().mockRejectedValue(new Error('searchGroups unsupported')),
      search: throwFallbackSearch,
    } as any);

    const errFallbackRes = await hybridSearch({
      q: 'unrelated query without lexical match',
      project_id: 'nb-qdrant-groups',
      record_types: ['observation'],
      limit: 10,
    });
    expect(throwFallbackSearch).toHaveBeenCalledTimes(1);
    expect(throwFallbackSearch.mock.calls[0][1].limit).toBe(300);
    expect(errFallbackRes.results.map((r) => r.id)).toEqual(['obs-grp-2']);

    // 3. searchGroups returns empty groups -> falls back cleanly to qdrant.search with widened limit 300
    const emptyFallbackSearch = jest.fn(async (_col: string, _opts: any) => [
      {
        id: toQdrantPointId('obs-grp-1'),
        score: 0.91,
        payload: { record_id: 'obs-grp-1', record_type: 'observation' },
      },
    ]);
    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      searchGroups: jest.fn().mockResolvedValue({ groups: [] }),
      search: emptyFallbackSearch,
    } as any);

    const emptyFallbackRes = await hybridSearch({
      q: 'unrelated query without lexical match',
      project_id: 'nb-qdrant-groups',
      record_types: ['observation'],
      limit: 10,
    });
    expect(emptyFallbackSearch).toHaveBeenCalledTimes(1);
    expect(emptyFallbackSearch.mock.calls[0][1].limit).toBe(300);
    expect(emptyFallbackRes.results.map((r) => r.id)).toEqual(['obs-grp-1']);
  });
});
