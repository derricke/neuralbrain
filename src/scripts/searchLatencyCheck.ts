#!/usr/bin/env ts-node
/**
 * Lightweight zero-LLM per-stage search latency benchmark.
 *
 * Runs a representative batch of search queries and reports p50/p95/max latency
 * for `total` and every `timings_ms` stage in `SearchStageTimingsMs`.
 *
 * Modes:
 *   - Default (isolated `:memory:` SQLite DB, `BRAIN_EMBED=none`):
 *     Obeys CLAUDE.md Rule 2 — never opens `~/.neuralbrain/data/brain.db`.
 *   - Remote HTTP (`--url http://127.0.0.1:3737`):
 *     Queries a running brain service via `POST /search` without opening any DB file.
 *
 * Usage:
 *   npx ts-node src/scripts/searchLatencyCheck.ts [--runs 5] [--notes 150] [--json]
 *   npx ts-node src/scripts/searchLatencyCheck.ts --url http://127.0.0.1:3737 [--project my-proj] [--api-key <key>] [--runs 5] [--json]
 */

import { resetDb } from '../lib/db';
import { hybridSearch } from '../learning/search';
import type { SearchRequest, SearchResponse, SearchStageTimingsMs } from '../learning/types';
import { linkEntities, upsertEntity } from '../memory/graphStore';
import { createNote } from '../memory/noteStore';
import { captureObservations } from '../memory/observationStore';

const TIMING_STAGES: ReadonlyArray<keyof SearchStageTimingsMs> = [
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

interface CliOptions {
  url?: string;
  apiKey?: string;
  project?: string;
  runs: number;
  notes: number;
  json: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    runs: 3,
    notes: 150,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1]) {
      opts.url = argv[++i].replace(/\/+$/, '');
    } else if (arg === '--api-key' && argv[i + 1]) {
      opts.apiKey = argv[++i];
    } else if (arg === '--project' && argv[i + 1]) {
      opts.project = argv[++i];
    } else if (arg === '--runs' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) opts.runs = Math.trunc(n);
    } else if (arg === '--notes' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 10) opts.notes = Math.trunc(n);
    } else if (arg === '--json') {
      opts.json = true;
    }
  }
  return opts;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function seedIsolatedCorpus(projectId: string, noteCount: number): void {
  const topics = [
    ['SQLite WAL checkpoint policy', 'WAL checkpoints run automatically after 1000 pages in src/lib/db.ts.'],
    ['Qdrant dense payload projection', 'Omit full text payload over HTTP JSON during vector search hydration.'],
    ['Hybrid RRF ranking weights', 'Combines Qdrant dense, FTS5 BM25, entity graph, and temporal recall.'],
    ['Express auth middleware order', 'Tracing runs before rate limiting and API key validation in src/app.ts.'],
    ['Consolidation verification gate', 'Rejects ungrounded claims and speculative fields with HTTP 422.'],
  ];

  const baseTs = Date.parse('2025-05-01T12:00:00.000Z');
  const entity = upsertEntity({
    scope: 'project',
    projectId,
    entityType: 'component',
    name: 'HybridSearchEngine',
    description: 'Core 3-signal RRF retrieval pipeline in src/learning/search.ts',
  });

  const obsBatch: Array<Record<string, unknown>> = [];
  for (let i = 0; i < noteCount; i++) {
    const [titleBase, bodyBase] = topics[i % topics.length];
    const eventDate = new Date(baseTs + (i % 30) * 86_400_000).toISOString();
    const note = createNote({
      scope: 'project',
      projectId,
      type: i % 3 === 0 ? 'architecture' : i % 3 === 1 ? 'bug' : 'fact',
      title: `${titleBase} #${i}`,
      content: `${bodyBase} Measured iteration ${i} with latency target under 20ms.`,
      eventAt: eventDate,
    });

    if (i < 12) {
      linkEntities({
        sourceType: 'entity',
        sourceId: entity.id,
        targetType: 'note',
        targetId: note.id,
        relation: 'documents',
      });
    }

    if (i < Math.min(60, noteCount)) {
      obsBatch.push({
        scope: 'project',
        project_id: projectId,
        kind: i % 3 === 0 ? 'prompt' : i % 3 === 1 ? 'tool_call' : 'response',
        tool_name: i % 3 === 1 ? 'read_file' : undefined,
        file_path: i % 3 === 1 ? 'src/learning/search.ts' : undefined,
        input: `Check ${titleBase} for iteration ${i} yesterday`,
        output: `Observed ${bodyBase} on ${eventDate.slice(0, 10)} with no regressions.`,
        event_at: eventDate,
      });
    }
  }
  if (obsBatch.length > 0) {
    captureObservations(obsBatch);
  }
}

function buildRepresentativeQueries(projectId?: string): SearchRequest[] {
  const scopeFields = projectId ? { project_id: projectId } : {};
  return [
    {
      q: 'SQLite WAL checkpoint policy',
      record_types: ['note', 'observation'],
      limit: 10,
      ...scopeFields,
    },
    {
      q: 'src/learning/search.ts Qdrant payload projection',
      record_types: ['note', 'observation'],
      limit: 10,
      ...scopeFields,
    },
    {
      q: 'what did you recommend for hybrid RRF ranking weights?',
      record_types: ['note', 'observation'],
      limit: 10,
      ...scopeFields,
    },
    {
      q: 'changes in May 2025 for consolidation gate',
      record_types: ['note', 'observation'],
      reference_date: '2025-06-01T00:00:00.000Z',
      limit: 10,
      ...scopeFields,
    },
    {
      q: 'what happened last week in HybridSearchEngine?',
      record_types: ['note', 'observation'],
      reference_date: '2025-05-25T00:00:00.000Z',
      limit: 10,
      ...scopeFields,
    },
    {
      q: 'Express auth middleware tracing rate limit',
      record_types: ['note'],
      limit: 10,
      ...scopeFields,
    },
    {
      q: 'HybridSearchEngine retrieval pipeline',
      record_types: ['note', 'entity'],
      limit: 10,
      ...scopeFields,
    },
    {
      q: 'zxqvbnm_nonexistent_latency_probe_token',
      record_types: ['note', 'observation'],
      limit: 10,
      ...scopeFields,
    },
  ];
}

async function runHttpSearch(
  url: string,
  req: SearchRequest,
  apiKey?: string
): Promise<SearchResponse> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(`${url}/search`, {
    method: 'POST',
    headers,
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    throw new Error(`POST ${url}/search failed with HTTP ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as SearchResponse;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const isHttp = Boolean(opts.url);
  const projectId = opts.project ?? (isHttp ? undefined : 'latency-bench');
  const apiKey = opts.apiKey ?? process.env.BRAIN_API_KEY;

  if (!isHttp) {
    // Strictly isolated in-memory DB (CLAUDE.md Rule 2)
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_EMBED = 'none';
    resetDb();
    seedIsolatedCorpus(projectId!, opts.notes);
  }

  const queries = buildRepresentativeQueries(projectId);
  const execute = (req: SearchRequest): Promise<SearchResponse> =>
    isHttp ? runHttpSearch(opts.url!, req, apiKey) : hybridSearch(req);

  // Warmup pass (excluded from measurements)
  for (const q of queries) {
    await execute(q);
  }

  const samplesByStage = new Map<keyof SearchStageTimingsMs, number[]>();
  for (const stage of TIMING_STAGES) {
    samplesByStage.set(stage, []);
  }

  let measuredCount = 0;
  let lastMode: string = 'unknown';
  for (let run = 0; run < opts.runs; run++) {
    for (const q of queries) {
      const res = await execute(q);
      lastMode = res.mode;
      if (!res.timings_ms) {
        throw new Error('SearchResponse did not include timings_ms');
      }
      measuredCount++;
      for (const stage of TIMING_STAGES) {
        samplesByStage.get(stage)!.push(res.timings_ms[stage]);
      }
    }
  }

  const summary = TIMING_STAGES.map((stage) => {
    const vals = [...samplesByStage.get(stage)!].sort((a, b) => a - b);
    return {
      stage,
      p50_ms: percentile(vals, 50),
      p95_ms: percentile(vals, 95),
      max_ms: vals.length > 0 ? Math.round(vals[vals.length - 1] * 100) / 100 : 0,
    };
  });

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          target: isHttp ? opts.url : ':memory:',
          mode: lastMode,
          queries_per_run: queries.length,
          runs: opts.runs,
          total_samples: measuredCount,
          stages: summary,
        },
        null,
        2
      )
    );
  } else {
    console.log(
      `Search latency check (${isHttp ? opts.url : ':memory:'}, mode=${lastMode}, samples=${measuredCount})`
    );
    console.log('stage            p50 (ms)   p95 (ms)   max (ms)');
    console.log('------------------------------------------------');
    for (const row of summary) {
      console.log(
        `${row.stage.padEnd(16)} ${row.p50_ms.toFixed(2).padStart(8)}   ${row.p95_ms.toFixed(2).padStart(8)}   ${row.max_ms.toFixed(2).padStart(8)}`
      );
    }
  }

  if (!isHttp) {
    resetDb();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
