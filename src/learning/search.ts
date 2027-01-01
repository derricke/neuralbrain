import { getDb } from '../lib/db';
import {
  computeInformationDensity,
  condenseObservation,
  condenseText,
  extractQueryFocusedSnippet,
  parseQuerySignals,
  type ParsedQuerySignals,
} from '../lib/condenser';
import { logger } from '../lib/logger';
import { decomposeQuery } from '../lib/queryDecompose';
import { formatUtcDatePrefix, normalizeUtcIso, parseTimestampMs } from '../lib/recurrence';
import { detectQuerySignalIntent } from '../lib/signalTags';
import {
  DEFAULT_MAX_FTS_QUERY_CHARS,
  FTS_DOUBLE_QUOTED_RE,
  FTS_SINGLE_QUOTED_RE,
  FTS_STOPWORDS,
  PURE_CJK_RE,
  STRICT_QUERY_META_VERBS,
  TEMPORAL_RECALL_META_VERBS,
  extractNormalizedTokens,
  forEachFilteredWordToken,
  safeUtf16Slice,
  scanBoundedFtsTokens,
  type ScannedFtsToken,
} from '../lib/textTokens';
import {
  MONTH_NAME_PATTERN,
  parseTemporalQueryWindow,
  resolveRelativeDates,
  type ParsedTemporalWindow,
  type ResolvedDateAnnotation,
} from '../lib/temporal';
import {
  buildHierarchicalScopeSql,
  classifyMatchTier,
  getProjectAncestors,
  getProjectChildRange,
  normalizeProjectId,
  type MatchTier,
} from '../lib/scope';
import { extractDeterministicEntities } from './deterministicExtractor';
import { deserializeEmbeddingFloat32, embedQuery, resolveEmbedderRecipe } from './embedding';
import {
  VENDOR_RERANK_MAX_CANDIDATES,
  getRerankerAvailability,
  rerankPassages,
  resolveRerankerConfig,
} from './rerank';
import { verifyOrCreateStoreMeta } from './storeMeta';
import { buildObservationEmbedText, getQdrantClient } from './embedWorker';
import type {
  MemoryRecordType,
  ObservationSearchKind,
  SearchRequest,
  SearchResponse,
  SearchResultItem,
  SearchScoreBreakdown,
  SearchStageTimingsMs,
  SearchSummarySource,
  SnippetMode,
  TimelineCluster,
} from './types';

export type QueryKindIntent = 'assistant' | 'tool' | 'general';

// =============================================================================
// Search Tuning Constants & Multipliers
// =============================================================================
// Every hand-tuned limit, weight, and ranking multiplier in search.ts lives in
// this block so changes are auditable and measurable against the recall gate.

// -- Request limits, token budget & snippet/source caps -----------------------
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_SOURCES_LIMIT = 20;
const MAX_SOURCES_LIMIT = 100;
const DEFAULT_RAW_SAFETY_CAP_CHARS = 32_000; // Safety cap for snippet_mode='raw'
const MAX_SOURCE_PREVIEW_CHARS = 160;
const CHARS_PER_TOKEN_ESTIMATE = 4; // Heuristic ~4 chars/token for max_tokens packing
export const MAX_TOKEN_BUDGET = 1_000_000;

// -- Reciprocal Rank Fusion (RRF) & BM25-only fusion weights ------------------
const RRF_K = 60; // Standard Cormack et al. RRF smoothing constant
const RRF_TEMPORAL_WEIGHT = 0.75; // Auxiliary temporal-window rank weight in hybrid RRF
const BM25_ONLY_ENTITY_WEIGHT = 0.25; // Entity-graph rank boost when dense vectors are unavailable
const BM25_ONLY_TEMPORAL_WEIGHT = 0.35; // Temporal-window rank boost when dense vectors are unavailable
const TEMPORAL_WEAK_LEXICAL_BM25_SCALE = 0.2; // Dampen BM25 when a temporal query only matched calendar/meta words

// -- Candidate gathering & query bounds ---------------------------------------
const MAX_FTS_TOKENS = 48; // Well below SQLite SQLITE_MAX_EXPR_DEPTH
const FTS_CANDIDATE_LIMIT_MULT = 10;
const FTS_MIN_CANDIDATE_LIMIT = 200;
const FTS_STRICT_QUERY_LIMIT = 100; // Tier-1 AND/NEAR strict FTS5 candidate cap
const FTS_STRICT_BM25_MULT = 1.6; // Strict AND/NEAR BM25 promotion over relaxed OR
const FTS_RELAXED_BM25_OVERLAP_MULT = 1.35; // Floor boost when a doc matches both strict & relaxed FTS5
const EMBEDDED_SCAN_LIMIT = 500; // Bounded SQLite cosine fallback scan when Qdrant returns no hits
// Plain qdrant.search limit: tests.md bisect showed 1fb3f66 searchGroups added ~10 ms at S4 with zero recall gain
const QDRANT_DEFAULT_LIMIT_MULT = 4;
const QDRANT_DEFAULT_MIN_LIMIT = 150;
// Projected Qdrant payload fields read by hydrateQdrantDenseHits (omits full `text` over HTTP JSON)
export const QDRANT_SEARCH_PAYLOAD_FIELDS = [
  'record_id',
  'record_type',
  'grain',
  'chunk_start',
  'chunk_end',
] as const;
const TEMPORAL_WINDOW_ROW_LIMIT = 150;
const TEMPORAL_RESOLVED_OVERLAP_LIMIT = 100;

// -- Multi-clause / multi-entity query decomposition fan-out (A7) -------------
const SUBQUERY_FTS_LIMIT_MULT = 2; // Lean per-subquery FTS5 limit multiplier
const SUBQUERY_FTS_MIN_LIMIT = 30;
const SUBQUERY_FTS_MAX_LIMIT = 60;
const SUBQUERY_DENSE_LIMIT_MULT = 2; // Lean per-subquery Qdrant limit multiplier
const SUBQUERY_DENSE_MIN_LIMIT = 30;
const SUBQUERY_DENSE_MAX_LIMIT = 60;
const SUBQUERY_SCORE_WEIGHT = 0.85; // Slight discount so exact full-query matches stay ahead of single-clause hits

// -- FTS5 column BM25 weights (negative SQLite bm25() flipped positive) -------
const FTS_BM25_WEIGHTS = {
  observationAssistant: '0.0, 1.2, 1.2, 1.0, 1.4, 1.6',
  observationTool: '0.0, 2.0, 2.2, 1.4, 1.0, 1.5',
  observationGeneral: '0.0, 1.5, 1.6, 1.6, 0.75, 1.8',
  note: '0.0, 2.2, 1.0, 1.6',
  trajectory: '0.0, 1.6, 1.0, 1.4',
  summary: '0.0, 1.0',
  entity: '0.0, 2.5, 1.4, 1.0, 1.8',
  action: '0.0, 2.0, 1.0, 1.2',
} as const;

// -- FTS token specificity scoring (selects top terms when truncating queries) -
const FTS_SPEC_DIGIT_OR_UNDERSCORE = 5.0; // Identifiers, error codes, snake_case
const FTS_SPEC_INTERNAL_UPPER = 4.0; // camelCase / PascalCase / acronyms
const FTS_SPEC_MID_SENTENCE_CAP = 3.5; // Proper nouns mid-sentence
const FTS_SPEC_INITIAL_CAP = 1.5; // Sentence-initial capitalized word
const FTS_SPEC_LEN_PER_CHAR = 0.35;
const FTS_SPEC_LEN_CAP = 16;
const FTS_SPEC_SHORT_3_BONUS = 0.3;
const FTS_SPEC_TINY_PENALTY = 1.0;

// -- Signal 3: Entity-Graph discovery & stop-entity suppression ---------------
const MAX_ENTITY_SEEDS = 15;
export const MAX_ENTITY_EDGES_PER_SEED = 50; // Cap newest-first in-scope edges loaded per seed to bound candidate hydration
const ENTITY_SEED_FTS_LIMIT = 30;
const ENTITY_EXTRA_MATCH_WEIGHT = 0.65; // Diminishing weight for 2nd+ matched entity on a doc
const ENTITY_BM25_TIEBREAK_WEIGHT = 0.25; // Break same-seed entity ties using normalized record BM25
const ENTITY_RECENCY_TIEBREAK_WEIGHT = 0.10; // Secondary recency tie-breaker for same-seed entity links
const ENTITY_RECENCY_HALF_LIFE_DAYS = 30; // Half-life for entity-link recency tie-breaking
export const STOP_ENTITY_MAX_RATIO = 0.30; // Suppress hub entities linked to >30% of corpus
export const STOP_ENTITY_MIN_CORPUS = 20;
const REPLACEMENT_SEED_LIMIT = 20; // Top observation candidates checked for outgoing replaced_by edges
export const REPLACEMENT_MAX_PROMOTED = 10; // Cap distinct promoted replacement observations per search
const REPLACEMENT_EDGE_FETCH_LIMIT = 100; // Bounded SQL fetch before sorting by seed rank and capping targets
const RRF_REPLACEMENT_WEIGHT = 0.70; // Auxiliary RRF weight for observations linked via replaced_by
const BM25_ONLY_REPLACEMENT_WEIGHT = 0.35; // Replacement boost in BM25-only mode

// -- Hierarchical scope tier multipliers (exact > ancestor > global > child) --
const TIER_MULT_EXACT = 1.15;
const TIER_MULT_ANCESTOR_DECAY = 0.1; // 1.0 + 0.1 / max(1, ancestorDistance)
const TIER_MULT_GLOBAL = 1.02;
const TIER_MULT_CHILD = 0.98;

// -- Observation kind weights & diversity cap (measured on LoCoMo & LongMemEval)
const INTENT_DEFAULT_KIND_WEIGHTS: Record<
  QueryKindIntent,
  Record<ObservationSearchKind, number>
> = {
  assistant: { response: 1.20, prompt: 1.0, tool_call: 0.95 },
  tool: { tool_call: 1.18, prompt: 1.08, response: 0.95 },
  // Kept mild: 1.15/0.90 cost about 2 points of recall@10 on two-person dialogue (LoCoMo) while
  // gaining about 1 on user/assistant chat (LongMemEval).
  general: { prompt: 1.05, tool_call: 1.05, response: 0.95 },
};
const KIND_WEIGHT_MIN = 0.1;
const KIND_WEIGHT_MAX = 5.0;
// A3 LoCoMo finding: { response: 0.6 } accounts for ~1.0 pt LoCoMo R@50 gap where Speaker B is mapped to `response`; kept for assistant-verbosity protection.
const DEFAULT_RESPONSE_MAX_KIND_SHARE = 0.6; // Cap response share to 60% when limit >= 5 and intent != assistant
const DEFAULT_KIND_SHARE_MIN_LIMIT = 5;

// -- Cross-encoder reranker stage (A4, coupled to BRAIN_EMBED) ----------------
// 2026-12-14 LoCoMo 1,540-query sweep (Qwen/Qwen3-Embedding-0.6B + BAAI/bge-reranker-v2-m3, 0 timeouts;
// GPU reranker only — CPU and vendor tiers inherit these constants untested):
// - weight: 0.72 -> 0.80 -> 0.85 -> 0.90 lifted S4 R@10 68.2 -> 69.5 -> 70.2 -> 70.9% (+2.8 pts),
//   R@20 73.9 -> 75.6% (+1.7), R@50 79.6 -> 80.6% (+0.9), and S1 R@10 65.4 -> 66.8% (+1.4)
//   (no added compute; latency within run noise; 0.10 RRF floor retained for lexical/entity tie-breaks).
// - min (25/30/40/50): at w=0.90, min=40 cuts S1 p50 147 -> 118 ms (-29 ms, -20%) but costs -1.7 pts
//   S1 R@10 (65.1 vs 66.8%); 1D sweep (at w=0.72) min <= 30 loses -1.5..-1.9 pts.
// - max (60/75/100): at w=0.90, max=75 cuts S4 p50 800 -> 600 ms (-25%) but costs -1.1 pts R@50
//   (79.4 vs 80.6%); 1D sweep (at w=0.72) max=60 costs -2.0 pts R@50.
// - chars (250/320/380, 1D sweep at w=0.72): 320 saves 0% latency; 250 saves 5% latency at -0.8 pts R@10.
const RERANK_MIN_CANDIDATES = 50; // Minimum top-N RRF pool sent to cross-encoder
const RERANK_MAX_CANDIDATES = 100; // Hard cap on candidates scored by cross-encoder
const RERANK_LIMIT_MULT = 2; // Score max(limit * 2, 50) capped at 100
const RERANK_PASSAGE_MAX_CHARS = 380; // Crisp 150-400 char passage budget per candidate
const RERANK_SCORE_WEIGHT = 0.90; // Calibrated cross-encoder score weight in blended score
const RERANK_RRF_WEIGHT = 0.10; // Normalized RRF weight (preserves lexical/entity tie-breaks)
const RERANK_TAIL_CEILING_FACTOR = 0.99; // Keep un-reranked tail candidates strictly below reranked pool

// -- Dialogue-pair & session-sibling expansion (A5) ---------------------------
// Tuned on 2026-12-14 LoCoMo 1,540-query hybrid sweep with session_id (Qwen3-Embedding-0.6B +
// bge-reranker-v2-m3, RERANK_SCORE_WEIGHT=0.90; BM25_ONLY_SESSION_NEIGHBOR_WEIGHT untouched/unmeasured):
// - `observations` has no SQLite embedding column (vectors live in Qdrant), so `passesDense` is
//   unreachable for newly fetched siblings (while active for already-gathered siblings via denseScoresMap).
// - Adjacent ±2 prior + boosting already-gathered siblings with w=0.30 lifts S1 R@10
//   66.72 -> 68.08% (+1.36, zero category regressions), S4 R@10 71.09 -> 71.51% (+0.42; Cat 2 -0.80,
//   Cat 3 -0.48), R@20 75.71 -> 76.56% (+0.85), R@50 80.67 -> 81.77% (+1.10) at +6 ms S1 / +12 ms S4.
// - w=0.65 had higher S4 R@50 (+1.82) / S1 R@10 (+1.87) but dipped S4 R@10 Cat 2 by -2.14.
const SESSION_NEIGHBOR_SEED_LIMIT = 10; // Top-K observation seeds expanded per query
const SESSION_NEIGHBOR_SEED_AUX_WEIGHT = 0.5; // Auxiliary entity/temporal signal weight when selecting sibling seeds
const SESSION_NEIGHBOR_TURN_RADIUS = 3; // Fetch sibling observations within ±3 turns of each seed
const SESSION_NEIGHBOR_ADJACENT_RADIUS = 2; // Admit ±2 turns without lexical/dense overlap (observations have no SQLite embedding column)
const SESSION_NEIGHBOR_ADJACENT_PRIOR = 0.20; // Base relevance prior for adjacent turns, scaled by seed rank
const SESSION_NEIGHBOR_SEED_RANK_DECAY = 0.15; // Seed-rank decay: 1 / (1 + decay * bestSeedRank)
const SESSION_NEIGHBOR_MAX_PROMOTED = 20; // Cap promoted siblings per search
const SESSION_NEIGHBOR_MIN_OVERLAP = 0.15; // Minimum query content-token overlap ratio to promote
const SESSION_NEIGHBOR_MIN_DENSE_SIM = 0.45; // Minimum dense similarity fallback when available (denseScoresMap / SQLite embedding)
const SESSION_NEIGHBOR_DIST_DECAY = 0.35; // Distance decay: 1 / (1 + decay * turnDist) so ±1 clearly outranks ±2
const RRF_SESSION_NEIGHBOR_WEIGHT = 0.30; // Auxiliary session-sibling rank weight in hybrid RRF (2026-12-14 LoCoMo sweep)
const BM25_ONLY_SESSION_NEIGHBOR_WEIGHT = 0.35; // Session-sibling boost in BM25-only mode (unmeasured in 2026-12-14 hybrid sweep)
const PARTNER_PREVIEW_MAX_CHARS = 160; // Condensed 1-line partner preview char cap

// -- Chronological timeline clustering (A8 / #13) -----------------------------
const TIMELINE_MIN_DISTINCT_DATES = 2; // Minimum distinct UTC calendar dates required to form a cluster
const TIMELINE_MAX_ENTITY_DF_RATIO = 0.75; // Suppress catch-all non-file_path entities appearing in >75% of results
const TIMELINE_RESULT_DF_MIN_OBS = 6; // Apply result-set DF suppression only when >=6 observation results are present

// -- Observation information-density damping (penalizes verbose boilerplate) --
const DENSITY_MIN_BODY_CHARS = 800; // Short observations are never damped
const DENSITY_HIGH_COVERAGE_BYPASS = 0.5; // Bypass damping when >=50% of query terms match
const DENSITY_LOW_UNIQUE_THRESHOLD = 0.45;
const DENSITY_HIGH_BOILERPLATE_THRESHOLD = 0.55;
const DENSITY_LOW_INFO_THRESHOLD = 0.38;
const DENSITY_BLOAT_WEIGHT_UNIQUE = 0.45;
const DENSITY_BLOAT_WEIGHT_BOILERPLATE = 0.35;
const DENSITY_BLOAT_WEIGHT_INFO = 0.20;
const DENSITY_BLOAT_MIN_SIGNAL = 0.05;
const DENSITY_LEN_SCALE_BASE = 0.5;
const DENSITY_LEN_SCALE_SPAN_CHARS = 3200;
const DENSITY_SEVERITY_SCALE = 1.25;
const DENSITY_MULT_MIN = 0.82;
const DENSITY_MULT_MAX = 0.95;
const DENSITY_MULT_RANGE = 0.13; // DENSITY_MULT_MAX - DENSITY_MULT_MIN

// -- Linguistic signal tag multipliers (preference & state_update cues) -------
const SIGNAL_PREFERENCE_MULT = 1.22;
const SIGNAL_STATE_UPDATE_MULT = 1.18;
const SIGNAL_STATE_UPDATE_RECENCY_BONUS = 0.06; // Mild recency tie-breaker for newer state updates
const SIGNAL_STATE_UPDATE_RECENCY_HALF_LIFE_DAYS = 60;

// -- Temporal multipliers & auxiliary temporal recall scoring -----------------
const TEMPORAL_SPAN_HALF_WIDTH_FRAC = 0.25; // In-span distance cap relative to query window half-width
const TEMPORAL_SPAN_WIDTH_FRAC = 0.1; // In-span distance cap relative to annotation span width
const TEMPORAL_EXPIRED_NOTE_MULT = 0.75; // Soft demotion for notes past valid_until
const TEMPORAL_WINDOW_EDGE_MULT = 1.22; // Multiplier at temporal window edge (center = edge + center bonus = 1.40)
const TEMPORAL_WINDOW_CENTER_BONUS = 0.18;
const TEMPORAL_WINDOW_GRACE_BONUS = 0.22; // Smooth cosine taper from 1.22x to 1.0x across 1x..2x half-width
const TEMPORAL_BIAS_RECENT_BONUS = 0.08;
const TEMPORAL_BIAS_RECENT_HALF_LIFE_DAYS = 30;
const TEMPORAL_BIAS_UPCOMING_ACTION_MULT = 1.12;
const TEMPORAL_BIAS_UPCOMING_EVENT_MULT = 1.08;
const TEMPORAL_RECALL_PROXIMITY_BASE = 0.35; // Cosine proximity floor inside temporal window
const TEMPORAL_RECALL_PROXIMITY_COS = 0.65; // Cosine proximity amplitude (base + cos = 1.0 at center)
const TEMPORAL_RECALL_RESIDUAL_WEIGHT = 1.5; // Topical overlap weight for temporal window recall

// -- Observation snippet & field budget allocation ----------------------------
const FIELD_BUDGET_MIN_CHARS = 32;
const FIELD_BUDGET_SPLIT_MIN_CHARS = 36;
const FIELD_BUDGET_SMALL_SHARE = 0.25;
const FIELD_BUDGET_UNMATCHED_SHARE = 0.22;
const FIELD_BUDGET_BALANCED_INPUT_SHARE = 0.45;
const PROMPT_SNIPPET_DEFAULT_MAX_CHARS = 1000;
const OTHER_SNIPPET_DEFAULT_MAX_CHARS = 600;
const PROMPT_VERBATIM_CONDENSED_MAX_CHARS = 500;

const OBSERVATION_KINDS: readonly ObservationSearchKind[] = ['prompt', 'response', 'tool_call'];

const ASSISTANT_INTENT_RE =
  /\b(?:did\s{1,3}you|what\s{1,3}did\s{1,3}you|have\s{1,3}you\s{1,3}(?:suggest\w{0,10}|recommend\w{0,10}|said|mention\w{0,10}|told|given|advis\w{0,10}|explain\w{0,10}|list\w{0,10}|provid\w{0,10}|written|share\w{0,10}|shown)|you\s{1,3}(?:suggested|recommended|said|mentioned|told|gave|advised|explained|listed|provided|wrote|shared|showed)|your\s{1,3}(?:recipe|advice|recommendation\w{0,10}|suggestion\w{0,10}|list|explanation|answer|response|plan|outline|summary))\b/i;

const TOOL_FILE_OR_SYMBOL_RE =
  /(?:(?:^|[\s"'`(])(?:\.{0,2}\/)?[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+|\b[a-zA-Z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|py|rs|go|java|rb|php|sh|bash|zsh|yml|yaml|toml|sql|md|css|scss|html|lock|env|conf|ini|xml|c|cpp|h|hpp)\b|\b[a-z0-9]+_[a-z0-9_]+\b|\b[a-z]+[A-Z][a-zA-Z0-9]*\b)/;

const TOOL_ERROR_OR_CLI_RE =
  /\b(?:error|errors|failed|failure|exception|traceback|stack\s*trace|stderr|stdout|exit\s*code|command|enoent|econnrefused|eaddrinuse|eacces|etimedout|typeerror|referenceerror|syntaxerror|sqliteerror|npm|npx|jest|tsc|git|docker|kubectl|curl|grep|bash)\b/i;

export function detectQueryKindIntent(q: string, hasFileFilter = false): QueryKindIntent {
  const sample =
    typeof q === 'string'
      ? q.length > DEFAULT_MAX_FTS_QUERY_CHARS
        ? safeUtf16Slice(q, 0, DEFAULT_MAX_FTS_QUERY_CHARS)
        : q
      : '';
  if (sample && ASSISTANT_INTENT_RE.test(sample)) {
    return 'assistant';
  }
  if (
    hasFileFilter ||
    (sample && (TOOL_FILE_OR_SYMBOL_RE.test(sample) || TOOL_ERROR_OR_CLI_RE.test(sample)))
  ) {
    return 'tool';
  }
  return 'general';
}

function resolveKindWeights(
  intent: QueryKindIntent,
  callerWeights?: Partial<Record<ObservationSearchKind, number>>
): Record<ObservationSearchKind, number> {
  const weights: Record<ObservationSearchKind, number> = {
    ...INTENT_DEFAULT_KIND_WEIGHTS[intent],
  };
  if (callerWeights && typeof callerWeights === 'object') {
    for (const k of OBSERVATION_KINDS) {
      if (Object.prototype.hasOwnProperty.call(callerWeights, k)) {
        const raw = callerWeights[k];
        if (typeof raw === 'number' && Number.isFinite(raw)) {
          weights[k] = Math.min(KIND_WEIGHT_MAX, Math.max(KIND_WEIGHT_MIN, raw));
        }
      }
    }
  }
  return weights;
}

function cleanOptionalString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

function parseMinScore(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return undefined;
  }
  return raw === 0 ? 0 : raw;
}

function parseScoreCliffRatio(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > 1) {
    return undefined;
  }
  return raw;
}

function parseMinResults(raw: unknown, limit: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  return Math.min(Math.trunc(raw), limit);
}

function parseMaxTokens(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return undefined;
  }
  const intVal = Math.trunc(raw);
  if (intVal < 1) {
    return undefined;
  }
  return Math.min(intVal, MAX_TOKEN_BUDGET);
}

function joinNonEmptyTextParts(parts: unknown[]): string {
  return parts
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join('\n');
}

/**
 * Estimates rendered token footprint (~4 chars/token, min 1) for a formatted search result.
 */
export function estimateSearchItemTokens(item: SearchResultItem): number {
  const rec = (item.record ?? {}) as Record<string, unknown>;
  let chars = 0;

  switch (item.record_type) {
    case 'observation': {
      const snippet = typeof item.snippet === 'string' ? item.snippet : '';
      const partnerPreview = typeof item.partner_preview === 'string' ? item.partner_preview : '';
      const io = joinNonEmptyTextParts([rec.input, rec.output]);
      const condensed = typeof rec.condensed_text === 'string' ? rec.condensed_text : '';
      chars = snippet.length + partnerPreview.length + io.length + condensed.length;
      break;
    }
    case 'note': {
      chars = joinNonEmptyTextParts([rec.title, rec.content]).length;
      break;
    }
    case 'trajectory': {
      chars = joinNonEmptyTextParts([rec.description, rec.result]).length;
      break;
    }
    case 'summary': {
      const claimsText = Array.isArray(item.claims)
        ? joinNonEmptyTextParts(item.claims.map((c) => c?.text))
        : '';
      const sourcesChars = Array.isArray(item.sources)
        ? item.sources.reduce((sum, s) => {
            if (!s) return sum;
            return (
              sum +
              (typeof s.title === 'string' ? s.title.length : 0) +
              (typeof s.preview === 'string' ? s.preview.length : 0) +
              (typeof s.record_id === 'string' ? s.record_id.length : 0)
            );
          }, 0)
        : 0;
      chars = claimsText.length + sourcesChars;
      break;
    }
    case 'entity': {
      chars = joinNonEmptyTextParts([rec.entity_type, rec.name, rec.description]).length;
      break;
    }
    case 'action': {
      chars = joinNonEmptyTextParts([rec.title, rec.description, rec.blocked_reason]).length;
      break;
    }
    default: {
      chars = JSON.stringify(rec).length;
      break;
    }
  }

  return Math.max(1, Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE));
}

function resolveMaxKindShare(
  params: SearchRequest,
  recordTypes: MemoryRecordType[],
  intent: QueryKindIntent,
  limit: number
): Partial<Record<ObservationSearchKind, number>> | null {
  if (params.max_kind_share !== undefined && params.max_kind_share !== null) {
    if (typeof params.max_kind_share === 'object' && !Array.isArray(params.max_kind_share)) {
      const ownKeys = Object.keys(params.max_kind_share);
      if (ownKeys.length === 0) {
        return null;
      }
      const explicit: Partial<Record<ObservationSearchKind, number>> = {};
      let hasAny = false;
      for (const k of OBSERVATION_KINDS) {
        if (Object.prototype.hasOwnProperty.call(params.max_kind_share, k)) {
          const raw = params.max_kind_share[k];
          if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
            explicit[k] = Math.min(1, raw);
            hasAny = true;
          }
        }
      }
      if (hasAny) {
        return explicit;
      }
    }
  }

  if (
    recordTypes.includes('observation') &&
    !cleanOptionalString(params.filters?.kind) &&
    intent !== 'assistant' &&
    limit >= DEFAULT_KIND_SHARE_MIN_LIMIT
  ) {
    return { response: DEFAULT_RESPONSE_MAX_KIND_SHARE };
  }
  return null;
}

function computeObservationDensityMultiplier(
  record: Record<string, any>,
  querySignals: ParsedQuerySignals
): number {
  const rawBody = [record.input, record.output].filter(Boolean).join('\n');
  if (rawBody.length <= DENSITY_MIN_BODY_CHARS) {
    return 1.0;
  }

  const lowerBody = rawBody.toLowerCase();
  let matchedTerms = 0;
  for (const tok of querySignals.contentTokens) {
    if (lowerBody.includes(tok)) {
      matchedTerms++;
    }
  }
  const coverage =
    querySignals.contentTokens.length > 0
      ? matchedTerms / querySignals.contentTokens.length
      : 0;

  if (coverage >= DENSITY_HIGH_COVERAGE_BYPASS) {
    return 1.0;
  }

  const info = computeInformationDensity(rawBody);
  const lowUnique = Math.max(
    0,
    (DENSITY_LOW_UNIQUE_THRESHOLD - info.uniqueContentRatio) / DENSITY_LOW_UNIQUE_THRESHOLD
  );
  const highBoilerplate = Math.min(1, info.boilerplateListRatio / DENSITY_HIGH_BOILERPLATE_THRESHOLD);
  const lowDensity = Math.max(
    0,
    (DENSITY_LOW_INFO_THRESHOLD - info.density) / DENSITY_LOW_INFO_THRESHOLD
  );
  const bloatSignal = Math.min(
    1,
    DENSITY_BLOAT_WEIGHT_UNIQUE * lowUnique +
      DENSITY_BLOAT_WEIGHT_BOILERPLATE * highBoilerplate +
      DENSITY_BLOAT_WEIGHT_INFO * lowDensity
  );

  if (bloatSignal <= DENSITY_BLOAT_MIN_SIGNAL) {
    return 1.0;
  }

  const lenScale =
    DENSITY_LEN_SCALE_BASE +
    DENSITY_LEN_SCALE_BASE *
      Math.min(1, (rawBody.length - DENSITY_MIN_BODY_CHARS) / DENSITY_LEN_SCALE_SPAN_CHARS);
  const covScale = 1 - coverage;
  const severity = Math.min(1, bloatSignal * lenScale * covScale * DENSITY_SEVERITY_SCALE);
  return Math.max(
    DENSITY_MULT_MIN,
    Math.min(DENSITY_MULT_MAX, DENSITY_MULT_MAX - DENSITY_MULT_RANGE * severity)
  );
}

function hasAnyQueryTerm(text: string | null | undefined, signals: ParsedQuerySignals): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  for (const phrase of signals.phrases) {
    if (lower.includes(phrase)) return true;
  }
  for (const tok of signals.contentTokens) {
    if (lower.includes(tok)) return true;
  }
  return false;
}

function allocateFieldBudgets(
  inLen: number,
  outLen: number,
  inMatches: boolean,
  outMatches: boolean,
  totalCap: number
): [number, number] {
  if (inLen === 0) return [0, totalCap];
  if (outLen === 0) return [totalCap, 0];
  if (inLen + outLen <= totalCap) return [inLen, outLen];

  const quarter = Math.max(FIELD_BUDGET_MIN_CHARS, Math.floor(totalCap * FIELD_BUDGET_SMALL_SHARE));
  if (inLen <= quarter) {
    return [inLen, Math.max(FIELD_BUDGET_MIN_CHARS, totalCap - inLen)];
  }
  if (outLen <= quarter) {
    return [Math.max(FIELD_BUDGET_MIN_CHARS, totalCap - outLen), outLen];
  }

  if (outMatches && !inMatches) {
    const inShare = Math.max(
      FIELD_BUDGET_SPLIT_MIN_CHARS,
      Math.floor(totalCap * FIELD_BUDGET_UNMATCHED_SHARE)
    );
    return [inShare, Math.max(FIELD_BUDGET_SPLIT_MIN_CHARS, totalCap - inShare)];
  }
  if (inMatches && !outMatches) {
    const outShare = Math.max(
      FIELD_BUDGET_SPLIT_MIN_CHARS,
      Math.floor(totalCap * FIELD_BUDGET_UNMATCHED_SHARE)
    );
    return [Math.max(FIELD_BUDGET_SPLIT_MIN_CHARS, totalCap - outShare), outShare];
  }

  const inShare = Math.max(
    FIELD_BUDGET_SPLIT_MIN_CHARS,
    Math.floor(totalCap * FIELD_BUDGET_BALANCED_INPUT_SHARE)
  );
  return [inShare, Math.max(FIELD_BUDGET_SPLIT_MIN_CHARS, totalCap - inShare)];
}

function capRawField(value: string | null | undefined, cap: number): string | null {
  if (value === null || value === undefined) return null;
  if (value.length <= cap) return value;
  if (cap <= 3) return safeUtf16Slice(value, 0, Math.max(0, cap));
  return `${safeUtf16Slice(value, 0, cap - 3)}...`;
}

interface WinningChunkMeta {
  score: number;
  start?: number;
  end?: number;
  text?: string;
}

function stripLeadingChunkPrefix(raw: string): string {
  let out = raw.trim();
  out = out.replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '');
  out = out.replace(/^\[[^\]\r\n]{1,160}\]\s*/, '');
  return out.trim();
}

function resolvePreferredSpanForTarget(
  targetText: string,
  chunk: WinningChunkMeta | undefined,
  allowNumericFallback: boolean
): { start: number; end: number } | undefined {
  if (!targetText || !chunk) return undefined;

  if (typeof chunk.text === 'string' && chunk.text.trim() !== '') {
    const rawChunk = chunk.text.trim();
    const stripped = stripLeadingChunkPrefix(rawChunk);
    const anchors: string[] = [rawChunk];
    if (stripped && stripped !== rawChunk) {
      anchors.push(stripped);
    }
    const base = stripped || rawChunk;
    if (base.length > 48) {
      const firstLine = base.split(/\r?\n/)[0]?.trim();
      if (firstLine && firstLine.length >= 16) anchors.push(firstLine);
      anchors.push(base.slice(0, 64));
      anchors.push(base.slice(-64));
    }

    for (const needle of anchors) {
      if (!needle) continue;
      const idx = targetText.indexOf(needle);
      if (idx !== -1) {
        const end = Math.min(targetText.length, idx + Math.max(needle.length, base.length));
        if (end > idx) {
          return { start: idx, end };
        }
      }
    }
  }

  if (
    allowNumericFallback &&
    typeof chunk.start === 'number' &&
    typeof chunk.end === 'number' &&
    Number.isFinite(chunk.start) &&
    Number.isFinite(chunk.end)
  ) {
    const s = Math.max(0, Math.trunc(chunk.start));
    const e = Math.min(targetText.length, Math.trunc(chunk.end));
    if (s < e) {
      return { start: s, end: e };
    }
  }

  return undefined;
}

function stripObservationPayloadFields(rawRecord: Record<string, any>): Record<string, any> {
  const {
    input: _input,
    output: _output,
    condensed_text: _condensedText,
    resolved_dates_json: _resolvedDatesJson,
    ...compactRecord
  } = rawRecord;
  return compactRecord;
}

function resolveWinningChunkForRecord(
  rawRecord: Record<string, any>,
  chunk: WinningChunkMeta | undefined
): WinningChunkMeta | undefined {
  if (!chunk) return undefined;
  if (typeof chunk.text === 'string' && chunk.text.trim() !== '') {
    return chunk;
  }
  if (
    typeof chunk.start === 'number' &&
    typeof chunk.end === 'number' &&
    Number.isFinite(chunk.start) &&
    Number.isFinite(chunk.end)
  ) {
    const embedText = buildObservationEmbedText(rawRecord);
    const s = Math.max(0, Math.trunc(chunk.start));
    const e = Math.min(embedText.length, Math.trunc(chunk.end));
    if (s < e) {
      return { ...chunk, text: embedText.slice(s, e) };
    }
  }
  return chunk;
}

function formatObservationResult(
  rawRecord: Record<string, any>,
  signals: ParsedQuerySignals,
  snippetQuery: string,
  snippetSignals: ParsedQuerySignals,
  snippetMode: SnippetMode,
  explicitMaxChars?: number,
  winningChunk?: WinningChunkMeta,
  includeFullRecord = false
): { record: Record<string, any>; snippet: string } {
  const obsKind = (rawRecord.kind as ObservationSearchKind) || 'tool_call';

  if (
    snippetMode === 'condensed' &&
    !includeFullRecord &&
    typeof rawRecord.condensed_text === 'string' &&
    rawRecord.condensed_text.trim() !== ''
  ) {
    const maxChars = explicitMaxChars ?? OTHER_SNIPPET_DEFAULT_MAX_CHARS;
    const stored = rawRecord.condensed_text;
    const snippet =
      stored.length <= maxChars ? stored : condenseText(stored, { kind: obsKind, maxChars });
    return {
      record: stripObservationPayloadFields(rawRecord),
      snippet: capRawField(snippet, maxChars) || '',
    };
  }

  const rawInput: string | null = typeof rawRecord.input === 'string' ? rawRecord.input : null;
  const rawOutput: string | null = typeof rawRecord.output === 'string' ? rawRecord.output : null;

  const obsAnchor: string | number | null =
    typeof rawRecord.event_at === 'string' && rawRecord.event_at.trim() !== ''
      ? rawRecord.event_at
      : typeof rawRecord.created_at === 'number' && Number.isFinite(rawRecord.created_at)
        ? rawRecord.created_at
        : null;

  const annotatedInput =
    rawInput !== null && obsAnchor !== null
      ? resolveRelativeDates(rawInput, obsAnchor).annotatedText
      : rawInput;
  const annotatedOutput =
    rawOutput !== null && obsAnchor !== null
      ? resolveRelativeDates(rawOutput, obsAnchor).annotatedText
      : rawOutput;

  if (snippetMode === 'condensed') {
    const maxChars = explicitMaxChars ?? OTHER_SNIPPET_DEFAULT_MAX_CHARS;
    const storedOrComputed =
      (typeof rawRecord.condensed_text === 'string' && rawRecord.condensed_text.trim() !== ''
        ? rawRecord.condensed_text
        : condenseObservation({
            kind: obsKind,
            toolName: rawRecord.tool_name,
            filePath: rawRecord.file_path,
            input: annotatedInput,
            output: annotatedOutput,
            maxChars,
          })) || '';
    const snippet =
      storedOrComputed.length <= maxChars
        ? storedOrComputed
        : condenseText(storedOrComputed, { kind: obsKind, maxChars });
    const boundedSnippet = capRawField(snippet, maxChars) || '';

    if (!includeFullRecord) {
      return {
        record: stripObservationPayloadFields(rawRecord),
        snippet: boundedSnippet,
      };
    }

    const [inBudget, outBudget] = allocateFieldBudgets(
      annotatedInput?.length ?? 0,
      annotatedOutput?.length ?? 0,
      hasAnyQueryTerm(annotatedInput, signals),
      hasAnyQueryTerm(annotatedOutput, signals),
      maxChars
    );

    const formattedInput =
      annotatedInput === null
        ? null
        : annotatedInput.length <= inBudget &&
            obsKind === 'prompt' &&
            annotatedInput.length <= PROMPT_VERBATIM_CONDENSED_MAX_CHARS
          ? annotatedInput
          : condenseText(annotatedInput, { kind: obsKind, maxChars: Math.max(40, inBudget) });
    const formattedOutput =
      annotatedOutput === null
        ? null
        : annotatedOutput.length <= outBudget &&
            obsKind === 'prompt' &&
            annotatedOutput.length <= PROMPT_VERBATIM_CONDENSED_MAX_CHARS
          ? annotatedOutput
          : condenseText(annotatedOutput, { kind: obsKind, maxChars: Math.max(40, outBudget) });

    return {
      record: {
        ...rawRecord,
        input: formattedInput !== null ? capRawField(formattedInput, inBudget) : null,
        output: formattedOutput !== null ? capRawField(formattedOutput, outBudget) : null,
      },
      snippet: boundedSnippet,
    };
  }

  const toolPrefix = [rawRecord.tool_name, rawRecord.file_path].filter(Boolean).join(' ');
  const combinedAnnotated = [
    toolPrefix ? `[${toolPrefix}]` : '',
    annotatedInput || '',
    annotatedOutput || '',
  ]
    .filter(Boolean)
    .join('\n');

  const previewCap =
    explicitMaxChars ??
    (obsKind === 'prompt' ? PROMPT_SNIPPET_DEFAULT_MAX_CHARS : OTHER_SNIPPET_DEFAULT_MAX_CHARS);

  let resolvedChunk: WinningChunkMeta | undefined;
  const getResolvedChunk = (): WinningChunkMeta | undefined => {
    if (resolvedChunk === undefined && winningChunk !== undefined) {
      resolvedChunk = resolveWinningChunkForRecord(rawRecord, winningChunk);
    }
    return resolvedChunk;
  };

  const snippet = !combinedAnnotated
    ? ''
    : combinedAnnotated.length <= previewCap
      ? combinedAnnotated
      : extractQueryFocusedSnippet(combinedAnnotated, snippetQuery, {
          maxChars: previewCap,
          preferredSpan: resolvePreferredSpanForTarget(
            combinedAnnotated,
            getResolvedChunk(),
            true
          ),
          precomputedSignals: snippetSignals,
        });

  if (snippetMode === 'raw') {
    const rawCap = explicitMaxChars ?? DEFAULT_RAW_SAFETY_CAP_CHARS;
    return {
      record: {
        ...rawRecord,
        input: capRawField(rawInput, rawCap),
        output: capRawField(rawOutput, rawCap),
      },
      snippet,
    };
  }

  // Default: 'query_focused'
  if (!includeFullRecord) {
    return {
      record: stripObservationPayloadFields(rawRecord),
      snippet,
    };
  }

  const maxChars = previewCap;
  const [inBudget, outBudget] = allocateFieldBudgets(
    annotatedInput?.length ?? 0,
    annotatedOutput?.length ?? 0,
    hasAnyQueryTerm(annotatedInput, snippetSignals),
    hasAnyQueryTerm(annotatedOutput, snippetSignals),
    maxChars
  );

  const inMax = Math.max(FIELD_BUDGET_MIN_CHARS, inBudget);
  const outMax = Math.max(FIELD_BUDGET_MIN_CHARS, outBudget);

  const formattedInput =
    annotatedInput === null
      ? null
      : annotatedInput.length <= inMax
        ? annotatedInput
        : extractQueryFocusedSnippet(annotatedInput, snippetQuery, {
            maxChars: inMax,
            preferredSpan: resolvePreferredSpanForTarget(
              annotatedInput,
              getResolvedChunk(),
              !annotatedOutput
            ),
            precomputedSignals: snippetSignals,
          });
  const formattedOutput =
    annotatedOutput === null
      ? null
      : annotatedOutput.length <= outMax
        ? annotatedOutput
        : extractQueryFocusedSnippet(annotatedOutput, snippetQuery, {
            maxChars: outMax,
            preferredSpan: resolvePreferredSpanForTarget(
              annotatedOutput,
              getResolvedChunk(),
              !annotatedInput
            ),
            precomputedSignals: snippetSignals,
          });

  return {
    record: {
      ...rawRecord,
      input: formattedInput,
      output: formattedOutput,
    },
    snippet,
  };
}

const SEMANTIC_NOTE_TYPES = ['fact', 'architecture', 'preference'] as const;
const PROCEDURAL_NOTE_TYPES = ['workflow', 'pattern', 'lesson', 'bug'] as const;
const VALID_RECORD_TYPES = new Set<MemoryRecordType>([
  'note',
  'trajectory',
  'observation',
  'summary',
  'entity',
  'action',
]);

function docKey(recordType: string, id: string): string {
  return `${recordType}:${id}`;
}

function vectorNorm(a: ArrayLike<number>): number {
  let sumSq = 0;
  for (let i = 0; i < a.length; i++) {
    const v = a[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq);
}

function cosineSimilarity(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  precomputedNormA?: number
): number {
  if (!a || !b || a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
  const len = a.length;
  let dot = 0;
  let normB = 0;
  if (precomputedNormA !== undefined) {
    if (precomputedNormA === 0) return 0;
    for (let i = 0; i < len; i++) {
      const bv = b[i];
      dot += a[i] * bv;
      normB += bv * bv;
    }
    const denom = precomputedNormA * Math.sqrt(normB);
    return denom === 0 ? 0 : dot / denom;
  }
  let normA = 0;
  for (let i = 0; i < len; i++) {
    const av = a[i];
    const bv = b[i];
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function quoteFtsToken(tok: string): string {
  return `"${tok.replace(/"/g, '""')}"`;
}

function scoreFtsTokenSpecificity(info: ScannedFtsToken): number {
  let score = 0;
  if (info.hasDigitOrUnderscore) score += FTS_SPEC_DIGIT_OR_UNDERSCORE;
  if (info.hasInternalUpper) score += FTS_SPEC_INTERNAL_UPPER;
  else if (info.isMidSentenceCap) score += FTS_SPEC_MID_SENTENCE_CAP;
  else if (info.isInitialCap) score += FTS_SPEC_INITIAL_CAP;

  if (info.tok.length >= 4) {
    score += Math.min(info.tok.length, FTS_SPEC_LEN_CAP) * FTS_SPEC_LEN_PER_CHAR;
  } else if (info.tok.length === 3) {
    score += FTS_SPEC_SHORT_3_BONUS;
  } else {
    score -= FTS_SPEC_TINY_PENALTY;
  }
  return score;
}

/**
 * Safely convert an arbitrary user query string into a stopword-filtered FTS5 OR
 * expression. Bounds scan length to 4,000 chars and token count to <= 48 so huge
 * pasted stack traces run in linear O(N) time and never approach SQLite's
 * SQLITE_MAX_EXPR_DEPTH limit. Falls back to unfiltered tokens on pure-stopword queries.
 */
export function buildSafeFtsQuery(q: string): string | null {
  if (typeof q !== 'string') return null;
  const { allTokens, contentTokens } = scanBoundedFtsTokens(q, DEFAULT_MAX_FTS_QUERY_CHARS);
  if (allTokens.length === 0) return null;

  const active = contentTokens.length > 0 ? contentTokens : allTokens;
  let selected: ScannedFtsToken[];
  if (active.length <= MAX_FTS_TOKENS) {
    selected = active;
  } else {
    selected = [...active]
      .sort((a, b) => {
        const diff = scoreFtsTokenSpecificity(b) - scoreFtsTokenSpecificity(a);
        return Math.abs(diff) > 1e-6 ? diff : a.firstIndex - b.firstIndex;
      })
      .slice(0, MAX_FTS_TOKENS)
      .sort((a, b) => a.firstIndex - b.firstIndex);
  }

  return selected
    .map((t) =>
      PURE_CJK_RE.test(t.tok) ? `${quoteFtsToken(t.tok)}*` : quoteFtsToken(t.tok)
    )
    .join(' OR ');
}

function extractQuotedPhraseClauses(
  sample: string
): { clauses: string[]; coveredTokens: Set<string> } {
  const clauses: string[] = [];
  const coveredTokens = new Set<string>();
  const seenClause = new Set<string>();

  const collectFromRegex = (re: RegExp) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(sample)) !== null && clauses.length < 2) {
      const inner = m[1];
      if (inner.length < 3 || inner.length > 120) continue;
      const phraseToks: string[] = [];
      const seenInPhrase = new Set<string>();
      let rawTokenCount = 0;
      forEachFilteredWordToken(inner, (_surface, lower) => {
        rawTokenCount++;
        if (FTS_STOPWORDS.has(lower) || seenInPhrase.has(lower)) return;
        seenInPhrase.add(lower);
        phraseToks.push(lower);
        if (phraseToks.length > 4) return false;
      });
      if (rawTokenCount < 2) continue;
      if (phraseToks.length >= 2 && phraseToks.length <= 4) {
        const clause = `NEAR(${phraseToks.map(quoteFtsToken).join(' ')}, 6)`;
        if (!seenClause.has(clause)) {
          seenClause.add(clause);
          clauses.push(clause);
          for (const pt of phraseToks) {
            coveredTokens.add(pt);
          }
        }
      }
    }
  };

  collectFromRegex(FTS_DOUBLE_QUOTED_RE);
  if (clauses.length < 2) {
    collectFromRegex(FTS_SINGLE_QUOTED_RE);
  }

  return { clauses, coveredTokens };
}

/**
 * Build a Tier-1 strict FTS5 query (`AND` over top specific content terms plus
 * `NEAR(..., 6)` on explicit quoted multi-word titles/phrases) when >= 2 content
 * tokens exist. Returns null for empty, pure-stopword, or single-token queries.
 */
export function buildStrictFtsQuery(q: string): string | null {
  if (typeof q !== 'string') return null;
  const { sample, contentTokens } = scanBoundedFtsTokens(q, DEFAULT_MAX_FTS_QUERY_CHARS);
  if (contentTokens.length < 2) return null;

  const { clauses: nearClauses, coveredTokens } = extractQuotedPhraseClauses(sample);
  const remaining = contentTokens.filter((t) => !coveredTokens.has(t.tok));

  const withoutMeta = remaining.filter((t) => !STRICT_QUERY_META_VERBS.has(t.tok));
  const pool =
    coveredTokens.size + withoutMeta.length >= 2 ? withoutMeta : remaining;

  const maxTotalClauses = contentTokens.length > 5 && nearClauses.length === 0 ? 3 : 4;
  const slotsLeft = Math.max(0, maxTotalClauses - nearClauses.length);

  let chosenTerms: ScannedFtsToken[] = [];
  if (slotsLeft > 0 && pool.length > 0) {
    if (pool.length <= slotsLeft) {
      chosenTerms = pool;
    } else {
      chosenTerms = [...pool]
        .sort((a, b) => {
          const diff = scoreFtsTokenSpecificity(b) - scoreFtsTokenSpecificity(a);
          return Math.abs(diff) > 1e-6 ? diff : a.firstIndex - b.firstIndex;
        })
        .slice(0, slotsLeft)
        .sort((a, b) => a.firstIndex - b.firstIndex);
    }
  }

  const allClauses = [
    ...nearClauses,
    ...chosenTerms.map((t) => quoteFtsToken(t.tok)),
  ];
  if (allClauses.length === 0) return null;
  if (nearClauses.length === 0 && chosenTerms.length < 2) return null;

  return allClauses.join(' AND ');
}

function resolveEffectiveNoteTypes(params: SearchRequest): string[] | null {
  const layer = params.filters?.memory_layer;
  const rawTypeParam = params.filters?.type;
  const rawTypes = Array.isArray(rawTypeParam)
    ? rawTypeParam.map(cleanOptionalString).filter((t): t is string => t !== null)
    : undefined;

  let layerSet: Set<string> | null = null;
  if (layer === 'semantic') {
    layerSet = new Set(SEMANTIC_NOTE_TYPES);
  } else if (layer === 'procedural') {
    layerSet = new Set(PROCEDURAL_NOTE_TYPES);
  }

  if (layerSet && rawTypes && rawTypes.length > 0) {
    return rawTypes.filter((t) => layerSet!.has(t));
  }
  if (layerSet) {
    return Array.from(layerSet);
  }
  if (rawTypes && rawTypes.length > 0) {
    return rawTypes;
  }
  return null;
}

export function buildQdrantFilter(
  params: SearchRequest,
  recordTypes: string[],
  includeGlobal: boolean,
  childProjectIds?: string[]
): Record<string, any> | undefined {
  const must: any[] = [];

  if (recordTypes.length === 1) {
    must.push({ key: 'record_type', match: { value: recordTypes[0] } });
  } else if (recordTypes.length > 1) {
    must.push({ key: 'record_type', match: { any: recordTypes } });
  }

  const cleanProjectId = cleanOptionalString(params.project_id) ?? '';

  if (params.scope === 'unknown') {
    must.push({ key: 'scope', match: { value: 'unknown' } });
  } else if (params.scope === 'global' || !cleanProjectId) {
    must.push({ key: 'scope', match: { value: 'global' } });
  } else {
    const normRes = normalizeProjectId(cleanProjectId);
    const norm = normRes.ok ? normRes.projectId : cleanProjectId;
    const includeAncestors = params.include_ancestors !== false;
    const includeChildren = params.include_children === true;
    const targetIds = includeAncestors ? getProjectAncestors(norm) : [norm];

    const ancestorMatch =
      targetIds.length === 1
        ? { key: 'project_id', match: { value: targetIds[0] } }
        : { key: 'project_id', match: { any: targetIds } };

    const projectMust: any[] = [{ key: 'scope', match: { value: 'project' } }];
    if (includeChildren) {
      const childShould: any[] = [
        ancestorMatch,
        { key: 'project_ancestors', match: { value: norm } },
      ];
      if (childProjectIds && childProjectIds.length > 0) {
        childShould.push(
          childProjectIds.length === 1
            ? { key: 'project_id', match: { value: childProjectIds[0] } }
            : { key: 'project_id', match: { any: childProjectIds } }
        );
      }
      projectMust.push({ should: childShould });
    } else {
      projectMust.push(ancestorMatch);
    }

    if (includeGlobal) {
      must.push({
        should: [
          { must: projectMust },
          { key: 'scope', match: { value: 'global' } },
        ],
      });
    } else {
      must.push(...projectMust);
    }
  }

  const userId = cleanOptionalString(params.user_id) ?? cleanOptionalString(params.filters?.user_id);
  if (userId) {
    must.push({ key: 'user_id', match: { value: userId } });
  }

  const entityType = cleanOptionalString(params.filters?.entity_type);
  if (entityType) {
    must.push({ key: 'entity_type', match: { value: entityType } });
  }

  const cleanFilterTypes = Array.isArray(params.filters?.type)
    ? params.filters.type.map(cleanOptionalString).filter((t): t is string => t !== null)
    : [];
  const effectiveNoteTypes = resolveEffectiveNoteTypes(params);
  if (cleanFilterTypes.length > 0) {
    const typesToFilter =
      params.filters?.memory_layer && effectiveNoteTypes ? effectiveNoteTypes : cleanFilterTypes;
    if (typesToFilter.length === 0) {
      must.push({ key: 'type', match: { value: '__none__' } });
    } else {
      must.push(
        typesToFilter.length === 1
          ? { key: 'type', match: { value: typesToFilter[0] } }
          : { key: 'type', match: { any: typesToFilter } }
      );
    }
  } else if (params.filters?.memory_layer && effectiveNoteTypes && recordTypes.length === 1 && recordTypes[0] === 'note') {
    must.push(
      effectiveNoteTypes.length === 1
        ? { key: 'type', match: { value: effectiveNoteTypes[0] } }
        : { key: 'type', match: { any: effectiveNoteTypes } }
    );
  }

  const kind = cleanOptionalString(params.filters?.kind);
  if (kind) {
    must.push({ key: 'kind', match: { value: kind } });
  }
  const taskType = cleanOptionalString(params.filters?.task_type);
  if (taskType) {
    must.push({ key: 'task_type', match: { value: taskType } });
  }
  const filePath = cleanOptionalString(params.filters?.file_path);
  if (filePath) {
    must.push({ key: 'file_path', match: { value: filePath } });
  }
  const agent = cleanOptionalString(params.filters?.agent);
  if (agent) {
    must.push({ key: 'agent', match: { value: agent } });
  }
  if (params.filters?.success !== undefined) {
    must.push({ key: 'success', match: { value: !!params.filters.success } });
  }
  const noteRef = cleanOptionalString(params.filters?.note_ref);
  if (noteRef) {
    must.push({ key: 'note_ref', match: { value: noteRef } });
  }
  const taskRef = cleanOptionalString(params.filters?.task_ref);
  if (taskRef) {
    must.push({ key: 'task_ref', match: { value: taskRef } });
  }
  const sessionId = cleanOptionalString((params.filters as any)?.session_id);
  if (sessionId) {
    must.push({ key: 'session_id', match: { value: sessionId } });
  }

  if (must.length === 0) return undefined;
  return { must };
}

interface CandidateDoc {
  id: string;
  record_type: MemoryRecordType;
  record: Record<string, any>;
  text: string;
  embedding: Buffer | null;
  claims?: Array<{ id: string; summary_id: string; text: string; ordinal: number }>;
  bm25Score?: number;
  denseScore?: number;
  entityLinkScore?: number;
  replacementSeedRank?: number;
  temporalRecallScore?: number;
  sessionNeighborScore?: number;
  matchedEntities?: string[];
  matchTier?: MatchTier;
  combinedMultiplier?: number;
  rrfScore?: number;
  scoreBreakdown?: SearchScoreBreakdown;
}

interface FilterContext {
  params: SearchRequest;
  queryIntent: QueryKindIntent;
  includeGlobal: boolean;
  includeAncestors: boolean;
  includeChildren: boolean;
  userId: string | null;
  afterIso: string | null;
  beforeIso: string | null;
  asOfIso: string | null;
}

interface SqlConditionsResult {
  impossible?: boolean;
  conditions: string[];
  queryParams: unknown[];
}

interface RecordTypeSpec {
  table: string;
  alias: string;
  ftsTable: string;
  hasEmbedding: boolean;
  scanOrderCol: string;
  temporalExpr: (alias: string) => string;
  buildExtraConditions: (ctx: FilterContext) => SqlConditionsResult;
  hydrate: (db: ReturnType<typeof getDb>, rows: any[]) => CandidateDoc[];
}

function hydrateNotes(db: ReturnType<typeof getDb>, rows: any[]): CandidateDoc[] {
  if (rows.length === 0) return [];
  const noteIds = rows.map((r) => r.id);
  const placeholders = noteIds.map(() => '?').join(',');

  const allConcepts = db
    .prepare(`SELECT note_id, concept FROM note_concepts WHERE note_id IN (${placeholders})`)
    .all(...noteIds) as Array<{ note_id: string; concept: string }>;
  const conceptsByNoteId = new Map<string, string[]>();
  for (const row of allConcepts) {
    let list = conceptsByNoteId.get(row.note_id);
    if (!list) {
      list = [];
      conceptsByNoteId.set(row.note_id, list);
    }
    list.push(row.concept);
  }

  const allFiles = db
    .prepare(`SELECT note_id, file_path FROM note_files WHERE note_id IN (${placeholders})`)
    .all(...noteIds) as Array<{ note_id: string; file_path: string }>;
  const filesByNoteId = new Map<string, string[]>();
  for (const row of allFiles) {
    let list = filesByNoteId.get(row.note_id);
    if (!list) {
      list = [];
      filesByNoteId.set(row.note_id, list);
    }
    list.push(row.file_path);
  }

  return rows.map((row) => {
    const concepts = conceptsByNoteId.get(row.id) || [];
    const files = filesByNoteId.get(row.id) || [];
    const { embedding, fts_bm25, ...rowWithoutEmbedding } = row;
    const record = { ...rowWithoutEmbedding, concepts, files };
    const text = `${row.title}\n\n${row.content}\n${concepts.join(' ')}\n${files.join(' ')}`;
    return {
      id: row.id,
      record_type: 'note' as const,
      record,
      text,
      embedding: embedding ?? null,
      ...(typeof fts_bm25 === 'number' ? { bm25Score: Math.max(fts_bm25, 1e-6) } : {}),
    };
  });
}

function hydrateSummaries(db: ReturnType<typeof getDb>, rows: any[]): CandidateDoc[] {
  if (rows.length === 0) return [];
  const summaryIds = rows.map((r) => r.id);
  const placeholders = summaryIds.map(() => '?').join(',');

  const allClaims = db
    .prepare(
      `SELECT id, summary_id, text, ordinal FROM summary_claims WHERE summary_id IN (${placeholders}) ORDER BY ordinal ASC`
    )
    .all(...summaryIds) as Array<{ id: string; summary_id: string; text: string; ordinal: number }>;
  const claimsBySummaryId = new Map<string, typeof allClaims>();
  for (const c of allClaims) {
    let list = claimsBySummaryId.get(c.summary_id);
    if (!list) {
      list = [];
      claimsBySummaryId.set(c.summary_id, list);
    }
    list.push(c);
  }

  return rows.map((row) => {
    const claims = claimsBySummaryId.get(row.id) || [];
    const { embedding, fts_bm25, ...rowWithoutEmbedding } = row;
    const text = claims.map((c) => c.text).join('\n');
    return {
      id: row.id,
      record_type: 'summary' as const,
      record: rowWithoutEmbedding,
      text,
      embedding: embedding ?? null,
      claims,
      ...(typeof fts_bm25 === 'number' ? { bm25Score: Math.max(fts_bm25, 1e-6) } : {}),
    };
  });
}

const RECORD_SPECS: Record<MemoryRecordType, RecordTypeSpec> = {
  note: {
    table: 'notes',
    alias: 'n',
    ftsTable: 'fts_notes',
    hasEmbedding: true,
    scanOrderCol: 'n.updated_at',
    temporalExpr: (a) => `COALESCE(${a}.event_at, strftime('%Y-%m-%dT%H:%M:%fZ', ${a}.created_at, 'unixepoch'))`,
    buildExtraConditions: ({ params, asOfIso }) => {
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      if (params.include_history !== true) {
        conditions.push('n.is_latest = 1');
      }
      if (asOfIso) {
        conditions.push('(n.valid_from IS NULL OR n.valid_from <= ?) AND (n.valid_until IS NULL OR n.valid_until >= ?)');
        queryParams.push(asOfIso, asOfIso);
      }
      const effectiveTypes = resolveEffectiveNoteTypes(params);
      if (effectiveTypes !== null) {
        if (effectiveTypes.length === 0) {
          return { impossible: true, conditions, queryParams };
        }
        conditions.push(`n.type IN (${effectiveTypes.map(() => '?').join(',')})`);
        queryParams.push(...effectiveTypes);
      }
      const filePath = cleanOptionalString(params.filters?.file_path);
      if (filePath) {
        conditions.push('EXISTS (SELECT 1 FROM note_files nf WHERE nf.note_id = n.id AND nf.file_path = ?)');
        queryParams.push(filePath);
      }
      const agent = cleanOptionalString(params.filters?.agent);
      if (agent) {
        conditions.push('n.author = ?');
        queryParams.push(agent);
      }
      return { conditions, queryParams };
    },
    hydrate: hydrateNotes,
  },

  trajectory: {
    table: 'trajectories',
    alias: 't',
    ftsTable: 'fts_trajectories',
    hasEmbedding: true,
    scanOrderCol: 't.created_at',
    temporalExpr: (a) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${a}.created_at, 'unixepoch')`,
    buildExtraConditions: ({ params }) => {
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      const taskType = cleanOptionalString(params.filters?.task_type);
      if (taskType) {
        conditions.push('t.task_type = ?');
        queryParams.push(taskType);
      }
      const agent = cleanOptionalString(params.filters?.agent);
      if (agent) {
        conditions.push('t.agent = ?');
        queryParams.push(agent);
      }
      if (params.filters?.success !== undefined) {
        conditions.push('t.success = ?');
        queryParams.push(params.filters.success ? 1 : 0);
      }
      const noteRef = cleanOptionalString(params.filters?.note_ref);
      if (noteRef) {
        conditions.push('t.note_ref = ?');
        queryParams.push(noteRef);
      }
      const taskRef = cleanOptionalString(params.filters?.task_ref);
      if (taskRef) {
        conditions.push('t.task_ref = ?');
        queryParams.push(taskRef);
      }
      const sessionId = cleanOptionalString((params.filters as any)?.session_id);
      if (sessionId) {
        conditions.push('t.session_id = ?');
        queryParams.push(sessionId);
      }
      return { conditions, queryParams };
    },
    hydrate: (_db, rows) =>
      rows.map((row) => {
        const { embedding, fts_bm25, ...record } = row;
        const text = `${row.description || ''}\n${row.result || ''}\n${row.task_type || ''}`;
        return {
          id: row.id,
          record_type: 'trajectory' as const,
          record,
          text,
          embedding: embedding ?? null,
          ...(typeof fts_bm25 === 'number' ? { bm25Score: Math.max(fts_bm25, 1e-6) } : {}),
        };
      }),
  },

  observation: {
    table: 'observations',
    alias: 'o',
    ftsTable: 'fts_observations',
    hasEmbedding: false,
    scanOrderCol: 'o.created_at',
    temporalExpr: (a) => `COALESCE(${a}.event_at, strftime('%Y-%m-%dT%H:%M:%fZ', ${a}.created_at, 'unixepoch'))`,
    buildExtraConditions: ({ params }) => {
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      const kind = cleanOptionalString(params.filters?.kind);
      if (kind) {
        conditions.push('o.kind = ?');
        queryParams.push(kind);
      }
      const filePath = cleanOptionalString(params.filters?.file_path);
      if (filePath) {
        conditions.push('o.file_path = ?');
        queryParams.push(filePath);
      }
      const agent = cleanOptionalString(params.filters?.agent);
      if (agent) {
        conditions.push('o.agent = ?');
        queryParams.push(agent);
      }
      if (params.filters?.success !== undefined) {
        conditions.push('o.failed = ?');
        queryParams.push(params.filters.success ? 0 : 1);
      }
      const noteRef = cleanOptionalString(params.filters?.note_ref);
      if (noteRef) {
        conditions.push('o.note_ref = ?');
        queryParams.push(noteRef);
      }
      const taskRef = cleanOptionalString(params.filters?.task_ref);
      if (taskRef) {
        conditions.push('o.task_ref = ?');
        queryParams.push(taskRef);
      }
      const sessionId = cleanOptionalString((params.filters as any)?.session_id);
      if (sessionId) {
        conditions.push('o.session_id = ?');
        queryParams.push(sessionId);
      }
      const signalTag = cleanOptionalString(params.filters?.signal_tag);
      if (signalTag) {
        conditions.push(
          "o.signal_tags IS NOT NULL AND json_valid(o.signal_tags) = 1 AND json_type(o.signal_tags) = 'array' AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(o.signal_tags) = 1 AND json_type(o.signal_tags) = 'array' THEN o.signal_tags ELSE '[]' END) je WHERE je.type = 'text' AND je.value = ?)"
        );
        queryParams.push(signalTag);
      }
      return { conditions, queryParams };
    },
    hydrate: (_db, rows) =>
      rows.map((row) => {
        const { fts_bm25, ...record } = row;
        const text = `${row.tool_name || ''}\n${row.file_path || ''}\n${row.input || ''}\n${row.output || ''}\n${row.condensed_text || ''}`;
        return {
          id: row.id,
          record_type: 'observation' as const,
          record,
          text,
          embedding: null,
          ...(typeof fts_bm25 === 'number' ? { bm25Score: Math.max(fts_bm25, 1e-6) } : {}),
        };
      }),
  },

  summary: {
    table: 'summaries',
    alias: 's',
    ftsTable: 'fts_summaries',
    hasEmbedding: true,
    scanOrderCol: 's.created_at',
    temporalExpr: (a) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${a}.created_at, 'unixepoch')`,
    buildExtraConditions: ({ params }) => {
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      if (params.include_history !== true) {
        conditions.push('s.is_latest = 1');
      }
      const kind = cleanOptionalString(params.filters?.kind);
      if (kind) {
        conditions.push('s.kind = ?');
        queryParams.push(kind);
      }
      const agent = cleanOptionalString(params.filters?.agent);
      if (agent) {
        conditions.push('(s.producer_model = ? OR s.producer_tier = ?)');
        queryParams.push(agent, agent);
      }
      if (params.filters?.success !== undefined) {
        conditions.push('s.outcome = ?');
        queryParams.push(params.filters.success ? 'success' : 'failure');
      }
      return { conditions, queryParams };
    },
    hydrate: hydrateSummaries,
  },

  entity: {
    table: 'entities',
    alias: 'e',
    ftsTable: 'fts_entities',
    hasEmbedding: true,
    scanOrderCol: 'e.updated_at',
    temporalExpr: (a) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${a}.created_at, 'unixepoch')`,
    buildExtraConditions: ({ params }) => {
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      const entityType = cleanOptionalString(params.filters?.entity_type);
      if (entityType) {
        conditions.push('e.entity_type = ?');
        queryParams.push(entityType);
      }
      return { conditions, queryParams };
    },
    hydrate: (_db, rows) =>
      rows.map((row) => {
        const { embedding, fts_bm25, ...record } = row;
        const text = [row.entity_type, row.name, row.description, row.external_ref]
          .filter(Boolean)
          .join('\n');
        return {
          id: row.id,
          record_type: 'entity' as const,
          record,
          text,
          embedding: embedding ?? null,
          ...(typeof fts_bm25 === 'number' ? { bm25Score: Math.max(fts_bm25, 1e-6) } : {}),
        };
      }),
  },

  action: {
    table: 'actions',
    alias: 'a',
    ftsTable: 'fts_actions',
    hasEmbedding: true,
    scanOrderCol: 'a.created_at',
    temporalExpr: (al) => `COALESCE(${al}.due_at, strftime('%Y-%m-%dT%H:%M:%fZ', ${al}.created_at))`,
    buildExtraConditions: ({ params }) => {
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      const kind = cleanOptionalString(params.filters?.kind);
      if (kind) {
        conditions.push('a.status = ?');
        queryParams.push(kind);
      }
      const cleanPriorities = Array.isArray(params.filters?.type)
        ? params.filters.type.map(cleanOptionalString).filter((t): t is string => t !== null)
        : [];
      if (cleanPriorities.length > 0) {
        conditions.push(`a.priority IN (${cleanPriorities.map(() => '?').join(',')})`);
        queryParams.push(...cleanPriorities);
      }
      const sessionId = cleanOptionalString((params.filters as any)?.session_id);
      if (sessionId) {
        conditions.push('a.session_id = ?');
        queryParams.push(sessionId);
      }
      return { conditions, queryParams };
    },
    hydrate: (_db, rows) =>
      rows.map((row) => {
        const { embedding, fts_bm25, ...record } = row;
        const text = [row.title, row.description, row.blocked_reason].filter(Boolean).join('\n');
        return {
          id: row.id,
          record_type: 'action' as const,
          record,
          text,
          embedding: embedding ?? null,
          ...(typeof fts_bm25 === 'number' ? { bm25Score: Math.max(fts_bm25, 1e-6) } : {}),
        };
      }),
  },
};

function buildWhereForType(
  spec: RecordTypeSpec,
  ctx: FilterContext
): SqlConditionsResult {
  const scopeSql = buildHierarchicalScopeSql({
    tableAlias: spec.alias,
    scope: ctx.params.scope,
    projectId: cleanOptionalString(ctx.params.project_id),
    includeAncestors: ctx.includeAncestors,
    includeChildren: ctx.includeChildren,
    includeGlobal: ctx.includeGlobal,
    userId: ctx.userId,
  });

  const conditions: string[] = [scopeSql.clause];
  const queryParams: unknown[] = [...scopeSql.params];

  if (ctx.afterIso) {
    conditions.push(`${spec.temporalExpr(spec.alias)} >= ?`);
    queryParams.push(ctx.afterIso);
  }
  if (ctx.beforeIso) {
    conditions.push(`${spec.temporalExpr(spec.alias)} <= ?`);
    queryParams.push(ctx.beforeIso);
  }

  const extra = spec.buildExtraConditions(ctx);
  if (extra.impossible) {
    return { impossible: true, conditions, queryParams };
  }
  conditions.push(...extra.conditions);
  queryParams.push(...extra.queryParams);

  return { conditions, queryParams };
}

function getBm25Expr(recordType: MemoryRecordType, queryIntent: QueryKindIntent): string {
  switch (recordType) {
    case 'observation':
      if (queryIntent === 'assistant') {
        return `-bm25(fts_observations, ${FTS_BM25_WEIGHTS.observationAssistant})`;
      }
      if (queryIntent === 'tool') {
        return `-bm25(fts_observations, ${FTS_BM25_WEIGHTS.observationTool})`;
      }
      return `-bm25(fts_observations, ${FTS_BM25_WEIGHTS.observationGeneral})`;
    case 'note':
      return `-bm25(fts_notes, ${FTS_BM25_WEIGHTS.note})`;
    case 'trajectory':
      return `-bm25(fts_trajectories, ${FTS_BM25_WEIGHTS.trajectory})`;
    case 'summary':
      return `-bm25(fts_summaries, ${FTS_BM25_WEIGHTS.summary})`;
    case 'entity':
      return `-bm25(fts_entities, ${FTS_BM25_WEIGHTS.entity})`;
    case 'action':
      return `-bm25(fts_actions, ${FTS_BM25_WEIGHTS.action})`;
  }
}

function queryTypeFts(
  db: ReturnType<typeof getDb>,
  recordType: MemoryRecordType,
  ctx: FilterContext,
  safeFtsQuery: string,
  strictFtsQuery: string | null,
  ftsLimit: number
): CandidateDoc[] {
  const spec = RECORD_SPECS[recordType];
  if (!spec) return [];
  const built = buildWhereForType(spec, ctx);
  if (built.impossible) return [];

  const bm25Expr = getBm25Expr(recordType, ctx.queryIntent);
  const sql = `
    SELECT ${spec.alias}.*, ${bm25Expr} AS fts_bm25
    FROM ${spec.ftsTable}
    JOIN ${spec.table} ${spec.alias} ON ${spec.alias}.id = ${spec.ftsTable}.record_id
    WHERE ${spec.ftsTable} MATCH ? AND ${built.conditions.join(' AND ')}
    ORDER BY fts_bm25 DESC
    LIMIT ?
  `;
  const stmt = db.prepare(sql);
  const relaxedRows = stmt.all(safeFtsQuery, ...built.queryParams, ftsLimit) as any[];

  if (!strictFtsQuery) {
    return spec.hydrate(db, relaxedRows);
  }

  const strictLimit = Math.min(ftsLimit, FTS_STRICT_QUERY_LIMIT);
  const strictRows = stmt.all(strictFtsQuery, ...built.queryParams, strictLimit) as any[];
  if (strictRows.length === 0) {
    return spec.hydrate(db, relaxedRows);
  }

  const mergedById = new Map<string, any>();
  for (const r of relaxedRows) {
    mergedById.set(r.id, r);
  }

  for (const sRow of strictRows) {
    const strictBm25 = Math.max(Number(sRow.fts_bm25) || 0, 1e-6);
    const existing = mergedById.get(sRow.id);
    if (existing) {
      const relaxedBm25 = Math.max(Number(existing.fts_bm25) || 0, 1e-6);
      existing.fts_bm25 = Math.max(
        strictBm25 * FTS_STRICT_BM25_MULT,
        relaxedBm25 * FTS_RELAXED_BM25_OVERLAP_MULT
      );
    } else {
      mergedById.set(sRow.id, {
        ...sRow,
        fts_bm25: strictBm25 * FTS_STRICT_BM25_MULT,
      });
    }
  }

  const mergedRows = Array.from(mergedById.values())
    .sort((a, b) => (Number(b.fts_bm25) || 0) - (Number(a.fts_bm25) || 0))
    .slice(0, ftsLimit);

  return spec.hydrate(db, mergedRows);
}

function queryTypeEmbeddedScan(
  db: ReturnType<typeof getDb>,
  recordType: MemoryRecordType,
  ctx: FilterContext,
  scanLimit = EMBEDDED_SCAN_LIMIT
): CandidateDoc[] {
  const spec = RECORD_SPECS[recordType];
  if (!spec || !spec.hasEmbedding) return [];
  const built = buildWhereForType(spec, ctx);
  if (built.impossible) return [];

  const sql = `
    SELECT ${spec.alias}.*
    FROM ${spec.table} ${spec.alias}
    WHERE ${spec.alias}.embedding IS NOT NULL AND ${built.conditions.join(' AND ')}
    ORDER BY ${spec.scanOrderCol} DESC
    LIMIT ?
  `;
  const rows = db.prepare(sql).all(...built.queryParams, scanLimit) as any[];
  return spec.hydrate(db, rows);
}

function queryTypeByIds(
  db: ReturnType<typeof getDb>,
  recordType: MemoryRecordType,
  ctx: FilterContext,
  ids: string[]
): CandidateDoc[] {
  if (ids.length === 0) return [];
  const spec = RECORD_SPECS[recordType];
  if (!spec) return [];
  const built = buildWhereForType(spec, ctx);
  if (built.impossible) return [];

  const placeholders = ids.map(() => '?').join(',');
  const sql = `
    SELECT ${spec.alias}.*
    FROM ${spec.table} ${spec.alias}
    WHERE ${built.conditions.join(' AND ')} AND ${spec.alias}.id IN (${placeholders})
  `;
  const rows = db.prepare(sql).all(...built.queryParams, ...ids) as any[];
  return spec.hydrate(db, rows);
}

function assignCompetitionRanks<T>(
  items: T[],
  getKey: (item: T) => string,
  getScore: (item: T) => number
): Map<string, number> {
  const sorted = [...items].sort((a, b) => getScore(b) - getScore(a));
  const rankMap = new Map<string, number>();
  let prevScore: number | null = null;
  let prevRank = 1;
  for (let i = 0; i < sorted.length; i++) {
    const score = getScore(sorted[i]);
    const rank = prevScore !== null && Math.abs(score - prevScore) <= 1e-9 ? prevRank : i + 1;
    rankMap.set(getKey(sorted[i]), rank);
    prevScore = score;
    prevRank = rank;
  }
  return rankMap;
}

function assignAverageRanks<T>(
  items: T[],
  getKey: (item: T) => string,
  getScore: (item: T) => number
): Map<string, number> {
  const sorted = [...items].sort((a, b) => getScore(b) - getScore(a));
  const rankMap = new Map<string, number>();
  let i = 0;
  while (i < sorted.length) {
    const score = getScore(sorted[i]);
    let j = i + 1;
    while (j < sorted.length && Math.abs(getScore(sorted[j]) - score) <= 1e-9) {
      j++;
    }
    // Midrank for tied group occupying 1-based positions (i + 1) .. j
    const avgRank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) {
      rankMap.set(getKey(sorted[k]), avgRank);
    }
    i = j;
  }
  return rankMap;
}

interface EntitySeed {
  entityName: string;
  entityScore: number;
  degree?: number;
}

function findEntitySeeds(
  db: ReturnType<typeof getDb>,
  ctx: FilterContext,
  safeFtsQuery: string | null,
  strictFtsQuery: string | null
): Map<string, EntitySeed> {
  if (!safeFtsQuery) {
    return new Map();
  }

  const scopeSql = buildHierarchicalScopeSql({
    tableAlias: 'e',
    scope: ctx.params.scope,
    projectId: cleanOptionalString(ctx.params.project_id),
    includeAncestors: ctx.includeAncestors,
    includeChildren: ctx.includeChildren,
    includeGlobal: ctx.includeGlobal,
    userId: ctx.userId,
  });

  const conditions: string[] = [scopeSql.clause];
  const queryParams: unknown[] = [...scopeSql.params];
  const entityType = cleanOptionalString(ctx.params.filters?.entity_type);
  if (entityType) {
    conditions.push('e.entity_type = ?');
    queryParams.push(entityType);
  }

  const nameById = new Map<string, string>();
  const ftsScoreById = new Map<string, number>();
  const entFtsStmt = db.prepare(
    `
    SELECT e.id, e.name, -bm25(fts_entities, ${FTS_BM25_WEIGHTS.entity}) AS fts_bm25
    FROM fts_entities
    JOIN entities e ON e.id = fts_entities.record_id
    WHERE fts_entities MATCH ? AND ${conditions.join(' AND ')}
    ORDER BY fts_bm25 DESC
    LIMIT ${ENTITY_SEED_FTS_LIMIT}
    `
  );
  const ftsRows = entFtsStmt.all(safeFtsQuery, ...queryParams) as Array<{
    id: string;
    name: string;
    fts_bm25: number;
  }>;

  for (const r of ftsRows) {
    nameById.set(r.id, r.name);
    ftsScoreById.set(r.id, Math.max(Number(r.fts_bm25) || 0, 1e-6));
  }

  if (strictFtsQuery) {
    const strictEntRows = entFtsStmt.all(strictFtsQuery, ...queryParams) as Array<{
      id: string;
      name: string;
      fts_bm25: number;
    }>;
    for (const r of strictEntRows) {
      nameById.set(r.id, r.name);
      const strictBm25 = Math.max(Number(r.fts_bm25) || 0, 1e-6);
      const relaxedBm25 = ftsScoreById.get(r.id) ?? 0;
      ftsScoreById.set(
        r.id,
        Math.max(
          strictBm25 * FTS_STRICT_BM25_MULT,
          relaxedBm25 * FTS_RELAXED_BM25_OVERLAP_MULT
        )
      );
    }
  }

  if (ftsScoreById.size === 0) {
    return new Map();
  }

  const ftsHits: Array<{ id: string; score: number }> = Array.from(ftsScoreById.entries()).map(
    ([id, score]) => ({ id, score })
  );
  const ftsRankMap = assignCompetitionRanks(ftsHits, (x) => x.id, (x) => x.score);

  const scored: Array<{ id: string; entityName: string; entityScore: number }> = [];
  for (const [id, entityName] of nameById.entries()) {
    const rFts = ftsRankMap.get(id);
    if (rFts !== undefined) {
      scored.push({ id, entityName, entityScore: 1 / (RRF_K + rFts) });
    }
  }

  scored.sort((a, b) => b.entityScore - a.entityScore);
  const seeds = new Map<string, EntitySeed>();
  for (const item of scored.slice(0, MAX_ENTITY_SEEDS)) {
    seeds.set(item.id, { entityName: item.entityName, entityScore: item.entityScore });
  }
  return seeds;
}

function buildScopedCorpusSql(ctx: FilterContext): {
  obsScopeSql: { clause: string; params: unknown[] };
  noteScopeSql: { clause: string; params: unknown[] };
} {
  const projectId = cleanOptionalString(ctx.params.project_id);
  const scopeOpts = {
    scope: ctx.params.scope,
    projectId,
    includeAncestors: ctx.includeAncestors,
    includeChildren: ctx.includeChildren,
    includeGlobal: ctx.includeGlobal,
    userId: ctx.userId,
  };
  return {
    obsScopeSql: buildHierarchicalScopeSql({ tableAlias: 'o', ...scopeOpts }),
    noteScopeSql: buildHierarchicalScopeSql({ tableAlias: 'n', ...scopeOpts }),
  };
}

function countScopedCorpusSize(
  db: ReturnType<typeof getDb>,
  obsScopeSql: { clause: string; params: unknown[] },
  noteScopeSql: { clause: string; params: unknown[] }
): number {
  const row = db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM observations o WHERE ${obsScopeSql.clause}) +
        (SELECT COUNT(*) FROM notes n WHERE ${noteScopeSql.clause}) AS cnt`
    )
    .get(...obsScopeSql.params, ...noteScopeSql.params) as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

function pruneStopEntitySeeds(
  db: ReturnType<typeof getDb>,
  ctx: FilterContext,
  entitySeeds: Map<string, EntitySeed>
): void {
  if (entitySeeds.size === 0) return;

  const { obsScopeSql, noteScopeSql } = buildScopedCorpusSql(ctx);
  const seedIds = Array.from(entitySeeds.keys());
  const seedPlaceholders = seedIds.map(() => '?').join(',');
  // Count distinct in-scope neighbors (matching countScopedCorpusSize) so edges
  // belonging to other projects or users never inflate a seed's local degree.
  const degreeRows = db
    .prepare(
      `
      WITH raw_neighbors AS (
        SELECT source_id AS seed_id, target_type AS neighbor_type, target_id AS neighbor_id
        FROM entity_edges
        WHERE source_id IN (${seedPlaceholders}) AND target_id != source_id
        UNION ALL
        SELECT target_id AS seed_id, source_type AS neighbor_type, source_id AS neighbor_id
        FROM entity_edges
        WHERE target_id IN (${seedPlaceholders}) AND source_id != target_id
      )
      SELECT seed_id, COUNT(DISTINCT neighbor_id) AS degree
      FROM (
        SELECT rn.seed_id, rn.neighbor_id
        FROM raw_neighbors rn
        JOIN observations o ON rn.neighbor_type = 'observation' AND o.id = rn.neighbor_id
        WHERE ${obsScopeSql.clause}
        UNION ALL
        SELECT rn.seed_id, rn.neighbor_id
        FROM raw_neighbors rn
        JOIN notes n ON rn.neighbor_type IN ('note', 'lesson') AND n.id = rn.neighbor_id
        WHERE ${noteScopeSql.clause}
      )
      GROUP BY seed_id
      `
    )
    .all(...seedIds, ...seedIds, ...obsScopeSql.params, ...noteScopeSql.params) as Array<{
    seed_id: string;
    degree: number;
  }>;

  for (const row of degreeRows) {
    const seed = entitySeeds.get(row.seed_id);
    if (seed) {
      seed.degree = row.degree;
    }
  }

  // Any prunable seed must exceed STOP_ENTITY_MIN_CORPUS * STOP_ENTITY_MAX_RATIO;
  // skip the scoped corpus COUNT(*) scan whenever no seed can possibly be pruned.
  const minPrunableDegree = STOP_ENTITY_MIN_CORPUS * STOP_ENTITY_MAX_RATIO;
  if (!degreeRows.some((row) => row.degree > minPrunableDegree)) {
    return;
  }

  const corpusSize = countScopedCorpusSize(db, obsScopeSql, noteScopeSql);
  if (corpusSize < STOP_ENTITY_MIN_CORPUS) return;

  const maxDegree = corpusSize * STOP_ENTITY_MAX_RATIO;
  for (const row of degreeRows) {
    if (row.degree > maxDegree) {
      entitySeeds.delete(row.seed_id);
    }
  }
}

function collectChildProjectIds(db: ReturnType<typeof getDb>, normalizedProjectId: string): string[] {
  const range = getProjectChildRange(normalizedProjectId);
  const tables = ['notes', 'trajectories', 'observations', 'summaries', 'entities', 'actions'];
  const ids = new Set<string>();
  for (const table of tables) {
    const rows = db
      .prepare(
        `SELECT DISTINCT project_id FROM ${table} WHERE scope = 'project' AND project_id >= ? AND project_id < ?`
      )
      .all(range.gte, range.lt) as Array<{ project_id: string }>;
    for (const r of rows) {
      if (r.project_id) ids.add(r.project_id);
    }
  }
  return Array.from(ids);
}

function computeTierMultiplier(
  matchTier: MatchTier,
  ancestorDistance: number | undefined,
  hasQueryProject: boolean
): number {
  if (!hasQueryProject) return 1.0;
  switch (matchTier) {
    case 'exact':
      return TIER_MULT_EXACT;
    case 'ancestor':
      return 1.0 + TIER_MULT_ANCESTOR_DECAY / Math.max(1, ancestorDistance ?? 1);
    case 'global':
      return TIER_MULT_GLOBAL;
    case 'child':
      return TIER_MULT_CHILD;
    default:
      return 1.0;
  }
}

function getCandidateCreatedMs(c: CandidateDoc): number | null {
  if ((c.record_type === 'note' || c.record_type === 'observation') && c.record.event_at) {
    const eventMs = parseTimestampMs(c.record.event_at);
    if (eventMs !== null) return eventMs;
  }
  return parseTimestampMs(c.record.created_at);
}

const YMD_STRICT_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseYmdUtcMs(ymd: unknown, hour: number, min: number, sec: number, ms: number): number | null {
  if (typeof ymd !== 'string') return null;
  const m = YMD_STRICT_RE.exec(ymd.trim());
  if (!m) return null;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return Date.UTC(year, month - 1, day, hour, min, sec, ms);
}

function parseResolvedDateAnnotations(rawJson: unknown): ResolvedDateAnnotation[] {
  if (typeof rawJson !== 'string' || rawJson.trim() === '') return [];
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (el): el is ResolvedDateAnnotation =>
        Boolean(el) &&
        typeof el === 'object' &&
        !Array.isArray(el) &&
        typeof (el as Record<string, unknown>).resolved_date === 'string'
    );
  } catch {
    return [];
  }
}

export function parseSignalTags(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((el): el is string => typeof el === 'string' && el.length > 0);
  }
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((el): el is string => typeof el === 'string' && el.length > 0);
  } catch {
    return [];
  }
}

function getBestTemporalWindowDistanceMs(
  c: CandidateDoc,
  parsedWindow: ParsedTemporalWindow
): number | null {
  const createdMs = getCandidateCreatedMs(c);
  let bestDist: number | null =
    createdMs !== null ? Math.abs(createdMs - parsedWindow.centerMs) : null;

  if (c.record_type === 'observation' && c.record.resolved_dates_json) {
    const annotations = parseResolvedDateAnnotations(c.record.resolved_dates_json);
    for (const ann of annotations) {
      let dist: number | null = null;
      if (ann.granularity !== 'day' && ann.window_start && ann.window_end) {
        const sMs = parseYmdUtcMs(ann.window_start, 0, 0, 0, 0);
        const eMs = parseYmdUtcMs(ann.window_end, 23, 59, 59, 999);
        if (sMs !== null && eMs !== null) {
          if (parsedWindow.centerMs >= sMs && parsedWindow.centerMs <= eMs) {
            dist = Math.min(
              parsedWindow.halfWidthMs * TEMPORAL_SPAN_HALF_WIDTH_FRAC,
              (eMs - sMs) * TEMPORAL_SPAN_WIDTH_FRAC
            );
          } else {
            dist =
              parsedWindow.centerMs < sMs
                ? sMs - parsedWindow.centerMs
                : parsedWindow.centerMs - eMs;
          }
        }
      } else if (ann.resolved_date) {
        const midMs = parseYmdUtcMs(ann.resolved_date, 12, 0, 0, 0);
        if (midMs !== null) {
          dist = Math.abs(midMs - parsedWindow.centerMs);
        }
      }

      if (dist !== null) {
        bestDist = bestDist === null ? dist : Math.min(bestDist, dist);
      }
    }
  }

  return bestDist;
}

function queryTemporalWindowCandidates(
  db: ReturnType<typeof getDb>,
  recordTypes: MemoryRecordType[],
  ctx: FilterContext,
  parsedWindow: ParsedTemporalWindow
): CandidateDoc[] {
  const out: CandidateDoc[] = [];
  const centerIso = new Date(parsedWindow.centerMs).toISOString();
  const windowStartDate = parsedWindow.windowStartIso.slice(0, 10);
  const windowEndDate = parsedWindow.windowEndIso.slice(0, 10);

  const targetTypes: Array<'observation' | 'note'> = ['observation', 'note'];
  for (const rType of targetTypes) {
    if (!recordTypes.includes(rType)) continue;
    const spec = RECORD_SPECS[rType];
    const built = buildWhereForType(spec, ctx);
    if (built.impossible) continue;

    const tExpr = spec.temporalExpr(spec.alias);
    const windowSql = `
      SELECT ${spec.alias}.*
      FROM ${spec.table} ${spec.alias}
      WHERE ${built.conditions.join(' AND ')}
        AND ${tExpr} >= ?
        AND ${tExpr} <= ?
      ORDER BY ABS(julianday(${tExpr}) - julianday(?)) ASC, ${spec.scanOrderCol} DESC
      LIMIT ${TEMPORAL_WINDOW_ROW_LIMIT}
    `;
    const windowRows = db
      .prepare(windowSql)
      .all(
        ...built.queryParams,
        parsedWindow.windowStartIso,
        parsedWindow.windowEndIso,
        centerIso
      ) as any[];
    out.push(...spec.hydrate(db, windowRows));

    if (rType === 'observation') {
      const resolvedOverlapSql = `
        SELECT o.*
        FROM observations o
        WHERE ${built.conditions.join(' AND ')}
          AND o.resolved_dates_json IS NOT NULL
          AND json_valid(o.resolved_dates_json) = 1
          AND json_type(o.resolved_dates_json) = 'array'
          AND EXISTS (
            SELECT 1
            FROM json_each(
              CASE
                WHEN json_valid(o.resolved_dates_json) = 1 AND json_type(o.resolved_dates_json) = 'array'
                THEN o.resolved_dates_json
                ELSE '[]'
              END
            ) je
            WHERE je.type = 'object'
              AND COALESCE(
                    CASE WHEN je.type = 'object' THEN json_extract(je.value, '$.window_start') END,
                    CASE WHEN je.type = 'object' THEN json_extract(je.value, '$.resolved_date') END
                  ) <= ?
              AND COALESCE(
                    CASE WHEN je.type = 'object' THEN json_extract(je.value, '$.window_end') END,
                    CASE WHEN je.type = 'object' THEN json_extract(je.value, '$.resolved_date') END
                  ) >= ?
          )
        ORDER BY o.created_at DESC
        LIMIT ${TEMPORAL_RESOLVED_OVERLAP_LIMIT}
      `;
      const resolvedRows = db
        .prepare(resolvedOverlapSql)
        .all(...built.queryParams, windowEndDate, windowStartDate) as any[];
      out.push(...spec.hydrate(db, resolvedRows));
    }
  }

  return out;
}

const EXPLICIT_CALENDAR_TOKEN_RE = new RegExp(
  `^(?:\\d{4}|\\d{1,2}|${MONTH_NAME_PATTERN}|q[1-4])$`,
  'i'
);

function computeTemporalMultiplier(
  c: CandidateDoc,
  params: SearchRequest,
  nowMs: number,
  parsedWindow: ParsedTemporalWindow | null
): number {
  let mult = 1.0;

  if (!params.as_of && !params.include_history && c.record_type === 'note' && c.record.valid_until) {
    const validUntilMs = parseTimestampMs(c.record.valid_until);
    if (validUntilMs !== null && validUntilMs < nowMs) {
      mult *= TEMPORAL_EXPIRED_NOTE_MULT;
    }
  }

  if (parsedWindow) {
    const distMs = getBestTemporalWindowDistanceMs(c, parsedWindow);
    if (distMs !== null) {
      const hw = Math.max(parsedWindow.halfWidthMs, 1);
      if (distMs <= hw) {
        // Inside [windowStart, windowEnd]: 1.40x at window center down to 1.22x at window edge
        mult *=
          TEMPORAL_WINDOW_EDGE_MULT +
          TEMPORAL_WINDOW_CENTER_BONUS * Math.cos((Math.PI / 2) * (distMs / hw));
      } else if (distMs <= 2 * hw) {
        // 1x halfWidthMs grace zone: smooth cosine taper from 1.22x down to 1.0x
        const t = (distMs - hw) / hw;
        mult *= 1.0 + TEMPORAL_WINDOW_GRACE_BONUS * Math.cos((Math.PI / 2) * t);
      }
    }
  }

  if (params.temporal_bias === 'recent') {
    const createdMs = getCandidateCreatedMs(c);
    if (createdMs !== null) {
      const ageDays = Math.max(0, (nowMs - createdMs) / 86_400_000);
      mult *=
        1.0 + TEMPORAL_BIAS_RECENT_BONUS / (1 + ageDays / TEMPORAL_BIAS_RECENT_HALF_LIFE_DAYS);
    }
  } else if (params.temporal_bias === 'upcoming') {
    if (c.record_type === 'action' && c.record.due_at) {
      const dueMs = parseTimestampMs(c.record.due_at);
      if (dueMs !== null && dueMs >= nowMs) {
        mult *= TEMPORAL_BIAS_UPCOMING_ACTION_MULT;
      }
    } else if ((c.record_type === 'note' || c.record_type === 'observation') && c.record.event_at) {
      const eventMs = parseTimestampMs(c.record.event_at);
      if (eventMs !== null && eventMs >= nowMs) {
        mult *= TEMPORAL_BIAS_UPCOMING_EVENT_MULT;
      }
    }
  }

  return mult;
}

interface ParsedSearchQuery {
  params: SearchRequest;
  q: string;
  recordTypes: MemoryRecordType[];
  limit: number;
  minScore: number | undefined;
  cliffRatio: number | undefined;
  minResults: number;
  maxTokens: number | undefined;
  includeGlobal: boolean;
  includeAncestors: boolean;
  includeChildren: boolean;
  userId: string | null;
  nowMs: number;
  parsedWindow: ParsedTemporalWindow | null;
  temporalWindowMeta: { start: string; end: string; expressions: string[] } | undefined;
  intent: QueryKindIntent;
  ctx: FilterContext;
  safeFtsQuery: string | null;
  strictFtsQuery: string | null;
  queryProjectNorm: string | null;
  kindWeights: Record<ObservationSearchKind, number>;
  querySignals: ParsedQuerySignals;
  signalIntent: ReturnType<typeof detectQuerySignalIntent>;
  snippetMode: SnippetMode;
  explicitMaxChars: number | undefined;
  includeFullRecord: boolean;
  expandSessionNeighbors: boolean;
  dedupePairs: boolean;
}

interface GatheredCandidates {
  candidates: CandidateDoc[];
  mode: 'hybrid' | 'bm25';
  degradedMessage: string | undefined;
  queryVec: number[];
  qdrantAlias: string;
  denseScoresMap: Map<string, number>;
  winningChunks: Map<string, WinningChunkMeta>;
}

interface PostProcessedSearchResults {
  results: SearchResultItem[];
  tokensUsed: number | undefined;
  truncatedByBudget: boolean | undefined;
}

interface DenseEmbedStepResult {
  mode: 'hybrid' | 'bm25';
  degradedMessage: string | undefined;
  queryVec: number[];
  qdrantAlias: string;
}

interface QdrantSearchHit {
  id: string | number;
  score?: number;
  payload?: Record<string, any> | null;
}

function roundMs(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms * 100) / 100;
}

function createEmptyTimings(): SearchStageTimingsMs {
  return {
    total: 0,
    parse: 0,
    fts: 0,
    temporal: 0,
    embed: 0,
    qdrant: 0,
    dense_hydrate: 0,
    dense_fallback: 0,
    entity_graph: 0,
    cosine_backfill: 0,
    fusion: 0,
    rerank: 0,
    post_process: 0,
  };
}

/**
 * Stage 1: Parse request parameters, scope/temporal filters, query intent, and FTS expressions.
 */
function parseSearchQuery(params: SearchRequest): ParsedSearchQuery {
  const q = typeof params.q === 'string' ? params.q.trim() : '';
  const requestedTypesRaw =
    Array.isArray(params.record_types) && params.record_types.length > 0
      ? params.record_types
      : typeof (params.record_types as unknown) === 'string' &&
          (params.record_types as unknown as string).trim() !== ''
        ? [(params.record_types as unknown as string).trim()]
        : null;
  const recordTypes: MemoryRecordType[] = (requestedTypesRaw ?? ['note', 'trajectory']).filter(
    (t): t is MemoryRecordType =>
      typeof t === 'string' && VALID_RECORD_TYPES.has(t as MemoryRecordType)
  );

  const parsedLimit =
    typeof params.limit === 'number'
      ? params.limit
      : typeof (params.limit as unknown) === 'string' &&
          (params.limit as unknown as string).trim() !== ''
        ? Number(params.limit)
        : Number.NaN;
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(Math.trunc(parsedLimit), 1), MAX_SEARCH_LIMIT)
    : DEFAULT_SEARCH_LIMIT;
  const minScore = parseMinScore(params.min_score);
  const cliffRatio = parseScoreCliffRatio(params.score_cliff_ratio);
  const minResults = parseMinResults(params.min_results, limit);
  const maxTokens = parseMaxTokens(params.max_tokens);
  const includeGlobal = params.include_global !== false;
  const includeAncestors = params.include_ancestors !== false;
  const includeChildren = params.include_children === true;
  const userId = cleanOptionalString(params.user_id) ?? cleanOptionalString(params.filters?.user_id);

  const afterIso = normalizeUtcIso(params.after, 'after');
  const beforeIso = normalizeUtcIso(params.before, 'before');
  const asOfIso = normalizeUtcIso(params.as_of, 'as_of');
  const referenceIso = normalizeUtcIso(params.reference_date, 'reference_date');
  const nowMs = referenceIso ? Date.parse(referenceIso) : Date.now();
  const parsedWindow = parseTemporalQueryWindow(q, referenceIso ?? new Date(nowMs).toISOString());
  const temporalWindowMeta = parsedWindow
    ? {
        start: parsedWindow.windowStartIso,
        end: parsedWindow.windowEndIso,
        expressions: parsedWindow.expressions,
      }
    : undefined;

  const hasFileFilter = cleanOptionalString(params.filters?.file_path) !== null;
  const intent = detectQueryKindIntent(q, hasFileFilter);

  const ctx: FilterContext = {
    params,
    queryIntent: intent,
    includeGlobal,
    includeAncestors,
    includeChildren,
    userId,
    afterIso,
    beforeIso,
    asOfIso,
  };

  const queryProjectRaw = cleanOptionalString(params.project_id);
  let queryProjectNorm: string | null = null;
  if (queryProjectRaw && params.scope !== 'global' && params.scope !== 'unknown') {
    const res = normalizeProjectId(queryProjectRaw);
    queryProjectNorm = res.ok ? res.projectId : queryProjectRaw;
  }

  const kindWeights = resolveKindWeights(intent, params.kind_weights);
  const querySignals = parseQuerySignals(q);
  const signalIntent = detectQuerySignalIntent(q);
  const snippetMode: SnippetMode =
    params.snippet_mode === 'condensed' || params.snippet_mode === 'raw'
      ? params.snippet_mode
      : 'query_focused';
  const explicitMaxChars =
    typeof params.max_record_chars === 'number' &&
    Number.isFinite(params.max_record_chars) &&
    params.max_record_chars > 0
      ? Math.max(FIELD_BUDGET_MIN_CHARS, Math.trunc(params.max_record_chars))
      : undefined;
  const includeFullRecord = params.include_full_record === true;
  const expandSessionNeighbors = params.expand_session_neighbors === true;
  const dedupePairs = params.dedupe_pairs === true;

  const safeFtsQuery = buildSafeFtsQuery(q);
  const strictFtsQuery = buildStrictFtsQuery(q);

  return {
    params,
    q,
    recordTypes,
    limit,
    minScore,
    cliffRatio,
    minResults,
    maxTokens,
    includeGlobal,
    includeAncestors,
    includeChildren,
    userId,
    nowMs,
    parsedWindow,
    temporalWindowMeta,
    intent,
    ctx,
    safeFtsQuery,
    strictFtsQuery,
    queryProjectNorm,
    kindWeights,
    querySignals,
    signalIntent,
    snippetMode,
    explicitMaxChars,
    includeFullRecord,
    expandSessionNeighbors,
    dedupePairs,
  };
}

function addCandidateDoc(candidateMap: Map<string, CandidateDoc>, doc: CandidateDoc): void {
  const key = docKey(doc.record_type, doc.id);
  const existing = candidateMap.get(key);
  if (!existing) {
    candidateMap.set(key, doc);
  } else {
    if (doc.bm25Score !== undefined && (existing.bm25Score ?? 0) < doc.bm25Score) {
      existing.bm25Score = doc.bm25Score;
    }
    if (
      doc.temporalRecallScore !== undefined &&
      (existing.temporalRecallScore ?? 0) < doc.temporalRecallScore
    ) {
      existing.temporalRecallScore = doc.temporalRecallScore;
    }
  }
}

function gatherFtsCandidates(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  candidateMap: Map<string, CandidateDoc>
): void {
  if (!parsed.safeFtsQuery) return;
  const ftsLimit = Math.max(parsed.limit * FTS_CANDIDATE_LIMIT_MULT, FTS_MIN_CANDIDATE_LIMIT);
  for (const recordType of parsed.recordTypes) {
    for (const doc of queryTypeFts(
      db,
      recordType,
      parsed.ctx,
      parsed.safeFtsQuery,
      parsed.strictFtsQuery,
      ftsLimit
    )) {
      addCandidateDoc(candidateMap, doc);
    }
  }
}

function gatherTemporalCandidates(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  candidateMap: Map<string, CandidateDoc>
): void {
  if (!parsed.parsedWindow) return;
  for (const doc of queryTemporalWindowCandidates(
    db,
    parsed.recordTypes,
    parsed.ctx,
    parsed.parsedWindow
  )) {
    addCandidateDoc(candidateMap, doc);
  }
}

interface StartedDenseEmbed {
  promise: Promise<DenseEmbedStepResult>;
  asyncPending: boolean;
}

function startDenseQueryEmbedding(
  parsed: ParsedSearchQuery,
  timings: SearchStageTimingsMs
): StartedDenseEmbed {
  const tEmbed = performance.now();
  const recipe = resolveEmbedderRecipe();
  const verification = verifyOrCreateStoreMeta();
  const isMismatch = !verification.match && recipe.embed_tier !== 'none';
  const qdrantAlias = verification.meta?.qdrant_alias || 'brain';

  if (recipe.embed_tier === 'none') {
    timings.embed = roundMs(performance.now() - tEmbed);
    return {
      promise: Promise.resolve({
        mode: 'bm25',
        degradedMessage: undefined,
        queryVec: [],
        qdrantAlias,
      }),
      asyncPending: false,
    };
  }
  if (isMismatch) {
    timings.embed = roundMs(performance.now() - tEmbed);
    return {
      promise: Promise.resolve({
        mode: 'bm25',
        degradedMessage: verification.mismatchReason,
        queryVec: [],
        qdrantAlias,
      }),
      asyncPending: false,
    };
  }

  const promise = (async (): Promise<DenseEmbedStepResult> => {
    try {
      const queryVec = await embedQuery(parsed.q);
      timings.embed = roundMs(performance.now() - tEmbed);
      return {
        mode: 'hybrid',
        degradedMessage: undefined,
        queryVec: queryVec ?? [],
        qdrantAlias,
      };
    } catch (err) {
      timings.embed = roundMs(performance.now() - tEmbed);
      logger.warn(
        { error: err instanceof Error ? err.message : String(err) },
        'dense query embedding failed, falling back to BM25'
      );
      return { mode: 'bm25', degradedMessage: undefined, queryVec: [], qdrantAlias };
    }
  })();

  return { promise, asyncPending: true };
}

async function queryQdrantDenseHits(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  queryVec: number[],
  alias: string,
  limitOverride?: number
): Promise<QdrantSearchHit[]> {
  const qdrant = getQdrantClient();
  if (!qdrant) return [];

  let childProjectIds: string[] | undefined;
  const rawChildProject = cleanOptionalString(parsed.params.project_id);
  if (parsed.includeChildren && rawChildProject) {
    const normRes = normalizeProjectId(rawChildProject);
    const norm = normRes.ok ? normRes.projectId : rawChildProject;
    childProjectIds = collectChildProjectIds(db, norm);
  }
  const filter = buildQdrantFilter(
    parsed.params,
    parsed.recordTypes,
    parsed.includeGlobal,
    childProjectIds
  );
  return qdrant.search(alias, {
    vector: queryVec,
    limit:
      limitOverride ??
      Math.max(
        parsed.limit * QDRANT_DEFAULT_LIMIT_MULT,
        QDRANT_DEFAULT_MIN_LIMIT
      ),
    with_payload: [...QDRANT_SEARCH_PAYLOAD_FIELDS],
    ...(filter ? { filter } : {}),
  });
}

function hydrateQdrantDenseHits(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  searchRes: QdrantSearchHit[],
  denseScoresMap: Map<string, number>,
  winningChunks: Map<string, WinningChunkMeta>,
  candidateMap: Map<string, CandidateDoc>
): void {
  const missingByType = new Map<MemoryRecordType, Set<string>>();

  for (const pt of searchRes) {
    const ptId =
      typeof pt.payload?.record_id === 'string' ? pt.payload.record_id : String(pt.id);
    const ptType =
      typeof pt.payload?.record_type === 'string'
        ? pt.payload.record_type
        : typeof pt.payload?.grain === 'string'
          ? pt.payload.grain
          : undefined;

    const typesForPt: MemoryRecordType[] =
      ptType && VALID_RECORD_TYPES.has(ptType as MemoryRecordType)
        ? [ptType as MemoryRecordType]
        : parsed.recordTypes;

    const ptScore =
      typeof pt.score === 'number' && Number.isFinite(pt.score) ? pt.score : undefined;

    for (const rType of typesForPt) {
      const key = docKey(rType, ptId);
      if (ptScore !== undefined) {
        const prevScore = denseScoresMap.get(key);
        if (prevScore === undefined || ptScore > prevScore) {
          denseScoresMap.set(key, ptScore);
          const chunkStart =
            typeof pt.payload?.chunk_start === 'number' &&
            Number.isFinite(pt.payload.chunk_start)
              ? Math.trunc(pt.payload.chunk_start)
              : undefined;
          const chunkEnd =
            typeof pt.payload?.chunk_end === 'number' &&
            Number.isFinite(pt.payload.chunk_end)
              ? Math.trunc(pt.payload.chunk_end)
              : undefined;
          const chunkText =
            typeof pt.payload?.text === 'string' ? pt.payload.text : undefined;
          winningChunks.set(key, {
            score: ptScore,
            start: chunkStart,
            end: chunkEnd,
            text: chunkText,
          });
        }
      }
      if (parsed.recordTypes.includes(rType) && !candidateMap.has(key)) {
        let idSet = missingByType.get(rType);
        if (!idSet) {
          idSet = new Set<string>();
          missingByType.set(rType, idSet);
        }
        idSet.add(ptId);
      }
    }
  }

  for (const [rType, idSet] of missingByType.entries()) {
    for (const doc of queryTypeByIds(db, rType, parsed.ctx, Array.from(idSet))) {
      addCandidateDoc(candidateMap, doc);
    }
  }
}

function gatherDenseFallbackCandidates(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  candidateMap: Map<string, CandidateDoc>
): void {
  for (const recordType of parsed.recordTypes) {
    for (const doc of queryTypeEmbeddedScan(
      db,
      recordType,
      parsed.ctx,
      EMBEDDED_SCAN_LIMIT
    )) {
      addCandidateDoc(candidateMap, doc);
    }
  }
}

async function gatherDenseCandidates(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  embedPromise: Promise<DenseEmbedStepResult>,
  candidateMap: Map<string, CandidateDoc>,
  timings: SearchStageTimingsMs
): Promise<{
  mode: 'hybrid' | 'bm25';
  degradedMessage: string | undefined;
  queryVec: number[];
  qdrantAlias: string;
  denseScoresMap: Map<string, number>;
  winningChunks: Map<string, WinningChunkMeta>;
}> {
  const denseScoresMap = new Map<string, number>();
  const winningChunks = new Map<string, WinningChunkMeta>();

  let { mode, degradedMessage, queryVec, qdrantAlias } = await embedPromise;

  if (mode === 'hybrid' && queryVec.length > 0) {
    let qdrantReturnedHits = false;
    let searchRes: QdrantSearchHit[] = [];

    const tQdrant = performance.now();
    try {
      searchRes = await queryQdrantDenseHits(db, parsed, queryVec, qdrantAlias);
    } catch (err) {
      logger.warn(
        { error: err instanceof Error ? err.message : String(err) },
        'Qdrant dense search failed, falling back to SQLite dense scan'
      );
      searchRes = [];
    }
    timings.qdrant = roundMs(performance.now() - tQdrant);

    if (searchRes.length > 0) {
      qdrantReturnedHits = true;
      const tHydrate = performance.now();
      try {
        hydrateQdrantDenseHits(
          db,
          parsed,
          searchRes,
          denseScoresMap,
          winningChunks,
          candidateMap
        );
      } catch (err) {
        logger.warn(
          { error: err instanceof Error ? err.message : String(err) },
          'Qdrant dense hit hydration failed, falling back to SQLite dense scan'
        );
        qdrantReturnedHits = false;
      }
      timings.dense_hydrate = roundMs(performance.now() - tHydrate);
    }

    if (!qdrantReturnedHits) {
      const tFallback = performance.now();
      try {
        gatherDenseFallbackCandidates(db, parsed, candidateMap);
      } catch (err) {
        logger.warn(
          { error: err instanceof Error ? err.message : String(err) },
          'SQLite dense fallback scan failed, falling back to BM25'
        );
        mode = 'bm25';
      }
      timings.dense_fallback = roundMs(performance.now() - tFallback);
    }
  }

  return { mode, degradedMessage, queryVec, qdrantAlias, denseScoresMap, winningChunks };
}

function gatherEntityGraphCandidates(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  candidateMap: Map<string, CandidateDoc>
): void {
  const entitySeeds = findEntitySeeds(
    db,
    parsed.ctx,
    parsed.safeFtsQuery,
    parsed.strictFtsQuery
  );
  pruneStopEntitySeeds(db, parsed.ctx, entitySeeds);
  if (entitySeeds.size === 0) return;

  // Build one parameterized per-seed query that joins to each requested record type's table
  // and applies full scope/user/type/time predicates (buildWhereForType) BEFORE LIMIT so
  // out-of-scope or out-of-window edges can never starve the querying project's cap.
  const typeBranches: string[] = [];
  const typeBranchParams: unknown[] = [];
  for (const rType of parsed.recordTypes) {
    const spec = RECORD_SPECS[rType];
    if (!spec) continue;
    const built = buildWhereForType(spec, parsed.ctx);
    if (built.impossible) continue;
    const edgeTypeCond =
      rType === 'note'
        ? "re.neighbor_type IN ('note', 'lesson')"
        : `re.neighbor_type = '${rType}'`;
    typeBranches.push(
      `SELECT '${rType}' AS record_type, re.neighbor_id, re.created_at, re.edge_rowid
       FROM raw_edges re
       JOIN ${spec.table} ${spec.alias} ON ${spec.alias}.id = re.neighbor_id
       WHERE ${edgeTypeCond} AND ${built.conditions.join(' AND ')}`
    );
    typeBranchParams.push(...built.queryParams);
  }
  if (typeBranches.length === 0) return;

  const edgesPerSeedStmt = db.prepare(
    `
    WITH raw_edges AS (
      SELECT target_type AS neighbor_type, target_id AS neighbor_id, created_at, rowid AS edge_rowid
      FROM entity_edges
      WHERE source_id = ? AND target_id != source_id
      UNION ALL
      SELECT source_type AS neighbor_type, source_id AS neighbor_id, created_at, rowid AS edge_rowid
      FROM entity_edges
      WHERE target_id = ? AND source_id != target_id
    )
    SELECT record_type, neighbor_id
    FROM (
      ${typeBranches.join('\n      UNION ALL\n      ')}
    )
    ORDER BY created_at DESC, edge_rowid DESC
    LIMIT ?
    `
  );

  const linksByDocKey = new Map<string, Map<string, EntitySeed>>();
  const missingByType = new Map<MemoryRecordType, Set<string>>();

  for (const [seedId, seed] of entitySeeds.entries()) {
    const seedNeighbors = edgesPerSeedStmt.all(
      seedId,
      seedId,
      ...typeBranchParams,
      MAX_ENTITY_EDGES_PER_SEED
    ) as Array<{ record_type: MemoryRecordType; neighbor_id: string }>;

    for (const row of seedNeighbors) {
      const targetType = row.record_type;
      const targetId = row.neighbor_id;
      const key = docKey(targetType, targetId);
      let linkedSeeds = linksByDocKey.get(key);
      if (!linkedSeeds) {
        linkedSeeds = new Map();
        linksByDocKey.set(key, linkedSeeds);
      }
      linkedSeeds.set(seedId, seed);

      if (!candidateMap.has(key)) {
        let missing = missingByType.get(targetType);
        if (!missing) {
          missing = new Set();
          missingByType.set(targetType, missing);
        }
        missing.add(targetId);
      }
    }
  }

  for (const [rType, idSet] of missingByType.entries()) {
    for (const doc of queryTypeByIds(db, rType, parsed.ctx, Array.from(idSet))) {
      addCandidateDoc(candidateMap, doc);
    }
  }

  const linkedCandidates: Array<{ cand: CandidateDoc; linkedSeeds: Map<string, EntitySeed> }> = [];
  let maxLinkedBm25 = 0;
  for (const [key, linkedSeeds] of linksByDocKey.entries()) {
    const cand = candidateMap.get(key);
    if (!cand) continue;
    linkedCandidates.push({ cand, linkedSeeds });
    if ((cand.bm25Score ?? 0) > maxLinkedBm25) {
      maxLinkedBm25 = cand.bm25Score!;
    }
  }

  for (const { cand, linkedSeeds } of linkedCandidates) {
    const weighted = Array.from(linkedSeeds.values())
      .map((seed) => {
        const rarityWeight = 1 / Math.log2(2 + Math.max(1, seed.degree ?? 1));
        return {
          entityName: seed.entityName,
          effectiveScore: seed.entityScore * rarityWeight,
        };
      })
      .sort((a, b) => b.effectiveScore - a.effectiveScore);

    if (weighted.length > 0) {
      const rawEntityScore =
        weighted[0].effectiveScore +
        ENTITY_EXTRA_MATCH_WEIGHT *
          weighted.slice(1).reduce((s, x) => s + x.effectiveScore, 0);
      const bm25Norm =
        maxLinkedBm25 > 0 && (cand.bm25Score ?? 0) > 0 ? cand.bm25Score! / maxLinkedBm25 : 0;
      const createdMs = getCandidateCreatedMs(cand);
      const recency =
        createdMs !== null
          ? 1 / (1 + Math.max(0, (parsed.nowMs - createdMs) / 86_400_000) / ENTITY_RECENCY_HALF_LIFE_DAYS)
          : 0;
      const tieBreakMult =
        1 +
        ENTITY_BM25_TIEBREAK_WEIGHT * bm25Norm +
        ENTITY_RECENCY_TIEBREAK_WEIGHT * recency;
      cand.entityLinkScore = rawEntityScore * tieBreakMult;
      cand.matchedEntities = Array.from(new Set(weighted.map((s) => s.entityName)));
    } else {
      cand.entityLinkScore = undefined;
      cand.matchedEntities = undefined;
    }
  }
}

/**
 * Additive query-side reader for narrow deterministic `replaced_by` edges.
 * Selects top observation seeds via dense+BM25+entity RRF, joins in-scope target
 * observations via `buildWhereForType` before capping at `REPLACEMENT_MAX_PROMOTED`,
 * prioritizes by source seed rank, and records `replacementSeedRank` without hiding
 * the original observation.
 */
function gatherReplacementCandidates(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  denseScoresMap: Map<string, number>,
  candidateMap: Map<string, CandidateDoc>
): void {
  if (!parsed.recordTypes.includes('observation') || candidateMap.size === 0) {
    return;
  }
  const obsSpec = RECORD_SPECS.observation;
  const obsBuilt = buildWhereForType(obsSpec, parsed.ctx);
  if (obsBuilt.impossible) return;

  const obsDocs: CandidateDoc[] = [];
  for (const cand of candidateMap.values()) {
    if (cand.record_type === 'observation') {
      obsDocs.push(cand);
    }
  }
  if (obsDocs.length === 0) return;

  // Rank observation seeds using symmetric dense + BM25 + entity RRF
  const denseRank = assignCompetitionRanks(
    obsDocs.filter((c) => (denseScoresMap.get(docKey('observation', c.id)) ?? 0) > 0),
    (c) => c.id,
    (c) => denseScoresMap.get(docKey('observation', c.id)) ?? 0
  );
  const bm25Rank = assignCompetitionRanks(
    obsDocs.filter((c) => (c.bm25Score ?? 0) > 0),
    (c) => c.id,
    (c) => c.bm25Score ?? 0
  );
  const entRank = assignAverageRanks(
    obsDocs.filter((c) => (c.entityLinkScore ?? 0) > 0),
    (c) => c.id,
    (c) => c.entityLinkScore ?? 0
  );

  const scoredSeeds: Array<{ id: string; rrf: number }> = [];
  for (const c of obsDocs) {
    const rD = denseRank.get(c.id);
    const rB = bm25Rank.get(c.id);
    const rE = entRank.get(c.id);
    const rrf =
      (rD !== undefined ? 1 / (RRF_K + rD) : 0) +
      (rB !== undefined ? 1 / (RRF_K + rB) : 0) +
      (rE !== undefined ? 1 / (RRF_K + rE) : 0);
    if (rrf > 0) {
      scoredSeeds.push({ id: c.id, rrf });
    }
  }
  if (scoredSeeds.length === 0) return;

  scoredSeeds.sort((a, b) => b.rrf - a.rrf);
  const topSeeds = scoredSeeds.slice(0, REPLACEMENT_SEED_LIMIT);
  const seedRankById = new Map<string, number>();
  const seedIds: string[] = [];
  for (let i = 0; i < topSeeds.length; i++) {
    seedRankById.set(topSeeds[i].id, i + 1);
    seedIds.push(topSeeds[i].id);
  }

  // Filter target observations by full query scope/user/time predicates and order by
  // source seed rank in SQL BEFORE LIMIT so lower-ranked seeds can never evict seed #1.
  const placeholders = seedIds.map(() => '?').join(',');
  const seedRankCase = seedIds.map(() => 'WHEN ? THEN ?').join(' ');
  const seedRankCaseParams: unknown[] = [];
  for (let i = 0; i < seedIds.length; i++) {
    seedRankCaseParams.push(seedIds[i], i + 1);
  }
  const edges = db
    .prepare(
      `
      SELECT ee.source_id, ee.target_id, ee.created_at, ee.rowid AS edge_rowid
      FROM entity_edges ee
      JOIN observations o ON o.id = ee.target_id
      WHERE ee.source_type = 'observation'
        AND ee.target_type = 'observation'
        AND ee.relation = 'replaced_by'
        AND ee.source_id IN (${placeholders})
        AND ee.target_id != ee.source_id
        AND ${obsBuilt.conditions.join(' AND ')}
      ORDER BY CASE ee.source_id ${seedRankCase} ELSE ${REPLACEMENT_SEED_LIMIT + 1} END ASC,
               ee.created_at DESC,
               ee.rowid DESC
      LIMIT ?
      `
    )
    .all(
      ...seedIds,
      ...obsBuilt.queryParams,
      ...seedRankCaseParams,
      REPLACEMENT_EDGE_FETCH_LIMIT
    ) as Array<{
    source_id: string;
    target_id: string;
    created_at: number;
    edge_rowid: number;
  }>;

  if (edges.length === 0) return;

  const bestSeedRankByTarget = new Map<string, number>();
  const missingTargetIds: string[] = [];
  for (const edge of edges) {
    const sourceRank = seedRankById.get(edge.source_id) ?? REPLACEMENT_SEED_LIMIT;
    const prev = bestSeedRankByTarget.get(edge.target_id);
    if (prev === undefined) {
      if (bestSeedRankByTarget.size >= REPLACEMENT_MAX_PROMOTED) continue;
      bestSeedRankByTarget.set(edge.target_id, sourceRank);
    } else if (sourceRank < prev) {
      bestSeedRankByTarget.set(edge.target_id, sourceRank);
    }
    const key = docKey('observation', edge.target_id);
    if (!candidateMap.has(key) && !missingTargetIds.includes(edge.target_id)) {
      missingTargetIds.push(edge.target_id);
    }
  }

  if (missingTargetIds.length > 0) {
    for (const doc of queryTypeByIds(db, 'observation', parsed.ctx, missingTargetIds)) {
      addCandidateDoc(candidateMap, doc);
    }
  }

  for (const [targetId, seedRank] of bestSeedRankByTarget.entries()) {
    const cand = candidateMap.get(docKey('observation', targetId));
    if (!cand) continue;
    cand.replacementSeedRank =
      cand.replacementSeedRank !== undefined
        ? Math.min(cand.replacementSeedRank, seedRank)
        : seedRank;
  }
}

/**
 * Stage 2: Gather candidates from FTS5 BM25, temporal window, dense vector (Qdrant/SQLite), and entity graph.
 */
async function gatherSearchCandidates(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  timings: SearchStageTimingsMs
): Promise<GatheredCandidates> {
  const candidateMap = new Map<string, CandidateDoc>();

  // Kick off dense query embedding before synchronous SQLite FTS5 + temporal queries
  // so remote/GPU/ONNX I/O overlaps with local SQLite execution.
  const { promise: embedPromise, asyncPending } = startDenseQueryEmbedding(parsed, timings);

  if (asyncPending) {
    // Yield once so internal microtasks/fetch setup inside embedQuery actually
    // dispatch the HTTP request onto the socket before synchronous SQLite blocks
    // the event loop. Skipped when BM25-only or store_meta mismatch short-circuits.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  try {
    // Signal 1: Two-tier SQLite FTS5 BM25 retrieval across all requested record types
    const tFts = performance.now();
    gatherFtsCandidates(db, parsed, candidateMap);
    timings.fts = roundMs(performance.now() - tFts);

    // Signal 1b: Auxiliary Temporal Window Recall (when query expresses a temporal window)
    const tTemporal = performance.now();
    gatherTemporalCandidates(db, parsed, candidateMap);
    timings.temporal = roundMs(performance.now() - tTemporal);
  } catch (err) {
    embedPromise.catch(() => {});
    throw err;
  }

  // Signal 2: Dense vector retrieval (Qdrant + bounded SQLite scan fallback)
  const { mode, degradedMessage, queryVec, qdrantAlias, denseScoresMap, winningChunks } =
    await gatherDenseCandidates(db, parsed, embedPromise, candidateMap, timings);

  // Signal 3: Entity-Graph 1-hop discovery & boosting (+ additive replaced_by reader)
  const tEntity = performance.now();
  gatherEntityGraphCandidates(db, parsed, candidateMap);
  gatherReplacementCandidates(db, parsed, denseScoresMap, candidateMap);
  timings.entity_graph = roundMs(performance.now() - tEntity);

  return {
    candidates: Array.from(candidateMap.values()),
    mode,
    degradedMessage,
    queryVec,
    qdrantAlias,
    denseScoresMap,
    winningChunks,
  };
}

/**
 * Stage 2a (A7): Multi-clause / multi-entity query decomposition fan-out.
 * Immediate no-op for single-clause queries (0 extra SQLite / embed / Qdrant calls).
 * For clear multi-clause or multi-entity queries (2..3 sub-queries), runs lightweight
 * FTS5 and (when in hybrid mode with Qdrant) parallel dense retrieval, merging into
 * `gathered` via `max(existing, subScore * SUBQUERY_SCORE_WEIGHT)` so both halves
 * enter RRF fusion and the cross-encoder reranker pool.
 */
async function gatherSubQueryCandidates(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  gathered: GatheredCandidates,
  timings: SearchStageTimingsMs
): Promise<void> {
  const subQueries = decomposeQuery(parsed.q);
  if (subQueries.length === 0) return;

  const candidateMap = new Map<string, CandidateDoc>();
  for (const c of gathered.candidates) {
    candidateMap.set(docKey(c.record_type, c.id), c);
  }

  const qdrant = gathered.mode === 'hybrid' ? getQdrantClient() : null;
  let subEmbedPromise: Promise<Array<number[] | null>> | null = null;
  let tSubEmbed = 0;

  if (qdrant) {
    tSubEmbed = performance.now();
    subEmbedPromise = Promise.all(
      subQueries.map(async (sq) => {
        try {
          const vec = await embedQuery(sq);
          return vec && vec.length > 0 ? vec : null;
        } catch (err) {
          logger.warn(
            { subQuery: sq, error: err instanceof Error ? err.message : String(err) },
            'sub-query dense embedding failed, skipping dense fan-out for sub-query'
          );
          return null;
        }
      })
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  try {
    const tSubFts = performance.now();
    const subFtsLimit = Math.min(
      Math.max(parsed.limit * SUBQUERY_FTS_LIMIT_MULT, SUBQUERY_FTS_MIN_LIMIT),
      SUBQUERY_FTS_MAX_LIMIT
    );
    for (const sq of subQueries) {
      const sqSafeFts = buildSafeFtsQuery(sq);
      if (!sqSafeFts) continue;
      const sqStrictFts = buildStrictFtsQuery(sq);
      for (const recordType of parsed.recordTypes) {
        for (const doc of queryTypeFts(
          db,
          recordType,
          parsed.ctx,
          sqSafeFts,
          sqStrictFts,
          subFtsLimit
        )) {
          if (doc.bm25Score !== undefined) {
            doc.bm25Score = doc.bm25Score * SUBQUERY_SCORE_WEIGHT;
          }
          addCandidateDoc(candidateMap, doc);
        }
      }
    }
    timings.fts = roundMs(timings.fts + (performance.now() - tSubFts));
  } catch (err) {
    subEmbedPromise?.catch(() => {});
    throw err;
  }

  if (subEmbedPromise) {
    const subVecs = await subEmbedPromise;
    timings.embed = roundMs(timings.embed + (performance.now() - tSubEmbed));

    const validVecs = subVecs.filter((v): v is number[] => Array.isArray(v) && v.length > 0);
    if (validVecs.length > 0) {
      const subDenseLimit = Math.min(
        Math.max(parsed.limit * SUBQUERY_DENSE_LIMIT_MULT, SUBQUERY_DENSE_MIN_LIMIT),
        SUBQUERY_DENSE_MAX_LIMIT
      );
      const tSubQdrant = performance.now();
      const hitBatches = await Promise.all(
        validVecs.map(async (vec) => {
          try {
            return await queryQdrantDenseHits(
              db,
              parsed,
              vec,
              gathered.qdrantAlias,
              subDenseLimit
            );
          } catch (err) {
            logger.warn(
              { error: err instanceof Error ? err.message : String(err) },
              'sub-query Qdrant dense search failed, continuing fail-open'
            );
            return [] as QdrantSearchHit[];
          }
        })
      );
      timings.qdrant = roundMs(timings.qdrant + (performance.now() - tSubQdrant));

      const scaledHits: QdrantSearchHit[] = [];
      for (const batch of hitBatches) {
        for (const pt of batch) {
          scaledHits.push({
            ...pt,
            score:
              typeof pt.score === 'number' && Number.isFinite(pt.score)
                ? pt.score * SUBQUERY_SCORE_WEIGHT
                : pt.score,
          });
        }
      }

      if (scaledHits.length > 0) {
        const tSubHydrate = performance.now();
        try {
          hydrateQdrantDenseHits(
            db,
            parsed,
            scaledHits,
            gathered.denseScoresMap,
            gathered.winningChunks,
            candidateMap
          );
        } catch (err) {
          logger.warn(
            { error: err instanceof Error ? err.message : String(err) },
            'sub-query Qdrant dense hydration failed, continuing fail-open'
          );
        }
        timings.dense_hydrate = roundMs(timings.dense_hydrate + (performance.now() - tSubHydrate));
      }
    }
  }

  gathered.candidates = Array.from(candidateMap.values());
}

/**
 * Stage 2b (opt-in): Expand top-K observation seeds to ±3-turn sibling observations
 * in the same (scope, project_id, session_id). Respects user_id and observation filters
 * (never filters on agent_id per Rule 7), boosts already-gathered siblings in place,
 * and promotes new siblings passing lexical, dense, or ±2 adjacent proximity gates.
 */
function expandSessionNeighborCandidates(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  gathered: GatheredCandidates
): void {
  if (!parsed.expandSessionNeighbors || !parsed.recordTypes.includes('observation')) {
    return;
  }

  const obsSpec = RECORD_SPECS.observation;
  const extra = obsSpec.buildExtraConditions(parsed.ctx);
  if (extra.impossible) return;

  const existingByKey = new Map<string, CandidateDoc>();
  for (const c of gathered.candidates) {
    existingByKey.set(docKey(c.record_type, c.id), c);
  }

  // Pick top-K observation seeds with valid session_id and turn_index
  const seeds = gathered.candidates
    .filter(
      (c) =>
        c.record_type === 'observation' &&
        typeof c.record.session_id === 'string' &&
        c.record.session_id.trim() !== '' &&
        typeof c.record.turn_index === 'number' &&
        Number.isFinite(c.record.turn_index)
    )
    .map((c) => {
      const key = docKey(c.record_type, c.id);
      const dense = gathered.denseScoresMap.get(key) ?? 0;
      const bm25 = c.bm25Score ?? 0;
      const entity = c.entityLinkScore ?? 0;
      const temporal = c.temporalRecallScore ?? 0;
      const strength =
        (dense > 0 ? dense : 0) +
        (bm25 > 0 ? bm25 / (1 + bm25) : 0) +
        (entity > 0 ? SESSION_NEIGHBOR_SEED_AUX_WEIGHT : 0) +
        (temporal > 0 ? SESSION_NEIGHBOR_SEED_AUX_WEIGHT : 0);
      return { doc: c, strength };
    })
    .sort((a, b) => b.strength - a.strength)
    .slice(0, SESSION_NEIGHBOR_SEED_LIMIT);

  if (seeds.length === 0) return;

  const seedKeySet = new Set<string>(
    seeds.map(({ doc }) => docKey(doc.record_type, doc.id))
  );

  // Group seeds by (scope, project_id, session_id) and merge overlapping ±radius ranges
  interface SessionSeed {
    turn: number;
    rank: number;
  }
  interface SessionGroup {
    scope: string;
    projectId: string | null;
    sessionId: string;
    seeds: SessionSeed[];
  }
  const groups = new Map<string, SessionGroup>();
  for (let rank = 0; rank < seeds.length; rank++) {
    const { doc } = seeds[rank];
    const scope = String(doc.record.scope);
    const projectId =
      typeof doc.record.project_id === 'string' ? doc.record.project_id : null;
    const sessionId = String(doc.record.session_id);
    const turnIndex = Math.trunc(doc.record.turn_index);
    const groupKey = `${scope}\u0000${projectId ?? ''}\u0000${sessionId}`;
    let grp = groups.get(groupKey);
    if (!grp) {
      grp = { scope, projectId, sessionId, seeds: [] };
      groups.set(groupKey, grp);
    }
    grp.seeds.push({ turn: turnIndex, rank });
  }

  // Build shared filter tail (user_id, temporal bounds, observation filters; never agent_id)
  const tailConditions: string[] = [];
  const tailParams: unknown[] = [];
  if (parsed.userId) {
    tailConditions.push('o.user_id = ?');
    tailParams.push(parsed.userId);
  }
  if (parsed.ctx.afterIso) {
    tailConditions.push(`${obsSpec.temporalExpr('o')} >= ?`);
    tailParams.push(parsed.ctx.afterIso);
  }
  if (parsed.ctx.beforeIso) {
    tailConditions.push(`${obsSpec.temporalExpr('o')} <= ?`);
    tailParams.push(parsed.ctx.beforeIso);
  }
  tailConditions.push(...extra.conditions);
  tailParams.push(...extra.queryParams);
  const tailSql = tailConditions.length > 0 ? ` AND ${tailConditions.join(' AND ')}` : '';

  // Query content tokens via canonical textTokens.ts helpers
  const rawQueryTokens = extractNormalizedTokens(parsed.q);
  const filteredQueryTokens = rawQueryTokens.filter(
    (t) => t.length >= 2 && !FTS_STOPWORDS.has(t)
  );
  const queryTokens = Array.from(
    new Set(filteredQueryTokens.length > 0 ? filteredQueryTokens : rawQueryTokens)
  );

  const queryNorm =
    gathered.mode === 'hybrid' && gathered.queryVec.length > 0
      ? vectorNorm(gathered.queryVec)
      : undefined;

  const seenSiblingKeys = new Set<string>();
  const promoted: CandidateDoc[] = [];

  for (const grp of groups.values()) {
    const intervals = grp.seeds
      .map((s) => [Math.max(0, s.turn - SESSION_NEIGHBOR_TURN_RADIUS), s.turn + SESSION_NEIGHBOR_TURN_RADIUS] as [number, number])
      .sort((a, b) => a[0] - b[0]);

    const merged: Array<[number, number]> = [];
    for (const [lo, hi] of intervals) {
      const prev = merged[merged.length - 1];
      if (!prev || lo > prev[1] + 1) {
        merged.push([lo, hi]);
      } else if (hi > prev[1]) {
        prev[1] = hi;
      }
    }

    const existingSiblings: CandidateDoc[] = [];
    const fetchedNewRows: any[] = [];
    for (const [lo, hi] of merged) {
      const sql =
        grp.projectId !== null
          ? `SELECT o.* FROM observations o WHERE o.scope = ? AND o.project_id = ? AND o.session_id = ? AND o.turn_index BETWEEN ? AND ?${tailSql}`
          : `SELECT o.* FROM observations o WHERE o.scope = ? AND o.project_id IS NULL AND o.session_id = ? AND o.turn_index BETWEEN ? AND ?${tailSql}`;
      const bindParams =
        grp.projectId !== null
          ? [grp.scope, grp.projectId, grp.sessionId, lo, hi, ...tailParams]
          : [grp.scope, grp.sessionId, lo, hi, ...tailParams];
      const rows = db.prepare(sql).all(...bindParams) as any[];
      for (const r of rows) {
        const key = docKey('observation', r.id);
        if (seedKeySet.has(key) || seenSiblingKeys.has(key)) {
          continue;
        }
        seenSiblingKeys.add(key);
        const existing = existingByKey.get(key);
        if (existing) {
          existingSiblings.push(existing);
        } else {
          fetchedNewRows.push(r);
        }
      }
    }

    if (existingSiblings.length === 0 && fetchedNewRows.length === 0) continue;

    const siblings: CandidateDoc[] =
      fetchedNewRows.length > 0
        ? [...existingSiblings, ...obsSpec.hydrate(db, fetchedNewRows)]
        : existingSiblings;

    for (const sib of siblings) {
      const sibKey = docKey(sib.record_type, sib.id);
      let overlapRatio = 0;
      let matchedCount = 0;
      if (queryTokens.length > 0) {
        const sibTokens = new Set(extractNormalizedTokens(sib.text));
        for (const qTok of queryTokens) {
          if (sibTokens.has(qTok)) {
            matchedCount++;
          }
        }
        overlapRatio = matchedCount / queryTokens.length;
      }

      let denseSim = gathered.denseScoresMap.get(sibKey) ?? 0;
      if (
        denseSim <= 0 &&
        gathered.mode === 'hybrid' &&
        gathered.queryVec.length > 0 &&
        sib.embedding
      ) {
        const vec = deserializeEmbeddingFloat32(sib.embedding);
        if (vec.length === gathered.queryVec.length) {
          denseSim = cosineSimilarity(gathered.queryVec, vec, queryNorm);
          if (denseSim > 0) {
            gathered.denseScoresMap.set(sibKey, denseSim);
          }
        }
      }

      const sibTurn =
        typeof sib.record.turn_index === 'number' && Number.isFinite(sib.record.turn_index)
          ? Math.trunc(sib.record.turn_index)
          : grp.seeds[0].turn;
      let minDist = SESSION_NEIGHBOR_TURN_RADIUS;
      let bestSeedRank = seeds.length;
      for (const { turn: st, rank: sr } of grp.seeds) {
        const d = Math.abs(sibTurn - st);
        if (d <= SESSION_NEIGHBOR_TURN_RADIUS) {
          if (d < minDist) minDist = d;
          if (sr < bestSeedRank) bestSeedRank = sr;
        }
      }

      const passesLexical = matchedCount >= 1 && overlapRatio >= SESSION_NEIGHBOR_MIN_OVERLAP;
      const passesDense = denseSim >= SESSION_NEIGHBOR_MIN_DENSE_SIM;
      const passesAdjacent = minDist <= SESSION_NEIGHBOR_ADJACENT_RADIUS;
      if (!passesLexical && !passesDense && !passesAdjacent) {
        continue;
      }

      const turnProximity = 1 / (1 + SESSION_NEIGHBOR_DIST_DECAY * Math.max(1, minDist));
      const seedRankWeight = 1 / (1 + SESSION_NEIGHBOR_SEED_RANK_DECAY * bestSeedRank);
      const baseRel = Math.max(
        overlapRatio,
        denseSim,
        passesAdjacent ? SESSION_NEIGHBOR_ADJACENT_PRIOR * seedRankWeight : 0
      );
      const score = baseRel * turnProximity;

      const existing = existingByKey.get(sibKey);
      if (existing) {
        existing.sessionNeighborScore = Math.max(existing.sessionNeighborScore ?? 0, score);
      } else {
        sib.sessionNeighborScore = score;
        promoted.push(sib);
      }
    }
  }

  if (promoted.length === 0) return;
  promoted.sort((a, b) => (b.sessionNeighborScore ?? 0) - (a.sessionNeighborScore ?? 0));
  for (const sib of promoted.slice(0, SESSION_NEIGHBOR_MAX_PROMOTED)) {
    gathered.candidates.push(sib);
  }
}

/**
 * Stage 3a: Compute SQLite cosine similarity for any candidate not scored by Qdrant.
 */
function backfillLocalCosineScores(gathered: GatheredCandidates): void {
  const { candidates, mode, queryVec, denseScoresMap } = gathered;
  if (mode !== 'hybrid' || queryVec.length === 0) return;

  let queryNorm: number | undefined;
  for (const c of candidates) {
    const key = docKey(c.record_type, c.id);
    if (!denseScoresMap.has(key) && c.embedding) {
      const vec = deserializeEmbeddingFloat32(c.embedding);
      if (vec.length === queryVec.length) {
        if (queryNorm === undefined) {
          queryNorm = vectorNorm(queryVec);
        }
        denseScoresMap.set(key, cosineSimilarity(queryVec, vec, queryNorm));
      }
    }
  }
}

interface ScoreBreakdownInputs {
  mode: 'hybrid' | 'bm25_only';
  rankDense?: number;
  rankBm25?: number;
  rankEntity?: number;
  rankReplacement?: number;
  rankTemporal?: number;
  rankNeighbor?: number;
  denseScore?: number;
  bm25Score?: number;
  entityLinkScore?: number;
  temporalRecallScore?: number;
  sessionNeighborScore?: number;
  bm25LexicalScale: number;
  denseRrf?: number;
  bm25Rrf?: number;
  entityGraphRrf?: number;
  replacementRrf?: number;
  temporalRrf?: number;
  neighborRrf?: number;
  bm25Norm?: number;
  entityBoost?: number;
  replacementBoost?: number;
  temporalBoost?: number;
  neighborBoost?: number;
  baseScore: number;
  tierMultiplier: number;
  temporalMultiplier: number;
  kindMultiplier: number;
  densityMultiplier: number;
  signalMultiplier: number;
  combinedMultiplier: number;
}

/**
 * Pure assembly helper for opt-in `score_breakdown` diagnostics (REST `debug: true`).
 * Keeps breakdown formatting in one place with zero allocation when disabled.
 */
function buildScoreBreakdown(
  enabled: boolean,
  input: ScoreBreakdownInputs
): SearchScoreBreakdown | undefined {
  if (!enabled) return undefined;
  return {
    mode: input.mode,
    ...(input.rankDense !== undefined ? { rank_dense: input.rankDense } : {}),
    ...(input.rankBm25 !== undefined ? { rank_bm25: input.rankBm25 } : {}),
    ...(input.rankEntity !== undefined ? { rank_entity: input.rankEntity } : {}),
    ...(input.rankReplacement !== undefined ? { rank_replacement: input.rankReplacement } : {}),
    ...(input.rankTemporal !== undefined ? { rank_temporal: input.rankTemporal } : {}),
    ...(input.rankNeighbor !== undefined ? { rank_neighbor: input.rankNeighbor } : {}),
    ...(input.denseScore !== undefined && input.denseScore > 0 ? { dense_score: input.denseScore } : {}),
    ...(input.bm25Score !== undefined && input.bm25Score > 0 ? { bm25_score: input.bm25Score } : {}),
    ...(input.entityLinkScore !== undefined && input.entityLinkScore > 0
      ? { entity_link_score: input.entityLinkScore }
      : {}),
    ...(input.temporalRecallScore !== undefined && input.temporalRecallScore > 0
      ? { temporal_recall_score: input.temporalRecallScore }
      : {}),
    ...(input.sessionNeighborScore !== undefined && input.sessionNeighborScore > 0
      ? { session_neighbor_score: input.sessionNeighborScore }
      : {}),
    ...(input.bm25LexicalScale !== 1.0 ? { bm25_lexical_scale: input.bm25LexicalScale } : {}),
    ...(input.mode === 'hybrid'
      ? {
          ...(input.denseRrf !== undefined ? { dense_rrf: input.denseRrf } : {}),
          ...(input.bm25Rrf !== undefined ? { bm25_rrf: input.bm25Rrf } : {}),
          ...(input.entityGraphRrf !== undefined ? { entity_graph_rrf: input.entityGraphRrf } : {}),
          ...(input.replacementRrf !== undefined ? { replacement_rrf: input.replacementRrf } : {}),
          ...(input.temporalRrf !== undefined ? { temporal_rrf: input.temporalRrf } : {}),
          ...(input.neighborRrf !== undefined ? { neighbor_rrf: input.neighborRrf } : {}),
        }
      : {
          ...(input.bm25Norm !== undefined ? { bm25_norm: input.bm25Norm } : {}),
          ...(input.entityBoost !== undefined ? { entity_boost: input.entityBoost } : {}),
          ...(input.replacementBoost !== undefined ? { replacement_boost: input.replacementBoost } : {}),
          ...(input.temporalBoost !== undefined ? { temporal_boost: input.temporalBoost } : {}),
          ...(input.neighborBoost !== undefined ? { neighbor_boost: input.neighborBoost } : {}),
        }),
    base_score: input.baseScore,
    tier_multiplier: input.tierMultiplier,
    temporal_multiplier: input.temporalMultiplier,
    kind_multiplier: input.kindMultiplier,
    density_multiplier: input.densityMultiplier,
    signal_multiplier: input.signalMultiplier,
    combined_multiplier: input.combinedMultiplier,
    rerank_status: 'skipped',
  };
}

/**
 * Stage 3b: Rank signals independently and fuse via RRF + multipliers.
 */
function fuseAndScoreCandidates(
  parsed: ParsedSearchQuery,
  gathered: GatheredCandidates
): CandidateDoc[] {
  const { candidates, mode, denseScoresMap } = gathered;
  const {
    params,
    parsedWindow,
    nowMs,
    intent,
    queryProjectNorm,
    kindWeights,
    querySignals,
    signalIntent,
  } = parsed;
  const captureDebug = params.debug === true;

  // Score auxiliary temporal recall for candidates inside [windowStart, windowEnd]
  let residualTopicalTokens: string[] = [];
  let residualPhrases: string[] = [];
  let explicitCalendarTokens: string[] = [];
  if (parsedWindow) {
    const residualSignals = parseQuerySignals(parsedWindow.residualQuery);
    residualPhrases = residualSignals.phrases;
    residualTopicalTokens = residualSignals.contentTokens.filter(
      (tok) => !TEMPORAL_RECALL_META_VERBS.has(tok)
    );
    const exprWords = parsedWindow.expressions.join(' ').toLowerCase().match(/[a-z0-9]+/g) ?? [];
    explicitCalendarTokens = Array.from(
      new Set(exprWords.filter((w) => EXPLICIT_CALENDAR_TOKEN_RE.test(w)))
    );

    const hw = Math.max(parsedWindow.halfWidthMs, 1);
    for (const c of candidates) {
      const distMs = getBestTemporalWindowDistanceMs(c, parsedWindow);
      if (distMs !== null && distMs <= hw) {
        const proximity =
          TEMPORAL_RECALL_PROXIMITY_BASE +
          TEMPORAL_RECALL_PROXIMITY_COS * Math.cos((Math.PI / 2) * (distMs / hw));
        let residualOverlap = 0;
        if (residualTopicalTokens.length > 0) {
          const lower = c.text.toLowerCase();
          let matched = 0;
          for (const tok of residualTopicalTokens) {
            if (lower.includes(tok)) matched++;
          }
          residualOverlap = matched / residualTopicalTokens.length;
        }
        c.temporalRecallScore = proximity + TEMPORAL_RECALL_RESIDUAL_WEIGHT * residualOverlap;
      }
    }
  }

  const hasSubstantiveTemporalQueryLexicalMatch = (c: CandidateDoc): boolean => {
    if (!parsedWindow) return true;
    const lower = c.text.toLowerCase();
    for (const phrase of residualPhrases) {
      if (lower.includes(phrase)) return true;
    }
    for (const tok of residualTopicalTokens) {
      if (lower.includes(tok)) return true;
    }
    if (explicitCalendarTokens.length >= 2) {
      let calMatches = 0;
      for (const calTok of explicitCalendarTokens) {
        if (lower.includes(calTok)) calMatches++;
      }
      if (calMatches >= 2) return true;
    }
    return false;
  };

  // Rank each signal independently (competition ranking prevents arbitrary tie skew)
  const bm25Matched = candidates.filter((c) => (c.bm25Score ?? 0) > 0);
  const bm25RankMap = assignCompetitionRanks(
    bm25Matched,
    (c) => docKey(c.record_type, c.id),
    (c) => c.bm25Score ?? 0
  );

  const denseRankMap =
    mode === 'hybrid'
      ? assignCompetitionRanks(
          candidates.filter((c) => (denseScoresMap.get(docKey(c.record_type, c.id)) ?? 0) > 0),
          (c) => docKey(c.record_type, c.id),
          (c) => denseScoresMap.get(docKey(c.record_type, c.id)) ?? 0
        )
      : new Map<string, number>();

  // Use average (midrank) ranking for entity links so any remaining ties across a
  // single seed do not all receive an inflated rank-1 RRF bonus.
  const entityRankMap = assignAverageRanks(
    candidates.filter((c) => (c.entityLinkScore ?? 0) > 0),
    (c) => docKey(c.record_type, c.id),
    (c) => c.entityLinkScore ?? 0
  );

  const temporalRankMap = parsedWindow
    ? assignCompetitionRanks(
        candidates.filter((c) => (c.temporalRecallScore ?? 0) > 0),
        (c) => docKey(c.record_type, c.id),
        (c) => c.temporalRecallScore ?? 0
      )
    : new Map<string, number>();

  const neighborRankMap = parsed.expandSessionNeighbors
    ? assignCompetitionRanks(
        candidates.filter((c) => (c.sessionNeighborScore ?? 0) > 0),
        (c) => docKey(c.record_type, c.id),
        (c) => c.sessionNeighborScore ?? 0
      )
    : new Map<string, number>();

  const maxBm25 = bm25Matched.reduce((m, c) => Math.max(m, c.bm25Score ?? 0), 0);

  for (const c of candidates) {
    const key = docKey(c.record_type, c.id);
    const rankDense = denseRankMap.get(key);
    const rankBm25 = bm25RankMap.get(key);
    const rankEntity = entityRankMap.get(key);
    const rankReplacement = c.replacementSeedRank;
    const rankTemporal = temporalRankMap.get(key);
    const rankNeighbor = neighborRankMap.get(key);
    const bm25LexicalScale =
      rankBm25 !== undefined && parsedWindow && !hasSubstantiveTemporalQueryLexicalMatch(c)
        ? TEMPORAL_WEAK_LEXICAL_BM25_SCALE
        : 1.0;

    let baseScore = 0;
    let denseRrf: number | undefined;
    let bm25Rrf: number | undefined;
    let entityGraphRrf: number | undefined;
    let replacementRrf: number | undefined;
    let temporalRrf: number | undefined;
    let neighborRrf: number | undefined;
    let bm25Norm: number | undefined;
    let entityBoost: number | undefined;
    let replacementBoost: number | undefined;
    let temporalBoost: number | undefined;
    let neighborBoost: number | undefined;

    if (mode === 'hybrid') {
      if (rankDense !== undefined) {
        denseRrf = 1 / (RRF_K + rankDense);
        baseScore += denseRrf;
      }
      if (rankBm25 !== undefined) {
        bm25Rrf = bm25LexicalScale / (RRF_K + rankBm25);
        baseScore += bm25Rrf;
      }
      if (rankEntity !== undefined) {
        entityGraphRrf = 1 / (RRF_K + rankEntity);
        baseScore += entityGraphRrf;
      }
      if (rankReplacement !== undefined) {
        replacementRrf = RRF_REPLACEMENT_WEIGHT / (RRF_K + rankReplacement);
        baseScore += replacementRrf;
      }
      if (rankTemporal !== undefined) {
        temporalRrf = RRF_TEMPORAL_WEIGHT / (RRF_K + rankTemporal);
        baseScore += temporalRrf;
      }
      if (rankNeighbor !== undefined) {
        neighborRrf = RRF_SESSION_NEIGHBOR_WEIGHT / (RRF_K + rankNeighbor);
        baseScore += neighborRrf;
      }
    } else {
      bm25Norm =
        maxBm25 > 0 && (c.bm25Score ?? 0) > 0 ? (c.bm25Score! / maxBm25) * bm25LexicalScale : 0;
      entityBoost =
        rankEntity !== undefined
          ? BM25_ONLY_ENTITY_WEIGHT * ((RRF_K + 1) / (RRF_K + rankEntity))
          : 0;
      replacementBoost =
        rankReplacement !== undefined
          ? BM25_ONLY_REPLACEMENT_WEIGHT * ((RRF_K + 1) / (RRF_K + rankReplacement))
          : 0;
      temporalBoost =
        rankTemporal !== undefined
          ? BM25_ONLY_TEMPORAL_WEIGHT * ((RRF_K + 1) / (RRF_K + rankTemporal))
          : 0;
      neighborBoost =
        rankNeighbor !== undefined
          ? BM25_ONLY_SESSION_NEIGHBOR_WEIGHT * ((RRF_K + 1) / (RRF_K + rankNeighbor))
          : 0;
      baseScore = bm25Norm + entityBoost + replacementBoost + temporalBoost + neighborBoost;
    }

    const tierInfo = classifyMatchTier(c.record.scope, c.record.project_id, queryProjectNorm);
    c.matchTier = tierInfo.match_tier;

    if (baseScore > 0) {
      const tierMult = computeTierMultiplier(
        tierInfo.match_tier,
        tierInfo.ancestor_distance,
        queryProjectNorm !== null
      );
      const temporalMult = computeTemporalMultiplier(c, params, nowMs, parsedWindow);
      let kindMult = 1.0;
      let densityMult = 1.0;
      let signalMult = 1.0;
      let obsMult = 1.0;
      if (c.record_type === 'observation') {
        const obsKind = c.record.kind as ObservationSearchKind;
        kindMult =
          obsKind === 'prompt' || obsKind === 'response' || obsKind === 'tool_call'
            ? kindWeights[obsKind]
            : 1.0;
        densityMult = computeObservationDensityMultiplier(c.record, querySignals);
        if (signalIntent.wantsPreference || signalIntent.wantsStateUpdate) {
          const tags = parseSignalTags(c.record.signal_tags);
          if (tags.length > 0) {
            if (
              intent !== 'assistant' &&
              signalIntent.wantsPreference &&
              tags.includes('preference')
            ) {
              signalMult *= SIGNAL_PREFERENCE_MULT;
            }
            if (signalIntent.wantsStateUpdate && tags.includes('state_update')) {
              signalMult *= SIGNAL_STATE_UPDATE_MULT;
              const createdMs = getCandidateCreatedMs(c);
              if (createdMs !== null) {
                const ageDays = Math.max(0, (nowMs - createdMs) / 86_400_000);
                signalMult *=
                  1.0 +
                  SIGNAL_STATE_UPDATE_RECENCY_BONUS /
                    (1 + ageDays / SIGNAL_STATE_UPDATE_RECENCY_HALF_LIFE_DAYS);
              }
            }
          }
        }
        obsMult = kindMult * densityMult * signalMult;
      }
      const combinedMult = tierMult * temporalMult * obsMult;
      c.combinedMultiplier = combinedMult;
      c.rrfScore = baseScore * combinedMult;
      if (captureDebug) {
        c.scoreBreakdown = buildScoreBreakdown(true, {
          mode: mode === 'hybrid' ? 'hybrid' : 'bm25_only',
          rankDense,
          rankBm25,
          rankEntity,
          rankReplacement,
          rankTemporal,
          rankNeighbor,
          denseScore: mode === 'hybrid' ? denseScoresMap.get(key) : undefined,
          bm25Score: c.bm25Score,
          entityLinkScore: c.entityLinkScore,
          temporalRecallScore: c.temporalRecallScore,
          sessionNeighborScore: c.sessionNeighborScore,
          bm25LexicalScale,
          denseRrf,
          bm25Rrf,
          entityGraphRrf,
          replacementRrf,
          temporalRrf,
          neighborRrf,
          bm25Norm,
          entityBoost,
          replacementBoost,
          temporalBoost,
          neighborBoost,
          baseScore,
          tierMultiplier: tierMult,
          temporalMultiplier: temporalMult,
          kindMultiplier: kindMult,
          densityMultiplier: densityMult,
          signalMultiplier: signalMult,
          combinedMultiplier: combinedMult,
        });
      }
    } else {
      c.combinedMultiplier = 1.0;
      c.rrfScore = 0;
    }
  }

  const matchedAll = candidates.filter((c) => (c.rrfScore ?? 0) > 0);
  matchedAll.sort((a, b) => (b.rrfScore ?? 0) - (a.rrfScore ?? 0));
  return matchedAll;
}

/**
 * Builds a crisp 150-400 char passage for cross-encoder reranking across every record type,
 * reusing `condenser.ts` and winning dense chunks rather than truncating raw essays.
 */
function buildRerankPassage(
  c: CandidateDoc,
  parsed: ParsedSearchQuery,
  winningChunks: Map<string, WinningChunkMeta>,
  precomputedSignals: ParsedQuerySignals
): string {
  const maxChars = RERANK_PASSAGE_MAX_CHARS;

  switch (c.record_type) {
    case 'observation': {
      const rec = c.record;
      const toolPrefix = [rec.tool_name, rec.file_path].filter(Boolean).join(' ');
      const rawBody = [
        toolPrefix ? `[${toolPrefix}]` : '',
        typeof rec.input === 'string' ? rec.input.trim() : '',
        typeof rec.output === 'string' ? rec.output.trim() : '',
      ]
        .filter(Boolean)
        .join('\n');

      const sourceText =
        rawBody ||
        (typeof rec.condensed_text === 'string' ? rec.condensed_text.trim() : '') ||
        c.text.trim();

      if (!sourceText) return '';
      if (sourceText.length <= maxChars) return sourceText;

      const resolvedChunk = resolveWinningChunkForRecord(
        rec,
        winningChunks.get(docKey(c.record_type, c.id))
      );
      const focused = extractQueryFocusedSnippet(sourceText, parsed.q, {
        maxChars,
        preferredSpan: resolvePreferredSpanForTarget(sourceText, resolvedChunk, true),
        precomputedSignals,
      });
      if (focused) return focused;

      if (typeof rec.condensed_text === 'string' && rec.condensed_text.trim() !== '') {
        return condenseText(rec.condensed_text, { kind: rec.kind, maxChars });
      }
      return condenseText(sourceText, { kind: rec.kind, maxChars });
    }

    case 'note': {
      const title = typeof c.record.title === 'string' ? c.record.title.trim() : '';
      const content = typeof c.record.content === 'string' ? c.record.content.trim() : '';
      const combined = [title, content].filter(Boolean).join(': ');
      if (!combined) return c.text.trim().slice(0, maxChars);
      if (combined.length <= maxChars) return combined;
      if (title && title.length < maxChars - 60 && content) {
        const bodyBudget = maxChars - title.length - 2;
        const bodySnippet =
          extractQueryFocusedSnippet(content, parsed.q, {
            maxChars: bodyBudget,
            precomputedSignals,
          }) || condenseText(content, { maxChars: bodyBudget });
        return `${title}: ${bodySnippet}`;
      }
      return (
        extractQueryFocusedSnippet(combined, parsed.q, {
          maxChars,
          precomputedSignals,
        }) || condenseText(combined, { maxChars })
      );
    }

    case 'trajectory': {
      const combined = [c.record.description, c.record.result]
        .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        .map((v) => v.trim())
        .join('\n');
      const sourceText = combined || c.text.trim();
      if (!sourceText || sourceText.length <= maxChars) return sourceText;
      return (
        extractQueryFocusedSnippet(sourceText, parsed.q, {
          maxChars,
          precomputedSignals,
        }) || condenseText(sourceText, { maxChars })
      );
    }

    case 'summary': {
      const claimsText =
        Array.isArray(c.claims) && c.claims.length > 0
          ? c.claims.map((cl) => cl.text).filter(Boolean).join(' ')
          : c.text.trim();
      if (!claimsText || claimsText.length <= maxChars) return claimsText;
      return (
        extractQueryFocusedSnippet(claimsText, parsed.q, {
          maxChars,
          precomputedSignals,
        }) || condenseText(claimsText, { maxChars })
      );
    }

    default: {
      const sourceText = c.text.trim();
      if (!sourceText || sourceText.length <= maxChars) return sourceText;
      return (
        extractQueryFocusedSnippet(sourceText, parsed.q, {
          maxChars,
          precomputedSignals,
        }) || condenseText(sourceText, { maxChars })
      );
    }
  }
}

interface RerankStageResult {
  candidates: CandidateDoc[];
  reranked: boolean;
  failedOpen: boolean;
}

/**
 * Stage 3c: Cross-encoder reranking over top-N RRF candidates (hybrid mode only).
 * Blends calibrated cross-encoder scores (0..1) with normalized RRF + existing
 * hierarchy, temporal, and observation multipliers. Strictly fail-open to RRF order.
 */
async function rerankSearchCandidates(
  parsed: ParsedSearchQuery,
  gathered: GatheredCandidates,
  ranked: CandidateDoc[]
): Promise<RerankStageResult> {
  const captureDebug = parsed.params.debug === true;
  if (gathered.mode !== 'hybrid' || ranked.length <= 1) {
    return { candidates: ranked, reranked: false, failedOpen: false };
  }

  const availability = getRerankerAvailability();
  if (availability !== 'available') {
    if (captureDebug) {
      const status = availability === 'cooldown' ? 'failed_open' : 'skipped';
      for (const c of ranked) {
        if (c.scoreBreakdown) c.scoreBreakdown.rerank_status = status;
      }
    }
    return { candidates: ranked, reranked: false, failedOpen: availability === 'cooldown' };
  }

  let maxCandidates = RERANK_MAX_CANDIDATES;
  try {
    if (resolveRerankerConfig().tier === 'vendor') {
      maxCandidates = Math.min(maxCandidates, VENDOR_RERANK_MAX_CANDIDATES);
    }
  } catch {
    // Ignore config resolution errors when a custom reranker is active
  }

  const poolSize = Math.min(
    Math.max(parsed.limit * RERANK_LIMIT_MULT, RERANK_MIN_CANDIDATES),
    maxCandidates
  );
  const pool = ranked.slice(0, poolSize);
  const tail = ranked.slice(poolSize);

  const precomputedSignals = parsed.querySignals ?? parseQuerySignals(parsed.q);
  const passages = pool.map((c) =>
    buildRerankPassage(c, parsed, gathered.winningChunks, precomputedSignals)
  );
  const scores = await rerankPassages(parsed.q, passages);
  if (!scores || scores.length === 0) {
    if (captureDebug) {
      for (const c of ranked) {
        if (c.scoreBreakdown) c.scoreBreakdown.rerank_status = 'failed_open';
      }
    }
    return { candidates: ranked, reranked: false, failedOpen: true };
  }

  const scoreByIdx = new Map<number, number>();
  for (const s of scores) {
    scoreByIdx.set(s.index, s.score);
  }

  const maxPoolRrf = Math.max(pool[0]?.rrfScore ?? 0, 1e-9);
  let minPoolBlended = Number.POSITIVE_INFINITY;

  for (let i = 0; i < pool.length; i++) {
    const c = pool[i];
    const preRerankScore = c.rrfScore ?? 0;
    const normRrf = preRerankScore / maxPoolRrf;
    const ceScore = scoreByIdx.get(i);
    const blendedBase =
      ceScore !== undefined
        ? RERANK_SCORE_WEIGHT * ceScore + RERANK_RRF_WEIGHT * normRrf
        : RERANK_RRF_WEIGHT * normRrf;
    const nextScore = blendedBase * (c.combinedMultiplier ?? 1.0);
    if (captureDebug && c.scoreBreakdown) {
      c.scoreBreakdown.pre_rerank_score = preRerankScore;
      c.scoreBreakdown.rerank_status = ceScore !== undefined ? 'reranked' : 'no_ce_score';
      if (ceScore !== undefined) {
        c.scoreBreakdown.reranker_ce_score = ceScore;
      }
    }
    c.rrfScore = nextScore;
    if (nextScore < minPoolBlended) {
      minPoolBlended = nextScore;
    }
  }

  pool.sort((a, b) => (b.rrfScore ?? 0) - (a.rrfScore ?? 0));

  // Keep un-reranked tail candidates strictly below the reranked pool
  if (tail.length > 0 && Number.isFinite(minPoolBlended)) {
    const maxTailRrf = Math.max(tail[0]?.rrfScore ?? 0, 1e-9);
    const tailCeiling = minPoolBlended * RERANK_TAIL_CEILING_FACTOR;
    if (maxTailRrf >= tailCeiling) {
      const scale = tailCeiling / maxTailRrf;
      for (const c of tail) {
        if (captureDebug && c.scoreBreakdown) {
          c.scoreBreakdown.pre_rerank_score = c.rrfScore ?? 0;
          c.scoreBreakdown.rerank_status = 'tail_scaled';
          c.scoreBreakdown.tail_scale = scale;
        }
        c.rrfScore = (c.rrfScore ?? 0) * scale;
      }
    } else if (captureDebug) {
      for (const c of tail) {
        if (c.scoreBreakdown) {
          c.scoreBreakdown.pre_rerank_score = c.rrfScore ?? 0;
          c.scoreBreakdown.rerank_status = 'not_in_rerank_pool';
        }
      }
    }
  } else if (tail.length > 0 && captureDebug) {
    for (const c of tail) {
      if (c.scoreBreakdown) {
        c.scoreBreakdown.pre_rerank_score = c.rrfScore ?? 0;
        c.scoreBreakdown.rerank_status = 'not_in_rerank_pool';
      }
    }
  }

  return {
    candidates: tail.length > 0 ? [...pool, ...tail] : pool,
    reranked: true,
    failedOpen: false,
  };
}

/**
 * Formats a condensed single-line preview of a bundled prompt/response partner
 * using existing `condenser.ts` and `capRawField` (`safeUtf16Slice`).
 */
function formatPartnerPreview(partner: CandidateDoc): string | undefined {
  const rec = partner.record;
  const source =
    (typeof rec.condensed_text === 'string' && rec.condensed_text.trim() !== ''
      ? rec.condensed_text.trim()
      : [rec.input, rec.output]
          .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
          .join(' ')
          .trim()) || '';
  if (!source) return undefined;

  const prefix =
    rec.kind === 'prompt' || rec.kind === 'response' ? `[${rec.kind}] ` : '';
  const bodyBudget = Math.max(40, PARTNER_PREVIEW_MAX_CHARS - prefix.length);
  const condensed = condenseText(source, { kind: rec.kind, maxChars: bodyBudget });
  const singleLine = (condensed || source).replace(/\s+/g, ' ').trim();
  if (!singleLine) return undefined;

  return capRawField(`${prefix}${singleLine}`, PARTNER_PREVIEW_MAX_CHARS) ?? undefined;
}

/**
 * Deduplicates prompt+response pairs sharing a non-null `pair_id` in non-raw modes:
 * keeps the higher-scoring turn as primary and maps its partner for 1-line preview bundling,
 * freeing a result slot for another distinct memory.
 */
function deduplicateObservationPairs(matched: CandidateDoc[]): {
  deduped: CandidateDoc[];
  partnerByPrimaryKey: Map<string, CandidateDoc>;
} {
  const deduped: CandidateDoc[] = [];
  const primaryByPairKey = new Map<string, { primary: CandidateDoc; kind: string }>();
  const partnerByPrimaryKey = new Map<string, CandidateDoc>();

  for (const c of matched) {
    if (
      c.record_type !== 'observation' ||
      typeof c.record.pair_id !== 'string' ||
      c.record.pair_id.trim() === '' ||
      (c.record.kind !== 'prompt' && c.record.kind !== 'response')
    ) {
      deduped.push(c);
      continue;
    }

    const pairKey = `${String(c.record.scope ?? '')}\0${String(c.record.project_id ?? '')}\0${String(c.record.session_id ?? '')}\0${c.record.pair_id.trim()}`;
    const existing = primaryByPairKey.get(pairKey);
    if (!existing) {
      primaryByPairKey.set(pairKey, { primary: c, kind: c.record.kind });
      deduped.push(c);
    } else if (existing.kind !== c.record.kind) {
      const primaryKey = docKey(existing.primary.record_type, existing.primary.id);
      if (!partnerByPrimaryKey.has(primaryKey)) {
        partnerByPrimaryKey.set(primaryKey, c);
      }
    } else {
      deduped.push(c);
    }
  }

  return { deduped, partnerByPrimaryKey };
}

/**
 * Stage 4: Apply score floor/cliff, opt-in same-pair bundling, max_kind_share diversity cap, observation snippets, summary sources, and max_tokens budget.
 */
function postProcessSearchResults(
  db: ReturnType<typeof getDb>,
  parsed: ParsedSearchQuery,
  gathered: GatheredCandidates,
  matchedAll: CandidateDoc[],
  rerankFailedOpen = false
): PostProcessedSearchResults {
  const {
    params,
    q,
    recordTypes,
    limit,
    minScore,
    cliffRatio,
    minResults,
    maxTokens,
    intent,
    parsedWindow,
    querySignals,
    snippetMode,
    explicitMaxChars,
    includeFullRecord,
    dedupePairs,
  } = parsed;
  const { winningChunks } = gathered;

  // When reranking was attempted and failed open, skip the absolute min_score floor so
  // callers using reranker-scale thresholds (e.g. 0.2) receive RRF results instead of [].
  const effectiveMinScore = rerankFailedOpen ? undefined : minScore;
  let matched = matchedAll;
  if ((effectiveMinScore !== undefined || cliffRatio !== undefined) && matchedAll.length > 0) {
    const top1 = matchedAll[0].rrfScore ?? 0;
    const effectiveFloor = Math.max(
      effectiveMinScore ?? 0,
      cliffRatio !== undefined ? top1 * cliffRatio : 0
    );
    matched = matchedAll.filter(
      (c, idx) => idx < minResults || (c.rrfScore ?? 0) >= effectiveFloor
    );
  }

  let partnerByPrimaryKey = new Map<string, CandidateDoc>();
  if (dedupePairs && snippetMode !== 'raw' && matched.length > 1) {
    const bundled = deduplicateObservationPairs(matched);
    matched = bundled.deduped;
    partnerByPrimaryKey = bundled.partnerByPrimaryKey;
  }

  const maxKindShare = resolveMaxKindShare(params, recordTypes, intent, limit);
  let sliced: CandidateDoc[];
  if (!maxKindShare) {
    sliced = matched.slice(0, limit);
  } else {
    const selected: CandidateDoc[] = [];
    const deferred: CandidateDoc[] = [];
    const countsByKind: Record<ObservationSearchKind, number> = {
      prompt: 0,
      response: 0,
      tool_call: 0,
    };

    for (const c of matched) {
      if (selected.length >= limit) break;
      if (c.record_type === 'observation') {
        const obsKind = c.record.kind as ObservationSearchKind;
        const shareCap =
          obsKind === 'prompt' || obsKind === 'response' || obsKind === 'tool_call'
            ? maxKindShare[obsKind]
            : undefined;
        if (shareCap !== undefined) {
          const maxForKind = Math.max(1, Math.floor(limit * shareCap));
          if (countsByKind[obsKind] >= maxForKind) {
            deferred.push(c);
            continue;
          }
          countsByKind[obsKind]++;
        }
      }
      selected.push(c);
    }

    if (selected.length < limit && deferred.length > 0) {
      selected.push(...deferred.slice(0, limit - selected.length));
      selected.sort((a, b) => (b.rrfScore ?? 0) - (a.rrfScore ?? 0));
    }

    sliced = selected;
  }

  const snippetQuery = parsedWindow
    ? `${q} ${new Date(parsedWindow.centerMs).toISOString().slice(0, 10)}`
    : q;
  const snippetSignals = parsedWindow ? parseQuerySignals(snippetQuery) : querySignals;

  const results: SearchResultItem[] = sliced.map((c) => {
    let recordOut = c.record;
    let snippetOut: string | undefined;
    if (c.record_type === 'observation') {
      const formatted = formatObservationResult(
        c.record,
        querySignals,
        snippetQuery,
        snippetSignals,
        snippetMode,
        explicitMaxChars,
        winningChunks.get(docKey(c.record_type, c.id)),
        includeFullRecord
      );
      recordOut = formatted.record;
      snippetOut = formatted.snippet;
    }

    const partnerDoc = partnerByPrimaryKey.get(docKey(c.record_type, c.id));
    const partnerPreview = partnerDoc ? formatPartnerPreview(partnerDoc) : undefined;

    const item: SearchResultItem = {
      id: c.id,
      record_type: c.record_type,
      score: c.rrfScore ?? 0,
      project_id: recordOut.project_id ?? null,
      match_tier: c.matchTier,
      ...(c.matchedEntities && c.matchedEntities.length > 0
        ? { matched_entities: c.matchedEntities }
        : {}),
      ...(snippetOut !== undefined ? { snippet: snippetOut } : {}),
      ...(partnerPreview !== undefined ? { partner_preview: partnerPreview } : {}),
      ...(params.debug === true && c.scoreBreakdown
        ? { score_breakdown: c.scoreBreakdown }
        : {}),
      record: recordOut,
    };
    if (c.record_type === 'summary') {
      item.claims = c.claims;
    }
    return item;
  });

  if (params.include_sources === true) {
    const rawLimit = params.sources_limit;
    const sourcesLimit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(Math.trunc(rawLimit), MAX_SOURCES_LIMIT))
        : DEFAULT_SOURCES_LIMIT;
    const rawOffset = params.sources_offset;
    const sourcesOffset =
      typeof rawOffset === 'number' && Number.isFinite(rawOffset)
        ? Math.max(0, Math.trunc(rawOffset))
        : 0;
    attachPaginatedSummarySources(db, results, sourcesLimit, sourcesOffset);
  }

  let finalResults = results;
  let tokensUsed: number | undefined;
  let truncatedByBudget: boolean | undefined;

  if (maxTokens !== undefined) {
    const packed: SearchResultItem[] = [];
    let used = 0;
    let truncated = false;
    for (const item of results) {
      const est = estimateSearchItemTokens(item);
      if (used + est <= maxTokens) {
        packed.push(item);
        used += est;
      } else {
        truncated = true;
      }
    }
    finalResults = packed;
    tokensUsed = used;
    truncatedByBudget = truncated;
  }

  return { results: finalResults, tokensUsed, truncatedByBudget };
}

function timelineEntityTypeRank(entityType: string | undefined, isFilePath: boolean): number {
  if (isFilePath) return 0;
  if (entityType === 'document') return 1;
  if (entityType === 'tool') return 2;
  if (entityType === 'topic') return 3;
  return 4;
}

/**
 * Stage 5 (additive): Group observation results that share >=1 high-IDF entity (or file_path)
 * across >=2 distinct UTC calendar dates into chronological timeline clusters.
 * Strictly observations-only (never clusters notes, trajectories, or summaries) and never reorders results.
 */
export function clusterResultTimelines(
  db: ReturnType<typeof getDb>,
  results: SearchResultItem[],
  scopeCtx?: FilterContext
): TimelineCluster[] | undefined {
  const obsItems = results.filter((r) => r.record_type === 'observation');
  if (obsItems.length < TIMELINE_MIN_DISTINCT_DATES) {
    return undefined;
  }

  interface DatedObs {
    item: SearchResultItem;
    tsMs: number;
    dateStr: string;
  }

  const validObs: DatedObs[] = [];
  const allDistinctDates = new Set<string>();
  for (const item of obsItems) {
    const rawTs =
      typeof item.record?.event_at === 'string' && item.record.event_at.trim() !== ''
        ? item.record.event_at
        : item.record?.created_at;
    const tsMs = parseTimestampMs(rawTs);
    const dateStr = formatUtcDatePrefix(rawTs);
    if (tsMs === null || dateStr === null) continue;
    validObs.push({ item, tsMs, dateStr });
    allDistinctDates.add(dateStr);
  }

  if (
    validObs.length < TIMELINE_MIN_DISTINCT_DATES ||
    allDistinctDates.size < TIMELINE_MIN_DISTINCT_DATES
  ) {
    return undefined;
  }

  // 1. One batched SQLite query for stored entity_edges ('mentions') on the observation result IDs
  const obsIds = validObs.map((o) => o.item.id);
  const obsPlaceholders = obsIds.map(() => '?').join(',');
  const storedEdgeRows = db
    .prepare(
      `
      SELECT ee.target_id AS obs_id, e.id AS entity_id, e.name AS entity_name, e.entity_type AS entity_type
      FROM entity_edges ee
      JOIN entities e ON e.id = ee.source_id
      WHERE ee.source_type = 'entity'
        AND ee.target_type = 'observation'
        AND ee.relation = 'mentions'
        AND ee.target_id IN (${obsPlaceholders})
      UNION ALL
      SELECT ee.source_id AS obs_id, e.id AS entity_id, e.name AS entity_name, e.entity_type AS entity_type
      FROM entity_edges ee
      JOIN entities e ON e.id = ee.target_id
      WHERE ee.source_type = 'observation'
        AND ee.target_type = 'entity'
        AND ee.relation = 'mentions'
        AND ee.source_id IN (${obsPlaceholders})
      `
    )
    .all(...obsIds, ...obsIds) as Array<{
    obs_id: string;
    entity_id: string;
    entity_name: string;
    entity_type: string | null;
  }>;

  const storedByObsId = new Map<
    string,
    Array<{ entityId: string; name: string; entityType: string | undefined }>
  >();
  for (const row of storedEdgeRows) {
    const name = typeof row.entity_name === 'string' ? row.entity_name.trim() : '';
    if (!name) continue;
    let list = storedByObsId.get(row.obs_id);
    if (!list) {
      list = [];
      storedByObsId.set(row.obs_id, list);
    }
    list.push({
      entityId: row.entity_id,
      name,
      entityType: typeof row.entity_type === 'string' && row.entity_type ? row.entity_type : undefined,
    });
  }

  // For observations without stored edges whose payload fields were stripped in compact snippet mode,
  // hydrate raw input/output in one batched PK lookup so fallback extraction matches ingest extraction.
  const fallbackNeedTextIds: string[] = [];
  for (const obs of validObs) {
    if (
      !storedByObsId.has(obs.item.id) &&
      obs.item.record?.input === undefined &&
      obs.item.record?.output === undefined
    ) {
      fallbackNeedTextIds.push(obs.item.id);
    }
  }
  const hydratedTextById = new Map<string, { input: string | null; output: string | null }>();
  if (fallbackNeedTextIds.length > 0) {
    const textPlaceholders = fallbackNeedTextIds.map(() => '?').join(',');
    const textRows = db
      .prepare(`SELECT id, input, output FROM observations WHERE id IN (${textPlaceholders})`)
      .all(...fallbackNeedTextIds) as Array<{
      id: string;
      input: string | null;
      output: string | null;
    }>;
    for (const row of textRows) {
      hydratedTextById.set(row.id, { input: row.input, output: row.output });
    }
  }

  // 2. Build inverted index: normalized entity key -> candidate cluster
  interface CandidateGroup {
    key: string;
    name: string;
    entityType: string | undefined;
    isFilePath: boolean;
    entityIds: Set<string>;
    members: DatedObs[];
    memberIds: Set<string>;
    distinctDates: Set<string>;
    corpusDegree: number | undefined;
  }

  const groupsByKey = new Map<string, CandidateGroup>();

  const registerEntityForObs = (
    obs: DatedObs,
    rawName: string,
    entityType: string | undefined,
    isFilePath: boolean,
    entityId?: string
  ) => {
    const name = rawName.trim();
    if (!name) return;
    const key = name.toLowerCase();
    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        key,
        name,
        entityType,
        isFilePath,
        entityIds: new Set<string>(),
        members: [],
        memberIds: new Set<string>(),
        distinctDates: new Set<string>(),
        corpusDegree: undefined,
      };
      groupsByKey.set(key, group);
    } else {
      if (isFilePath) {
        group.isFilePath = true;
        group.entityType = 'document';
      } else if (
        entityType &&
        timelineEntityTypeRank(entityType, false) < timelineEntityTypeRank(group.entityType, false)
      ) {
        group.entityType = entityType;
      }
    }
    if (entityId) {
      group.entityIds.add(entityId);
    }
    if (!group.memberIds.has(obs.item.id)) {
      group.memberIds.add(obs.item.id);
      group.members.push(obs);
      group.distinctDates.add(obs.dateStr);
    }
  };

  for (const obs of validObs) {
    // Always include explicit file_path as a high-signal document entity key
    if (typeof obs.item.record?.file_path === 'string' && obs.item.record.file_path.trim() !== '') {
      const normalizedPath = obs.item.record.file_path.trim().replace(/^\.\//, '');
      if (normalizedPath.length >= 2) {
        registerEntityForObs(obs, normalizedPath, 'document', true);
      }
    }

    const stored = storedByObsId.get(obs.item.id);
    if (stored && stored.length > 0) {
      for (const ent of stored) {
        registerEntityForObs(obs, ent.name, ent.entityType, false, ent.entityId);
      }
    } else {
      const hydrated = hydratedTextById.get(obs.item.id);
      const rawInput =
        obs.item.record?.input !== undefined
          ? obs.item.record.input
          : hydrated !== undefined
            ? hydrated.input
            : obs.item.snippet ?? null;
      const rawOutput =
        obs.item.record?.output !== undefined
          ? obs.item.record.output
          : hydrated !== undefined
            ? hydrated.output
            : null;
      const extracted = extractDeterministicEntities({
        kind: typeof obs.item.record?.kind === 'string' ? obs.item.record.kind : undefined,
        filePath: typeof obs.item.record?.file_path === 'string' ? obs.item.record.file_path : null,
        input: typeof rawInput === 'string' ? rawInput : null,
        output: typeof rawOutput === 'string' ? rawOutput : null,
      });
      for (const ent of extracted) {
        registerEntityForObs(obs, ent.name, ent.entity_type, false);
      }
    }
  }

  // 3. Filter to groups spanning >=2 distinct calendar dates
  let candidates = Array.from(groupsByKey.values()).filter(
    (g) => g.members.length >= 2 && g.distinctDates.size >= TIMELINE_MIN_DISTINCT_DATES
  );
  if (candidates.length === 0) {
    return undefined;
  }

  // 4. High-IDF / stop-entity suppression (corpus-level via STOP_ENTITY_MAX_RATIO + result-set DF cap)
  const candidateEntityIds = new Set<string>();
  for (const g of candidates) {
    for (const eid of g.entityIds) {
      candidateEntityIds.add(eid);
    }
  }

  const degreeByEntityId = new Map<string, number>();
  if (candidateEntityIds.size > 0) {
    const eids = Array.from(candidateEntityIds);
    const eidPlaceholders = eids.map(() => '?').join(',');
    const degreeRows = db
      .prepare(
        `
        SELECT seed_id, COUNT(DISTINCT neighbor_id) AS degree
        FROM (
          SELECT source_id AS seed_id, target_id AS neighbor_id
          FROM entity_edges
          WHERE source_id IN (${eidPlaceholders}) AND target_type = 'observation' AND relation = 'mentions'
          UNION ALL
          SELECT target_id AS seed_id, source_id AS neighbor_id
          FROM entity_edges
          WHERE target_id IN (${eidPlaceholders}) AND source_type = 'observation' AND relation = 'mentions'
        )
        GROUP BY seed_id
        `
      )
      .all(...eids, ...eids) as Array<{ seed_id: string; degree: number }>;

    let maxDegree = 0;
    for (const row of degreeRows) {
      degreeByEntityId.set(row.seed_id, row.degree);
      if (row.degree > maxDegree) maxDegree = row.degree;
    }

    for (const g of candidates) {
      let groupDeg: number | undefined;
      for (const eid of g.entityIds) {
        const d = degreeByEntityId.get(eid);
        if (d !== undefined) {
          groupDeg = groupDeg === undefined ? d : Math.max(groupDeg, d);
        }
      }
      g.corpusDegree = groupDeg;
    }

    const minPrunableDegree = STOP_ENTITY_MIN_CORPUS * STOP_ENTITY_MAX_RATIO;
    if (maxDegree > minPrunableDegree) {
      let obsCorpusCount = 0;
      if (scopeCtx) {
        const scopeSql = buildHierarchicalScopeSql({
          tableAlias: 'o',
          scope: scopeCtx.params.scope,
          projectId: cleanOptionalString(scopeCtx.params.project_id),
          includeAncestors: scopeCtx.includeAncestors,
          includeChildren: scopeCtx.includeChildren,
          includeGlobal: scopeCtx.includeGlobal,
          userId: scopeCtx.userId,
        });
        const obsCountRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM observations o WHERE ${scopeSql.clause}`)
          .get(...scopeSql.params) as { cnt: number } | undefined;
        obsCorpusCount = obsCountRow?.cnt ?? 0;
      } else {
        const obsCountRow = db.prepare(`SELECT COUNT(*) AS cnt FROM observations`).get() as
          | { cnt: number }
          | undefined;
        obsCorpusCount = obsCountRow?.cnt ?? 0;
      }
      if (obsCorpusCount >= STOP_ENTITY_MIN_CORPUS) {
        const maxAllowedDegree = obsCorpusCount * STOP_ENTITY_MAX_RATIO;
        candidates = candidates.filter(
          (g) => g.isFilePath || g.corpusDegree === undefined || g.corpusDegree <= maxAllowedDegree
        );
      }
    }
  }

  if (validObs.length >= TIMELINE_RESULT_DF_MIN_OBS) {
    candidates = candidates.filter(
      (g) => g.isFilePath || g.members.length / validObs.length <= TIMELINE_MAX_ENTITY_DF_RATIO
    );
  }

  if (candidates.length === 0) {
    return undefined;
  }

  // 5. Sort each cluster's members chronologically (ASC) and sort clusters by specificity (most specific first)
  for (const g of candidates) {
    g.members.sort((a, b) => a.tsMs - b.tsMs || a.item.id.localeCompare(b.item.id));
  }

  candidates.sort((a, b) => {
    // Lowest frequency in results (highest IDF) first
    if (a.members.length !== b.members.length) {
      return a.members.length - b.members.length;
    }
    // Entity type specificity: file_path > document > tool > topic
    const rankDiff =
      timelineEntityTypeRank(a.entityType, a.isFilePath) -
      timelineEntityTypeRank(b.entityType, b.isFilePath);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    // Lower corpus degree (higher corpus IDF) first
    const degA = a.corpusDegree ?? Number.MAX_SAFE_INTEGER;
    const degB = b.corpusDegree ?? Number.MAX_SAFE_INTEGER;
    if (degA !== degB) {
      return degA - degB;
    }
    // More distinct dates first
    if (a.distinctDates.size !== b.distinctDates.size) {
      return b.distinctDates.size - a.distinctDates.size;
    }
    return a.key.localeCompare(b.key);
  });

  // 6. Attach timeline_group for the single most specific cluster per observation & build SearchResponse.timeline_clusters
  const timelineClusters: TimelineCluster[] = [];
  for (const g of candidates) {
    const total = g.members.length;
    const recordIds: string[] = [];
    const orderedDates: string[] = [];
    const seenDates = new Set<string>();

    for (let i = 0; i < total; i++) {
      const m = g.members[i];
      recordIds.push(m.item.id);
      if (!seenDates.has(m.dateStr)) {
        seenDates.add(m.dateStr);
        orderedDates.push(m.dateStr);
      }
      if (m.item.timeline_group === undefined) {
        m.item.timeline_group = {
          entity: g.name,
          position: i + 1,
          total,
          is_latest_mention: i + 1 === total,
        };
      }
    }

    timelineClusters.push({
      entity: g.name,
      ...(g.entityType ? { entity_type: g.entityType } : {}),
      record_ids: recordIds,
      dates: orderedDates,
      latest_record_id: recordIds[recordIds.length - 1],
    });
  }

  return timelineClusters.length > 0 ? timelineClusters : undefined;
}

export async function hybridSearch(params: SearchRequest): Promise<SearchResponse> {
  const tTotal = performance.now();
  const timings = createEmptyTimings();

  const tParse = performance.now();
  const parsed = parseSearchQuery(params);
  timings.parse = roundMs(performance.now() - tParse);

  const db = getDb();

  if (parsed.recordTypes.length === 0) {
    timings.total = roundMs(performance.now() - tTotal);
    return {
      results: [],
      mode: 'bm25',
      reranked: false,
      ...(parsed.temporalWindowMeta ? { temporal_window: parsed.temporalWindowMeta } : {}),
      ...(parsed.maxTokens !== undefined ? { tokens_used: 0, truncated_by_budget: false } : {}),
      timings_ms: timings,
    };
  }

  const gathered = await gatherSearchCandidates(db, parsed, timings);
  await gatherSubQueryCandidates(db, parsed, gathered, timings);
  if (gathered.candidates.length === 0) {
    timings.total = roundMs(performance.now() - tTotal);
    return {
      results: [],
      mode: gathered.mode,
      reranked: false,
      degraded: gathered.degradedMessage,
      ...(parsed.temporalWindowMeta ? { temporal_window: parsed.temporalWindowMeta } : {}),
      ...(parsed.maxTokens !== undefined ? { tokens_used: 0, truncated_by_budget: false } : {}),
      timings_ms: timings,
    };
  }

  if (parsed.expandSessionNeighbors) {
    expandSessionNeighborCandidates(db, parsed, gathered);
  }

  const tCosine = performance.now();
  backfillLocalCosineScores(gathered);
  timings.cosine_backfill = roundMs(performance.now() - tCosine);

  const tFusion = performance.now();
  const ranked = fuseAndScoreCandidates(parsed, gathered);
  timings.fusion = roundMs(performance.now() - tFusion);

  let reranked = ranked;
  let wasReranked = false;
  let rerankFailedOpen = false;
  if (gathered.mode === 'hybrid' && ranked.length > 1) {
    const tRerank = performance.now();
    const rerankStage = await rerankSearchCandidates(parsed, gathered, ranked);
    reranked = rerankStage.candidates;
    wasReranked = rerankStage.reranked;
    rerankFailedOpen = rerankStage.failedOpen;
    timings.rerank = roundMs(performance.now() - tRerank);
  }

  const tPost = performance.now();
  const postProcessed = postProcessSearchResults(db, parsed, gathered, reranked, rerankFailedOpen);
  const timelineClusters = clusterResultTimelines(db, postProcessed.results, parsed.ctx);
  timings.post_process = roundMs(performance.now() - tPost);

  timings.total = roundMs(performance.now() - tTotal);

  return {
    results: postProcessed.results,
    mode: gathered.mode,
    reranked: wasReranked,
    degraded: gathered.degradedMessage,
    ...(parsed.temporalWindowMeta ? { temporal_window: parsed.temporalWindowMeta } : {}),
    ...(postProcessed.tokensUsed !== undefined
      ? {
          tokens_used: postProcessed.tokensUsed,
          truncated_by_budget: postProcessed.truncatedByBudget,
        }
      : {}),
    ...(timelineClusters ? { timeline_clusters: timelineClusters } : {}),
    timings_ms: timings,
  };
}

function truncateSourcePreview(value: string | null | undefined, maxChars = MAX_SOURCE_PREVIEW_CHARS): string | null {
  if (!value) return null;
  const compact = value.replace(/\s+/g, ' ').trim();
  if (!compact) return null;
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars)}...`;
}

function attachPaginatedSummarySources(
  db: ReturnType<typeof getDb>,
  results: SearchResultItem[],
  sourcesLimit: number,
  sourcesOffset: number
): void {
  const summaryItems = results.filter((r) => r.record_type === 'summary');
  if (summaryItems.length === 0) return;

  const summaryIds = summaryItems.map((r) => r.id);
  const placeholders = summaryIds.map(() => '?').join(',');
  const allSources = db
    .prepare(
      `SELECT summary_id, claim_id, record_id, record_type FROM summary_sources WHERE summary_id IN (${placeholders}) ORDER BY rowid ASC`
    )
    .all(...summaryIds) as Array<{ summary_id: string; claim_id: string | null; record_id: string; record_type: string }>;

  const sourcesBySummaryId = new Map<string, typeof allSources>();
  for (const s of allSources) {
    let list = sourcesBySummaryId.get(s.summary_id);
    if (!list) {
      list = [];
      sourcesBySummaryId.set(s.summary_id, list);
    }
    list.push(s);
  }

  const pagedBySummaryId = new Map<string, { page: typeof allSources; total: number }>();
  const idsByType = new Map<string, Set<string>>();

  for (const item of summaryItems) {
    const all = sourcesBySummaryId.get(item.id) || [];
    const page = all.slice(sourcesOffset, sourcesOffset + sourcesLimit);
    pagedBySummaryId.set(item.id, { page, total: all.length });
    for (const s of page) {
      let set = idsByType.get(s.record_type);
      if (!set) {
        set = new Set<string>();
        idsByType.set(s.record_type, set);
      }
      set.add(s.record_id);
    }
  }

  const metaByKey = new Map<string, Partial<SearchSummarySource>>();

  const obsIds = Array.from(idsByType.get('observation') ?? []);
  if (obsIds.length > 0) {
    const obsPlaceholders = obsIds.map(() => '?').join(',');
    const obsRows = db
      .prepare(
        `SELECT id, kind, tool_name, file_path, input, output, failed FROM observations WHERE id IN (${obsPlaceholders})`
      )
      .all(...obsIds) as Array<{
      id: string;
      kind: string;
      tool_name: string | null;
      file_path: string | null;
      input: string | null;
      output: string | null;
      failed: number;
    }>;

    const foundObsIds = new Set<string>();
    const mapObsRow = (row: (typeof obsRows)[number]) => {
      const title =
        row.kind === 'prompt'
          ? 'prompt'
          : row.tool_name
            ? row.file_path
              ? `${row.tool_name}: ${row.file_path}`
              : row.tool_name
            : row.kind || 'observation';
      metaByKey.set(docKey('observation', row.id), {
        title,
        kind: row.kind,
        tool_name: row.tool_name,
        file_path: row.file_path,
        failed: Boolean(row.failed),
        preview: truncateSourcePreview(row.input) ?? truncateSourcePreview(row.output),
      });
    };

    for (const row of obsRows) {
      foundObsIds.add(row.id);
      mapObsRow(row);
    }

    const missingObsIds = obsIds.filter((id) => !foundObsIds.has(id));
    if (missingObsIds.length > 0) {
      const arcPlaceholders = missingObsIds.map(() => '?').join(',');
      const arcRows = db
        .prepare(
          `SELECT original_observation_id as id, kind, tool_name, file_path, input, output, failed FROM observations_archive WHERE original_observation_id IN (${arcPlaceholders})`
        )
        .all(...missingObsIds) as typeof obsRows;
      for (const row of arcRows) {
        mapObsRow(row);
      }
    }
  }

  const noteIds = Array.from(idsByType.get('note') ?? []);
  if (noteIds.length > 0) {
    const notePlaceholders = noteIds.map(() => '?').join(',');
    const noteRows = db
      .prepare(`SELECT id, title, type FROM notes WHERE id IN (${notePlaceholders})`)
      .all(...noteIds) as Array<{ id: string; title: string; type: string }>;
    for (const row of noteRows) {
      metaByKey.set(docKey('note', row.id), { title: row.title, kind: row.type });
    }
  }

  const trajIds = Array.from(idsByType.get('trajectory') ?? []);
  if (trajIds.length > 0) {
    const trajPlaceholders = trajIds.map(() => '?').join(',');
    const trajRows = db
      .prepare(`SELECT id, task_type, description FROM trajectories WHERE id IN (${trajPlaceholders})`)
      .all(...trajIds) as Array<{ id: string; task_type: string | null; description: string }>;
    for (const row of trajRows) {
      metaByKey.set(docKey('trajectory', row.id), {
        title: truncateSourcePreview(row.description) ?? row.task_type ?? 'trajectory',
        ...(row.task_type ? { kind: row.task_type } : {}),
      });
    }
  }

  const sumIds = Array.from(idsByType.get('summary') ?? []);
  if (sumIds.length > 0) {
    const sumPlaceholders = sumIds.map(() => '?').join(',');
    const sumRows = db
      .prepare(
        `SELECT s.id, s.kind, (SELECT c.text FROM summary_claims c WHERE c.summary_id = s.id ORDER BY c.ordinal ASC LIMIT 1) as first_claim
         FROM summaries s WHERE s.id IN (${sumPlaceholders})`
      )
      .all(...sumIds) as Array<{ id: string; kind: string; first_claim: string | null }>;
    for (const row of sumRows) {
      metaByKey.set(docKey('summary', row.id), {
        title: truncateSourcePreview(row.first_claim) ?? row.kind,
        kind: row.kind,
      });
    }
  }

  for (const item of summaryItems) {
    const paged = pagedBySummaryId.get(item.id);
    if (!paged) continue;
    item.sources = paged.page.map((s) => ({
      ...s,
      ...metaByKey.get(docKey(s.record_type, s.record_id)),
    }));
    item.sources_total = paged.total;
    item.sources_has_more = sourcesOffset + paged.page.length < paged.total;
  }
}
