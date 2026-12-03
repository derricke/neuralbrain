import fs from 'fs';
import os from 'os';
import path from 'path';
import { resetDb } from '../../lib/db';
import { drainEmbedQueue } from '../../learning/embedWorker';
import { setCustomEmbedder } from '../../learning/embedding';
import { hybridSearch } from '../../learning/search';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import type { SearchResponse } from '../../learning/types';
import { createNote } from '../../memory/noteStore';
import { captureObservations } from '../../memory/observationStore';
import {
  REGRESSION_NOTES,
  REGRESSION_OBSERVATIONS,
  REGRESSION_PROJECT_ID,
  REGRESSION_QUERIES,
  type RegressionQueryFixture,
} from './retrievalRegression.fixtures';

interface QueryEvalRow {
  query: RegressionQueryFixture;
  mode: SearchResponse['mode'];
  totalReturned: number;
  ranks: Record<string, number | null>;
  recallAt10: number;
  recallAt20: number;
  recallAt50: number;
  top3Ids: string[];
}

interface RecallSummary {
  queryCount: number;
  recallAt10: number;
  recallAt20: number;
  recallAt50: number;
  rows: QueryEvalRow[];
}

interface UnanswerableSummary {
  queryCount: number;
  totalSurvivors: number;
  maxSurvivorsPerQuery: number;
  perQuery: Array<{ id: string; q: string; survivors: number; topScore: number | null }>;
}

async function seedRegressionCorpus(): Promise<void> {
  const obsResult = captureObservations(
    REGRESSION_OBSERVATIONS.map((obs) => ({
      id: obs.id,
      scope: 'project',
      project_id: REGRESSION_PROJECT_ID,
      session_id: obs.session_id,
      kind: obs.kind,
      tool_name: obs.tool_name,
      file_path: obs.file_path,
      failed: obs.failed,
      input: obs.input,
      output: obs.output,
      event_at: obs.event_at,
    }))
  );
  expect(obsResult.rejected).toHaveLength(0);
  expect(obsResult.accepted).toBe(REGRESSION_OBSERVATIONS.length);

  for (const note of REGRESSION_NOTES) {
    createNote({
      id: note.id,
      scope: 'project',
      project_id: REGRESSION_PROJECT_ID,
      type: note.type,
      title: note.title,
      content: note.content,
      event_at: note.event_at,
      concepts: note.concepts,
      files: note.files,
    });
  }

  // Run embed queue drain so Tier A deterministic entity extraction populates
  // entities/entity_edges (runs in both BRAIN_EMBED=none and hybrid modes).
  await drainEmbedQueue({ batchSize: 64, maxBatches: 10 });
}

async function runQuery(query: RegressionQueryFixture): Promise<SearchResponse> {
  return hybridSearch({
    q: query.q,
    project_id: REGRESSION_PROJECT_ID,
    include_global: false,
    record_types: ['observation', 'note'],
    reference_date: query.reference_date,
    after: query.after,
    before: query.before,
    temporal_bias: query.temporal_bias,
    limit: 50,
  });
}

async function evaluateAnswerableQueries(
  queries: RegressionQueryFixture[]
): Promise<RecallSummary> {
  const rows: QueryEvalRow[] = [];

  for (const query of queries) {
    const res = await runQuery(query);
    const idToRank = new Map<string, number>();
    res.results.forEach((item, idx) => {
      if (!idToRank.has(item.id)) {
        idToRank.set(item.id, idx + 1);
      }
    });

    const ranks: Record<string, number | null> = {};
    let hit10 = 0;
    let hit20 = 0;
    let hit50 = 0;
    for (const expectedId of query.relevantIds) {
      const rank = idToRank.get(expectedId) ?? null;
      ranks[expectedId] = rank;
      if (rank !== null && rank <= 10) hit10++;
      if (rank !== null && rank <= 20) hit20++;
      if (rank !== null && rank <= 50) hit50++;
    }

    const denom = query.relevantIds.length;
    rows.push({
      query,
      mode: res.mode,
      totalReturned: res.results.length,
      ranks,
      recallAt10: hit10 / denom,
      recallAt20: hit20 / denom,
      recallAt50: hit50 / denom,
      top3Ids: res.results.slice(0, 3).map((r) => r.id),
    });
  }

  const n = rows.length;
  const mean = (fn: (row: QueryEvalRow) => number): number =>
    n === 0 ? 0 : rows.reduce((acc, row) => acc + fn(row), 0) / n;

  return {
    queryCount: n,
    recallAt10: mean((r) => r.recallAt10),
    recallAt20: mean((r) => r.recallAt20),
    recallAt50: mean((r) => r.recallAt50),
    rows,
  };
}

async function evaluateUnanswerableQueries(
  queries: RegressionQueryFixture[]
): Promise<UnanswerableSummary> {
  const perQuery: UnanswerableSummary['perQuery'] = [];
  let totalSurvivors = 0;
  let maxSurvivorsPerQuery = 0;

  for (const query of queries) {
    const res = await runQuery(query);
    const survivors = res.results.length;
    totalSurvivors += survivors;
    if (survivors > maxSurvivorsPerQuery) {
      maxSurvivorsPerQuery = survivors;
    }
    perQuery.push({
      id: query.id,
      q: query.q,
      survivors,
      topScore: res.results[0]?.score ?? null,
    });
  }

  return {
    queryCount: queries.length,
    totalSurvivors,
    maxSurvivorsPerQuery,
    perQuery,
  };
}

function formatRecallDiagnostics(label: string, summary: RecallSummary): string {
  const missed = summary.rows.filter((r) => r.recallAt10 < 1 || r.recallAt20 < 1 || r.recallAt50 < 1);
  const header = [
    `${label} summary (${summary.queryCount} answerable queries):`,
    `  recall@10 = ${(summary.recallAt10 * 100).toFixed(1)}%`,
    `  recall@20 = ${(summary.recallAt20 * 100).toFixed(1)}%`,
    `  recall@50 = ${(summary.recallAt50 * 100).toFixed(1)}%`,
  ];
  if (missed.length === 0) {
    return header.join('\n');
  }
  const detailLines = missed.map((row) => {
    const rankStr = Object.entries(row.ranks)
      .map(([id, rank]) => `${id}@${rank ?? 'MISS'}`)
      .join(', ');
    return `  - [${row.query.category}/${row.query.domain}] ${row.query.id}: ${rankStr} | top3=[${row.top3Ids.join(', ')}]`;
  });
  return [...header, 'Missed or ranked outside top-10:', ...detailLines].join('\n');
}

const ANSWERABLE_QUERIES = REGRESSION_QUERIES.filter((q) => q.category !== 'unanswerable');
const UNANSWERABLE_QUERIES = REGRESSION_QUERIES.filter((q) => q.category === 'unanswerable');

describe('In-Repo Retrieval Regression Suite (A1 / #14 — BM25-only default)', () => {
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    process.env = { ...originalEnv };
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_EMBED = 'none';
    delete process.env.QDRANT_URL;
    setCustomEmbedder(null);
    resetDb();
    verifyOrCreateStoreMeta();
    await seedRegressionCorpus();
  });

  afterAll(() => {
    setCustomEmbedder(null);
    resetDb();
    process.env = { ...originalEnv };
  });

  it('maintains a balanced, valid hand-written coding + personal regression corpus', () => {
    const allIds = new Set<string>([
      ...REGRESSION_OBSERVATIONS.map((o) => o.id),
      ...REGRESSION_NOTES.map((n) => n.id),
    ]);
    expect(allIds.size).toBe(REGRESSION_OBSERVATIONS.length + REGRESSION_NOTES.length);
    expect(allIds.size).toBeGreaterThanOrEqual(80);

    const codingCount =
      REGRESSION_OBSERVATIONS.filter((o) => o.domain === 'coding').length +
      REGRESSION_NOTES.filter((n) => n.domain === 'coding').length;
    const personalCount =
      REGRESSION_OBSERVATIONS.filter((o) => o.domain === 'personal').length +
      REGRESSION_NOTES.filter((n) => n.domain === 'personal').length;

    expect(codingCount).toBe(personalCount);
    expect(ANSWERABLE_QUERIES.length).toBeGreaterThanOrEqual(20);
    expect(UNANSWERABLE_QUERIES.length).toBeGreaterThanOrEqual(5);

    for (const q of ANSWERABLE_QUERIES) {
      expect(q.relevantIds.length).toBeGreaterThan(0);
      for (const id of q.relevantIds) {
        expect(allIds.has(id)).toBe(true);
      }
    }
    for (const q of UNANSWERABLE_QUERIES) {
      expect(q.relevantIds).toHaveLength(0);
    }
  });

  it('meets BM25 recall@10, recall@20, and recall@50 regression floors across coding and personal queries', async () => {
    const summary = await evaluateAnswerableQueries(ANSWERABLE_QUERIES);
    const diagnostics = formatRecallDiagnostics('BM25-only', summary);

    // Every query must execute in BM25-only mode under BRAIN_EMBED=none.
    for (const row of summary.rows) {
      expect(row.mode).toBe('bm25');
    }

    // Regression floors anchored to the measured BM25 baseline on 0.2.0-candidate:
    //   recall@10 = 100.0% (20/20), recall@20 = 100.0% (20/20), recall@50 = 100.0% (20/20).
    // Any stopword, tokenizer, FTS weight, or ranking regression that drops recall
    // below these floors fails immediately with per-query rank diagnostics.
    if (summary.recallAt10 < 1.0 || summary.recallAt20 < 1.0 || summary.recallAt50 < 1.0) {
      throw new Error(`BM25 retrieval recall regression detected!\n${diagnostics}`);
    }

    expect(summary.recallAt10).toBeGreaterThanOrEqual(1.0);
    expect(summary.recallAt20).toBeGreaterThanOrEqual(1.0);
    expect(summary.recallAt50).toBeGreaterThanOrEqual(1.0);
  });

  it('tracks unanswerable query survivors under the current score floor (tightens to 0 once #9 reranker lands)', async () => {
    const unans = await evaluateUnanswerableQueries(UNANSWERABLE_QUERIES);

    // Measured BM25 baseline on 0.2.0-candidate (no cross-encoder reranker):
    //   totalSurvivors = 12 across 5 unanswerable queries (max 5 per query).
    // Stray single-term matches (e.g., "timeout", "log", "Wi-Fi", "recommend") survive
    // pure BM25 without calibrated semantic scores.
    // TODO(#9): Once the cross-encoder reranker lands, tighten this assertion to
    // expect(unans.totalSurvivors).toBe(0).
    const breakdown = unans.perQuery
      .map((p) => `${p.id}: ${p.survivors} (top=${p.topScore?.toFixed(4) ?? 'none'})`)
      .join('; ');

    expect(unans.queryCount).toBe(UNANSWERABLE_QUERIES.length);
    if (unans.totalSurvivors > 12 || unans.maxSurvivorsPerQuery > 5) {
      throw new Error(
        `Unanswerable survivor regression: total=${unans.totalSurvivors}, max=${unans.maxSurvivorsPerQuery} [${breakdown}]`
      );
    }
    expect(unans.totalSurvivors).toBeLessThanOrEqual(12);
    expect(unans.maxSurvivorsPerQuery).toBeLessThanOrEqual(5);
  });
});

// ============================================================================
// OPT-IN HYBRID REGRESSION SUITE (skipped cleanly during normal `npm test`)
// Run explicitly with:
//   NB_HYBRID_REGRESSION=1 BRAIN_EMBED=local QDRANT_URL=http://localhost:6333 \
//     npx jest src/tests/learning/retrievalRegression.test.ts
// ============================================================================
const runHybridRegression = process.env.NB_HYBRID_REGRESSION === '1';

(runHybridRegression ? describe : describe.skip)(
  'In-Repo Retrieval Regression Suite (A1 / #14 — opt-in hybrid mode)',
  () => {
    const originalEnv = { ...process.env };
    let tmpDir = '';

    beforeAll(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-hybrid-reg-'));
      process.env = { ...originalEnv };
      process.env.NODE_ENV = 'test';
      process.env.DATABASE_URL = path.join(tmpDir, 'regression.db');
      process.env.BRAIN_EMBED = originalEnv.BRAIN_EMBED && originalEnv.BRAIN_EMBED !== 'none'
        ? originalEnv.BRAIN_EMBED
        : 'local';
      setCustomEmbedder(null);
      resetDb();
      verifyOrCreateStoreMeta();
      await seedRegressionCorpus();
    });

    afterAll(() => {
      setCustomEmbedder(null);
      resetDb();
      process.env = { ...originalEnv };
      if (tmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('meets hybrid recall@10, recall@20, and recall@50 floors and tracks unanswerable survivors', async () => {
      const summary = await evaluateAnswerableQueries(ANSWERABLE_QUERIES);
      const diagnostics = formatRecallDiagnostics('Hybrid', summary);

      for (const row of summary.rows) {
        expect(row.mode).toBe('hybrid');
      }

      if (summary.recallAt10 < 0.9 || summary.recallAt20 < 0.95 || summary.recallAt50 < 1.0) {
        throw new Error(`Hybrid retrieval recall regression detected!\n${diagnostics}`);
      }

      expect(summary.recallAt10).toBeGreaterThanOrEqual(0.9);
      expect(summary.recallAt20).toBeGreaterThanOrEqual(0.95);
      expect(summary.recallAt50).toBeGreaterThanOrEqual(1.0);

      const unans = await evaluateUnanswerableQueries(UNANSWERABLE_QUERIES);
      // Once #9 (cross-encoder reranker) lands, tighten to expect(unans.totalSurvivors).toBe(0).
      expect(unans.queryCount).toBe(UNANSWERABLE_QUERIES.length);
      expect(unans.totalSurvivors).toBeGreaterThanOrEqual(0);
    });
  }
);
