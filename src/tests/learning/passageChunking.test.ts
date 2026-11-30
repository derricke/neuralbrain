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

    // 5. 50KB adversarial ReDoS / O(n) stress (<20ms min-of-3 after warmup)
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
      expect(minMs).toBeLessThan(20);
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

    expect(searchCalls[0].limit).toBe(150);
    expect(res10.mode).toBe('hybrid');
    expect(res10.results.map((r) => r.id)).toEqual(['obs-tail-anchor', 'obs-decoy']);

    // obs-tail-anchor kept score 0.96 (ranked #1 over obs-decoy's 0.72), not overwritten by 0.31
    expect(res10.results[0].score).toBeGreaterThan(res10.results[1].score);
    expect(res10.results[0].snippet).toContain(tailFact);
    expect(res10.results[0].record.output).toBeUndefined();

    // Verify limit scaling when limit=50 -> Math.max(50 * 4, 150) = 200
    await hybridSearch({
      q: 'xylophone cascade conjecture',
      project_id: 'nb-qdrant-anchor',
      record_types: ['observation'],
      limit: 50,
    });
    expect(searchCalls[1].limit).toBe(200);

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
});
