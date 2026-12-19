import type { MatchTier } from '../lib/scope';

export type EmbedTier = 'none' | 'local' | 'local-gpu' | 'remote' | 'vendor';
export type GenerativeTier = 'none' | 'agent' | 'remote' | 'vendor';
export type VendorName = 'openai' | 'anthropic' | 'google';

export interface ResolvedEmbedderRecipe {
  embed_tier: EmbedTier;
  embed_model: string;
  embed_model_id: string;
  embed_dim: number;
  doc_prefix: string;
  query_prefix: string;
  pooling: string;
  normalize: number;
}

export interface StoreMetaRecord {
  id: number;
  schema_version: number;
  embed_tier: string;
  embed_model: string;
  embed_model_id: string | null;
  embed_dim: number;
  doc_prefix: string;
  query_prefix: string;
  pooling: string;
  normalize: number;
  qdrant_alias: string;
  set_at: number;
}

export type MemoryRecordType =
  | 'note'
  | 'trajectory'
  | 'observation'
  | 'summary'
  | 'entity'
  | 'action';

export type ObservationSearchKind = 'prompt' | 'response' | 'tool_call';
export type SnippetMode = 'query_focused' | 'condensed' | 'raw';

export interface SearchRequest {
  q: string;
  /** Model types to search. Defaults to ['note', 'trajectory']. */
  record_types?: MemoryRecordType[];
  scope?: 'project' | 'global' | 'unknown';
  project_id?: string;
  include_global?: boolean;
  include_ancestors?: boolean;
  include_children?: boolean;
  include_history?: boolean;
  user_id?: string;
  after?: string;
  before?: string;
  as_of?: string;
  /** Optional UTC ISO-8601 reference date/time used to anchor relative temporal expressions in `q` and `temporal_bias`. */
  reference_date?: string;
  temporal_bias?: 'none' | 'recent' | 'upcoming';
  /** Observation snippet formatting mode (default: 'query_focused'). */
  snippet_mode?: SnippetMode;
  /** Optional character budget cap for observation fields and snippet. */
  max_record_chars?: number;
  /** Include redundant observation payload fields (input, output, condensed_text, resolved_dates_json) in non-raw modes (default false). */
  include_full_record?: boolean;
  /** Optional per-kind score multipliers overriding intent-aware defaults for observations. */
  kind_weights?: Partial<Record<ObservationSearchKind, number>>;
  /** Optional per-kind result-set diversity cap in (0, 1] with score-ordered backfill. */
  max_kind_share?: Partial<Record<ObservationSearchKind, number>>;
  filters?: {
    type?: string[];
    file_path?: string;
    task_type?: string;
    kind?: string;
    agent?: string;
    success?: boolean;
    note_ref?: string;
    task_ref?: string;
    entity_type?: string;
    memory_layer?: 'semantic' | 'procedural';
    user_id?: string;
    signal_tag?: string;
  };
  /** Include summary_sources provenance entries on summary results (default false). */
  include_sources?: boolean;
  /** Maximum number of source entries to return per summary when include_sources is true (default 20). */
  sources_limit?: number;
  /** Offset into summary sources for pagination when include_sources is true (default 0). */
  sources_offset?: number;
  /** Minimum final relevance score threshold (>= 0). Candidates below this floor are pruned before slicing. */
  min_score?: number;
  /** Relative cutoff ratio in (0, 1] against top-1 score (`effectiveFloor = max(min_score ?? 0, top1 * score_cliff_ratio)`). */
  score_cliff_ratio?: number;
  /** Minimum number of results (>= 0, default 0, clamped to limit) preserved under floor/cliff pruning when candidates exist. */
  min_results?: number;
  /** Positive integer token budget (>= 1) for greedy descending packing over formatted results. */
  max_tokens?: number;
  /** Expand top-K observation hits to include relevant ±3-turn sibling observations from the same session (default false). */
  expand_session_neighbors?: boolean;
  /** Collapse prompt/response observation pairs sharing a (scope, project_id, session_id, pair_id) into 1 result with partner_preview (default false; ignored in raw mode). */
  dedupe_pairs?: boolean;
  /** Opt-in REST/dashboard flag returning per-result score_breakdown diagnostics (never exposed on MCP). */
  debug?: boolean;
  limit?: number;
}

export interface SearchSummarySource {
  summary_id?: string;
  claim_id?: string | null;
  record_id: string;
  record_type: string;
  title?: string;
  kind?: string;
  tool_name?: string | null;
  file_path?: string | null;
  failed?: boolean;
  preview?: string | null;
}

export interface TimelineGroupMeta {
  entity: string;
  position: number;
  total: number;
  is_latest_mention: boolean;
}

export interface TimelineCluster {
  entity: string;
  entity_type?: string;
  record_ids: string[];
  /** Distinct UTC calendar dates (`YYYY-MM-DD`) spanned by this cluster, sorted chronologically ASC. */
  dates: string[];
  latest_record_id: string;
}

export type RerankStatus =
  | 'reranked'
  | 'tail_scaled'
  | 'not_in_rerank_pool'
  | 'no_ce_score'
  | 'skipped'
  | 'failed_open';

/**
 * Mode-aware per-signal ranking diagnostics for a single search result.
 * Returned only on REST `POST /search` when `debug: true` (never on MCP `brain_search`).
 * Omits `final_score` because it duplicates `item.score`.
 */
export interface SearchScoreBreakdown {
  mode: 'hybrid' | 'bm25_only';
  // Per-signal ranks (competition rank, or average rank for entity links)
  rank_dense?: number;
  rank_bm25?: number;
  rank_entity?: number;
  rank_replacement?: number;
  rank_temporal?: number;
  rank_neighbor?: number;
  // Effective signal scores entering fusion (after sub-query weighting via max-merge in addCandidateDoc)
  dense_score?: number;
  bm25_score?: number;
  entity_link_score?: number;
  temporal_recall_score?: number;
  session_neighbor_score?: number;
  // Weak-lexical BM25 dampening factor in temporal queries (omitted when 1.0)
  bm25_lexical_scale?: number;
  // Hybrid mode RRF contributions
  dense_rrf?: number;
  bm25_rrf?: number;
  entity_graph_rrf?: number;
  replacement_rrf?: number;
  temporal_rrf?: number;
  neighbor_rrf?: number;
  // BM25-only mode contributions (never mislabeled as *_rrf)
  bm25_norm?: number;
  entity_boost?: number;
  replacement_boost?: number;
  temporal_boost?: number;
  neighbor_boost?: number;
  // Pre-multiplier base score
  base_score: number;
  // Split multipliers
  tier_multiplier: number;
  temporal_multiplier: number;
  kind_multiplier: number;
  density_multiplier: number;
  signal_multiplier: number;
  combined_multiplier: number;
  // Rerank diagnostics (pre_rerank_score is omitted on early-return skipped/failed_open paths)
  pre_rerank_score?: number;
  reranker_ce_score?: number;
  rerank_status: RerankStatus;
  tail_scale?: number;
}

export interface SearchResultItem {
  id: string;
  record_type: MemoryRecordType;
  score: number;
  project_id?: string | null;
  match_tier?: MatchTier;
  matched_entities?: string[];
  snippet?: string;
  /** Condensed 1-line preview of the deduplicated prompt/response partner sharing the same pair_id. */
  partner_preview?: string;
  /** Deterministic chronological position within the most specific multi-date observation timeline cluster. */
  timeline_group?: TimelineGroupMeta;
  /** Opt-in per-signal ranking diagnostics (present only when request `debug: true`). */
  score_breakdown?: SearchScoreBreakdown;
  record: Record<string, any>;
  sources?: SearchSummarySource[];
  sources_total?: number;
  sources_has_more?: boolean;
  claims?: Array<{
    id: string;
    summary_id?: string;
    text: string;
    ordinal: number;
  }>;
}

/**
 * Per-stage wall-clock latency breakdown in milliseconds for a single search request.
 * Because `embed` overlaps concurrently with `fts` and `temporal`, individual stage
 * durations can sum to more than `total`.
 */
export interface SearchStageTimingsMs {
  total: number;
  parse: number;
  fts: number;
  temporal: number;
  embed: number;
  qdrant: number;
  dense_hydrate: number;
  dense_fallback: number;
  entity_graph: number;
  cosine_backfill: number;
  fusion: number;
  rerank: number;
  post_process: number;
}

export interface SearchResponse {
  results: SearchResultItem[];
  mode: 'hybrid' | 'bm25';
  /** True when cross-encoder reranking succeeded and reordered candidates; false when skipped or failed open. */
  reranked?: boolean;
  degraded?: string;
  temporal_window?: {
    start: string;
    end: string;
    expressions: string[];
  };
  /** Estimated tokens consumed by returned results (present whenever `max_tokens` is active). */
  tokens_used?: number;
  /** True when at least one formatted result was skipped due to `max_tokens` (present whenever `max_tokens` is active). */
  truncated_by_budget?: boolean;
  /** Chronological timeline clusters of observations sharing a high-IDF entity (or file_path) across >=2 distinct dates. */
  timeline_clusters?: TimelineCluster[];
  /** Per-stage latency breakdown in milliseconds. */
  timings_ms?: SearchStageTimingsMs;
}

export type AgentProvider = string;

export type TrajectoryEmbeddingRow = {
  id: string;
  swarm_id?: string;
  project_id?: string | null;
  provider?: AgentProvider;
  model?: string;
  description: string;
  result: string | null;
  /** NULL means the outcome is unknown (e.g. a swept rollup), not failed. */
  success: number | null;
  embedding: Buffer | null;
};

export type AgentRecommendation = {
  provider: AgentProvider;
  model: string;
  trajectoryId: string;
  distance: number;
  score: number;
};

export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
}

export interface LearningEngineOptions {
  dimension?: number;
  maxElements?: number;
  embedder?: EmbeddingProvider;
}
