# HTTP API

The only way into the store. **Nothing but the brain service ever opens the
database file** — not clients, not scripts, not tests, not an operator with
`sqlite3`. The API owns validation, migrations, auth and tracing, so there is
exactly one write path to audit.

A direct write is not a shortcut: it skips the embed queue (the row never
reaches Qdrant), the `failure_patterns` UPSERT (the failure never reaches
injection) and dead-letter routing. Any repair needing new SQL becomes a
`POST /maintenance/*` endpoint rather than a script run by hand.

Auth: `Authorization: Bearer <key>` on everything except `/health`. Create keys
with `npm run api-key:create`.

Middleware order (from NeuralSwarm's `app.ts:52-64`, which got this right):
**tracing → rate limiter → auth → routes.**

---

## Capture

### `POST /capture/observations`

The hot path. Accepts one observation or a batch.

```json
{
  "observations": [{
    "scope": "project",
    "project_id": "neuralbrain",
    "note_ref": null,
    "task_ref": "t-9931",
    "session_id": "s-4410",
    "agent": "claude-code",
    "kind": "tool_call",
    "tool_name": "Edit",
    "file_path": "src/lib/db.ts",
    "input": "...",
    "output": "...",
    "duration_ms": 412,
    "failed": 0,
    "event_at": "2026-05-01T14:30:00.000Z"
  }]
}
```

`201` → `{"accepted": 1, "ids": ["obs_..."], "rejected": []}`

**Rules this endpoint must obey:**

- **Optional `event_at` timestamp, deterministic relative-date anchoring & signal tagging.** `event_at` accepts an ISO-8601 date/time string (normalized to UTC ISO-8601) or finite numeric Unix epoch seconds. Omitted, `null`, or empty string stores `NULL`. Malformed values are dead-lettered as `schema_invalid`. At ingest, relative date phrases in `input`/`output` (`yesterday`, `last Saturday`, `two weeks ago`, `last month`, etc.) are deterministically anchored in UTC against `event_at ?? created_at` into `resolved_dates_json` and inline `[YYYY-MM-DD]` annotations inside `condensed_text`, and deterministic linguistic signal tags (`preference`, `state_update`, `completed_action`, `planned_action`) are persisted as a JSON array in `signal_tags` (`NULL` when none match), while raw `observations.input` and `observations.output` remain 100% verbatim.

- **Exempt from rate limiting.** Hook-driven capture exceeds 100/min in seconds,
  and rule 3 forbids rejecting a write for volume.
- **No truncation, no model, no inference.** Store `input`/`output` whole.
- **`scope` is required and never guessed.** Omitted → `"unknown"`, never
  `"global"`. Defaulting to global would put unlabelled records into every
  project's injection.
- **`project_id` is normalised and echoed back.** Supports flat slugs (`neuralbrain`)
  and hierarchical relative slash paths (`acme/socials/calendar`, max 256 chars),
  lowercased per segment with internal whitespace converted to `-`, charset
  `[a-z0-9._-]` per segment. A filesystem path or unsupported character is a
  `400`, not a silent conversion — so a client learns its id is wrong rather than
  quietly writing to a second project.
- **User & Agent IDs.** All memory tables store optional nullable `user_id` and
  `agent_id`. Queries filter by `user_id` when supplied, and **never filter on
  `agent_id`** (cross-agent memory visibility is preserved).
- **`failed` comes from the client's failure hook.** Never derived from output
  text.
- Partial success is `201` with a populated `rejected` array — one malformed
  record must not reject the batch.
- A rejected record goes to `dead_letters` with reason
  `schema_invalid`. **There is no capacity rejection reason.**
- Returns as soon as rows are committed. Embedding is queued, not awaited.

### `POST /capture/trajectories`

Same shape for the trajectory model type. Fields per `docs/SCHEMA.md`. If
`observation_ids` are supplied, the rollup is computed **arithmetically** — count,
sum durations, first prompt as `description`. `success` is tri-state: `0` on any
failed source, `1` only for a client-signalled rollup with no failure, and `NULL`
(unknown) for a swept one — see `docs/SCHEMA.md`.

---

## Retrieval

### `POST /search`

3-signal hybrid retrieval: Qdrant dense vectors + two-tier SQLite FTS5 BM25
(stopword-filtered relaxed `OR` + boosted strict `AND`/`NEAR` with explicit
per-column BM25 weights, including `observations.condensed_text`) + Entity-Graph
1-hop expansion (`entity_edges`), fused with RRF ($1 / (60 + \text{rank})$) and
scaled by hierarchical tier multipliers (`exact > parent > grandparent > global > child`)
and temporal bias/validity adjustments.

```json
{
  "q": "foreign key constraint failed on migration",
  "record_types": ["note", "trajectory"],
  "scope": "project",
  "project_id": "acme/socials/calendar",
  "include_ancestors": true,
  "include_children": false,
  "include_global": true,
  "include_history": false,
  "user_id": "alice",
  "after": "2026-01-01T00:00:00Z",
  "before": "2026-12-31T23:59:59Z",
  "as_of": "2026-06-01T00:00:00Z",
  "reference_date": "2026-06-20T12:00:00Z",
  "temporal_bias": "recent",
  "snippet_mode": "query_focused",
  "max_record_chars": 600,
  "include_full_record": false,
  "kind_weights": { "prompt": 1.05, "tool_call": 1.05, "response": 0.95 },
  "max_kind_share": { "response": 0.6 },
  "filters": {
    "type": ["bug", "pattern"],
    "file_path": "src/lib/db.ts",
    "entity_type": "asset",
    "memory_layer": "procedural",
    "signal_tag": "preference"
  },
  "min_score": 0.015,
  "score_cliff_ratio": 0.4,
  "min_results": 0,
  "max_tokens": 2000,
  "expand_session_neighbors": false,
  "dedupe_pairs": false,
  "debug": false,
  "limit": 10
}
```

`200` → results carrying `record_type`, `score`, `project_id`, `match_tier`
(`exact | ancestor | child | global | unknown`), optional `matched_entities`
(when matched/boosted via `entity_edges`), optional `snippet` (populated on
`observation` results), optional `partner_preview` (when `dedupe_pairs: true`
collapses a prompt/response pair), optional `timeline_group` (`{ entity, position,
total, is_latest_mention }` for observations in a multi-date timeline cluster,
where `is_latest_mention` denotes the latest mention among the returned results),
optional `score_breakdown` (when `debug: true` is passed),
`record`, and `claims` / `sources` for derived rows. Top-level response metadata
includes `mode` (`'hybrid' | 'bm25'`), `reranked` (boolean: `true` when
cross-encoder reranking succeeded and reordered candidates, `false` when skipped
or failed open), optional `temporal_window: { start, end, expressions }` (when
`q` expresses a natural-language or calendar temporal window), optional
`timeline_clusters` (`Array<{ entity, entity_type?, record_ids, dates,
latest_record_id }>` grouping returned observations that share a high-IDF entity
or `file_path` across `>= 2` distinct UTC dates), optional `tokens_used` and
`truncated_by_budget` (when `max_tokens` is provided), and an additive
`timings_ms` (`SearchStageTimingsMs`) breakdown in milliseconds.

- `record_types` supports `'note' | 'trajectory' | 'observation' | 'summary' | 'entity' | 'action'` (default `['note', 'trajectory']`).
- `reference_date` (optional UTC ISO-8601 timestamp; defaults to server `now`) anchors natural-language temporal query parsing (`"four weeks ago"`, `"in the past two weeks"`, `"last Saturday"`, `"in March"`, `"May 20, 2023"`, `"Q2 2024"`, `"between March and May 2023"`) and `temporal_bias`. When a temporal window is detected, search performs auxiliary SQLite recall over in-window notes/observations and `resolved_dates_json` overlaps, applies a soft cosine temporal boost (`1.22x..1.40x` inside the window, tapering to `1.0x` across a 1x half-width grace zone without hard-dropping out-of-window context), and returns `temporal_window`.
- `snippet_mode` (`'query_focused' | 'condensed' | 'raw'`, default `'query_focused'`) controls how `observation` records are windowed at read time without mutating stored `input`/`output`:
  - `'query_focused'` (default): annotates relative dates inline (`[YYYY-MM-DD]`) and scans the full untruncated `input`/`output` to extract query-matching passages (joining non-adjacent spans with ` [...] `) within `max_record_chars` (default `1000` for `prompt`, `600` for `response`/`tool_call`) and populates `snippet`. By default (`include_full_record: false`), compact observation hits omit redundant `record.input`, `record.output`, `record.condensed_text`, and `record.resolved_dates_json` while keeping `snippet` and all structured metadata (`id`, `scope`, `project_id`, `kind`, `tool_name`, `file_path`, `signal_tags`, timestamps, etc.).
  - `'condensed'`: uses `condensed_text` (or computes extractive condensation with inline `[YYYY-MM-DD]` annotations on the fly) capped at `max_record_chars` (default `600`) to populate `snippet` (omitting `record.input`, `record.output`, `record.condensed_text`, and `record.resolved_dates_json` unless `include_full_record: true`).
  - `'raw'`: returns verbatim raw `record.input` and `record.output` (respecting explicit `max_record_chars` if supplied, else 32,000-char safety bound) while still attaching an inline-annotated query-focused `snippet`.
- `include_full_record` (boolean, default `false`): when `true` in `'query_focused'` or `'condensed'` mode, also includes formatted/bounded `record.input`/`record.output` alongside `snippet` (and raw row metadata); invalid non-boolean values return `400 SCHEMA_INVALID`. Use `snippet_mode: 'raw'` or `GET /observations/:id` when verbatim storage fields are needed.
- `kind_weights` (`Partial<Record<'prompt' | 'response' | 'tool_call', number>>`, clamped to `[0.1, 5.0]`) overrides automatic query-intent observation weighting (`assistant` recall queries boost `response`, code/path/error `tool` queries boost `tool_call`, and `general` recall queries boost `prompt` while damping verbose low-density essays). Recommendation/preference queries automatically boost `'preference'`-tagged observations (`1.22x`), current-state queries boost `'state_update'`-tagged observations (`1.18x` plus a gentle recency nudge so newer updates outrank superseded observations), and `filters.signal_tag` optionally filters observations by tag (`'preference' | 'state_update' | 'completed_action' | 'planned_action'`).
- `max_kind_share` (`Partial<Record<'prompt' | 'response' | 'tool_call', number>>` in `(0, 1]`) caps any single observation `kind` in pass 1 (default `{ "response": 0.6 }` when searching observations with `limit >= 5`, no `filters.kind`, and non-assistant intent) and backfills in score order in pass 2 when fewer alternatives exist.
- `include_ancestors: true` (default) inherits ancestor projects (`acme`, `acme/socials`) while isolating sibling subprojects (`acme/socials/generator`, `acme/cogs`).
- `include_children: true` rolls up all strict descendant subprojects (`acme/*`).
- `include_global: true` merges `scope='global'` with the named project. It
  never includes `scope='unknown'` — those are surfaced only by an explicit
  `scope: "unknown"` query, which doubles as the repair list.
- `as_of` filters notes by validity window (`valid_from <= as_of <= valid_until`). Invalid ISO timestamps on `after`/`before`/`as_of`/`reference_date` return `400 SCHEMA_INVALID`.
- `min_score` (optional finite number `>= 0`), `score_cliff_ratio` (optional finite number in `(0, 1]`), and `min_results` (optional integer `>= 0`, default `0`, clamped to `limit`) control abstention and tail pruning before `max_kind_share` and `limit` slicing. **Score scale:** when `reranked: true`, candidate scores are calibrated cross-encoder scores on a `0..1` scale blended with tier/temporal/observation multipliers; when `reranked: false` (e.g., `BRAIN_EMBED=none` or when the reranker failed open / is in cooldown), fused RRF scores are on a `~0.01–0.05` scale (e.g., `0.015`). During reranker fail-open or cooldown (`reranked: false`), a `min_score` calibrated for the `0..1` reranker scale is skipped (fail-open) so transient reranker outages do not wipe out RRF results. When `min_score` or `score_cliff_ratio` is active and candidates exist, `effectiveFloor = Math.max(min_score ?? 0, score_cliff_ratio ? top1_score * score_cliff_ratio : 0)` and candidate `i` is kept iff `i < min_results || score >= effectiveFloor` (returning `results: []` when nothing qualifies and `min_results === 0`, or when zero candidates exist).
- `expand_session_neighbors` (optional boolean, default `false`): when `true`, expands top-K observation seed hits to fetch sibling observations in the same `(scope, project_id, session_id)` within `±3` turns (`turn_index`), scores them against the query (admitting `±2` adjacent turns without lexical/dense overlap and boosting already-gathered siblings), and promotes qualifying siblings into the candidate pool before reranking.
- `dedupe_pairs` (optional boolean, default `false`; ignored in `snippet_mode: 'raw'`): when `true`, collapses `prompt`/`response` observation pairs sharing `(scope, project_id, session_id, pair_id)` into the higher-scoring primary slot and attaches a condensed 1-line `partner_preview` from its partner.
- `timeline_group` & `timeline_clusters`: after final ranking, observations sharing a high-IDF extracted entity (or `file_path`) across `>= 2` distinct UTC `event_at` dates are grouped chronologically into top-level `timeline_clusters` (`{ entity, entity_type?, record_ids, dates, latest_record_id }`), and each participating observation receives `timeline_group: { entity, position, total, is_latest_mention }` (where `is_latest_mention` indicates the latest mention among the **returned** results, not necessarily the entire store). Notes are excluded and keep their explicit `supersedes` / `is_latest` chain.
- `max_tokens` (optional integer in `[1, 1000000]`) greedily packs formatted results in descending relevance order and populates `tokens_used` and `truncated_by_budget` on the response. `tokens_used` is an approximate rendered content-text token estimate (`Math.max(1, Math.ceil(chars / 4))` summed over snippets, returned payload fields, summary claims, and attached `include_sources` metadata/previews, excluding JSON envelope syntax and record metadata keys), ensuring `tokens_used <= max_tokens` always holds. Invalid types or out-of-range values on `min_score`, `score_cliff_ratio`, `min_results`, `max_tokens`, `include_full_record`, `expand_session_neighbors`, `dedupe_pairs`, or `debug` return `400 SCHEMA_INVALID`.
- `debug` (optional boolean, default `false`; REST/dashboard-only — intentionally omitted from MCP `brain_search` to keep agent responses lean): when `true`, attaches `score_breakdown` (`SearchScoreBreakdown`) to each `SearchResultItem` with zero allocation/latency overhead when unset or `false` and no effect on result IDs, ordering, scores, filtering, or `max_tokens` packing. Non-boolean values (e.g., `"true"`) return `400 SCHEMA_INVALID`. Each `score_breakdown` contains:
  - `mode`: `'hybrid' | 'bm25_only'`.
  - Per-signal ranks (optional, omitted when signal did not match): `rank_dense`, `rank_bm25`, `rank_entity`, `rank_replacement`, `rank_temporal`, `rank_neighbor`.
  - Effective post-merge signal scores (optional, omitted when inactive/`<= 0`; includes sub-query weighting via max-merge): `dense_score`, `bm25_score`, `entity_link_score`, `temporal_recall_score`, `session_neighbor_score`.
  - `bm25_lexical_scale` (optional): weak-lexical BM25 dampening factor in temporal queries (omitted when `1.0`).
  - Mode-specific fusion contributions: in `'hybrid'` mode, `dense_rrf`, `bm25_rrf`, `entity_graph_rrf`, `replacement_rrf`, `temporal_rrf`, `neighbor_rrf` (inactive `*_rrf` keys omitted); in `'bm25_only'` mode, `bm25_norm`, `entity_boost`, `replacement_boost`, `temporal_boost`, `neighbor_boost` (inactive `*_boost` keys emit `0`).
  - `base_score` and split multipliers: `tier_multiplier`, `temporal_multiplier`, `kind_multiplier`, `density_multiplier`, `signal_multiplier`, `combined_multiplier`.
  - Rerank diagnostics: `rerank_status` (`'reranked' | 'tail_scaled' | 'not_in_rerank_pool' | 'no_ce_score' | 'skipped' | 'failed_open'`), optional `pre_rerank_score` (captured before reranking; omitted on early-return `'skipped'`/`'failed_open'` paths), optional `reranker_ce_score` (raw cross-encoder score when present), and optional `tail_scale` (present only when `rerank_status === 'tail_scaled'`). Omits redundant `final_score` because it duplicates `item.score`.
- `timings_ms` (`SearchStageTimingsMs`, always present): per-stage wall-clock latency breakdown in milliseconds with 13 keys: `total`, `parse`, `fts`, `temporal`, `embed`, `qdrant`, `dense_hydrate`, `dense_fallback`, `entity_graph`, `cosine_backfill`, `fusion`, `rerank`, and `post_process`. Because `embed` runs concurrently with `fts` and `temporal`, individual stage wall times can sum to more than `total`. For repeatable profiling, run `npx ts-node src/scripts/searchLatencyCheck.ts` (default isolated `:memory:` mode profiles BM25-only; pass `--url <baseUrl>` to profile the full hybrid dense path against a running service).
- If `store_meta` mismatches config, this returns `200` with
  `"degraded": "vector search unavailable: <what differs>"` and BM25 + Entity-Graph
  results. **It does not pretend to be healthy and does not silently drop the
  dense leg.**
- With `BRAIN_EMBED=none` it runs in `"mode": "bm25"` (FTS5 BM25 + Entity-Graph).

### `GET /notes` · `GET /files/:path/notes` · `GET /sessions` · `GET /trajectories` · `GET /observations` · `GET /failure-patterns`

List endpoints accept optional hierarchical and user filters (preserving exact
defaults when omitted):

| Endpoint | Default `include_ancestors` | Default `include_children` | Default `include_global` | Extra Params |
|---|---|---|---|---|
| `GET /notes` | `true` | `false` | `true` | `scope`, `project_id`, `user_id`, `type`, `concept`, `file_path`, `exclude_expired` (default `false`), `limit`, `offset` |
| `GET /files/:path/notes` | `true` | `false` | `true` | `project_id`, `user_id`, `exclude_expired` (default `false`), `limit` |
| `GET /sessions` | `true` | `false` | `false` | `project_id`, `user_id`, `status`, `agent_name`, `limit` |
| `GET /actions` | `true` | `false` | `true` | `project_id`, `user_id`, `status`, `session_id`, `due_only`, `before`, `limit` |
| `GET /failure-patterns` | `true` | `false` | `true` | `project_id`, `task_type`, `user_id`, `limit` |
| `GET /trajectories` | `true` | `false` | `false` | `project_id`, `scope`, `user_id`, `task_type`, `success`, `rollup_source`, `limit`, `offset` |
| `GET /observations` | `true` | `false` | `false` | `project_id`, `scope`, `user_id`, `session_id`, `failed`, `limit`, `offset` |

### `GET /notes/hygiene`

Read-only server-side SQLite curated-note hygiene report (registered before `GET /notes/:id`). Accepts optional query parameters:
- `project_id` (optional project or hierarchical slug)
- `include_ancestors` (boolean, default `true`), `include_children` (boolean, default `false`), `include_global` (boolean, default `true`), `user_id`
- `limit` (integer `1..200`, default `50`), `overlap_limit` (integer `1..200`, default `50`), `as_of` / `now` (optional UTC ISO-8601 reference timestamp)

Returns:
- `expired`: active (`is_latest = 1`) notes with `valid_until IS NOT NULL AND valid_until <= now`.
- `sibling_head_conflicts`: active (`is_latest = 1`) notes sharing the same `supersedes` parent (catches concurrent or MCP `brain_save` forks).
- `potential_overlaps`: bounded single-SQL self-join over `note_files` (`idx_note_files_f`) matching active non-expired `scope = 'project'` notes with equal non-null `project_id`, identical `type`, and shared non-hot `file_path` (excluding hot files referenced by `> 4` active notes in the same project, labeled `"potential overlap"`).
- **Hierarchical & `global`/`unknown` handling**: `expired` and `sibling_head_conflicts` follow the requested project hierarchy (and include `global`/`unknown` notes when unfiltered); `potential_overlaps` strictly compare equal non-null `project_id` rows (never cross-joining subprojects, and excluding `global`/`unknown` notes).

### `POST /dashboard/api/notes/:id/retire` · `POST /dashboard/api/notes/:id/supersede`

CSRF-protected (`checkDashboardCsrf` — requires same-origin or `X-Requested-With` / JSON content-type) operator actions backing the Dashboard **Long Term** tab:
- `POST /dashboard/api/notes/:id/retire`: updates `valid_until` in place (Rule 5 metadata mutation precedent, no Qdrant re-embed). Defaults to current UTC ISO when omitted; never overwrites an already-past `valid_until` unless `{ "restore": true }` is explicitly passed for Dashboard undo-restore of a prior future `valid_until`; clamps to `valid_from` when `valid_from` is in the future; pass `{ "valid_until": null }` to clear expiry. Returns `200 { "note": ... }` or `404`.
- `POST /dashboard/api/notes/:id/supersede`: fork-guarded Rule 5 supersede wrapper (strictly inherits `parent.scope` and `parent.project_id`). Returns **`409 ALREADY_SUPERSEDED`** if the target note already has `is_latest = 0` (preventing double-click/stale UI forks), `404` if not found, or `201 { "note": ..., "superseded_id": "<id>" }`.

### `GET /notes/:id` · `GET /trajectories/:id` · `GET /observations/:id`

Single record. `404` if absent. Derived rows include their `sources`.

### `POST /notes`

Creates a curated note with explicit `scope` (`project | global | unknown`),
optional `user_id`, `agent_id`, `session_id`, `concepts`, `files`, `supersedes`,
and optional UTC ISO-8601 temporal fields `event_at`, `valid_from`, `valid_until`.

---

## Push injection

### `GET /inject`

Everything an agent should know *before* it starts, delivered without asking.
Automatically includes ancestor projects (`include_ancestors: true`) and global
context (`include_global: true`). Accepts `project_id`, `task_type`, `user_id`, `limit`.

```
GET /inject?project_id=acme/socials/calendar&task_type=migration&limit=5
```

```json
{
  "failure_patterns": [
    {"task_type":"migration","error_text":"SqliteError: FOREIGN KEY constraint failed",
     "count":4,"last_seen_at":1762...,"match_tier":"exact"}
  ],
  "prior_outcomes": [ ... recent trajectories, same task_type ... ],
  "ready_actions": [ ... open actions with status in ('ready','in_progress') ... ],
  "due_actions": [ ... open due/reminded actions not snoozed, with overdue flag ... ],
  "latest_session_summary": { ... most recent ended session with non-empty summary (ancestor fallback), or null ... },
  "lessons": [ ... scoped notes, type in ('lesson','bug','pattern') ... ],
  "notes": [ ... scoped notes, type in ('architecture','workflow','preference','fact') ... ],
  "formatted_warnings": "CRITICAL WARNINGS ...",
  "consolidation_warning": "..."
}
```

Counts come from `failure_patterns.count` (SQL), never from a model. Scope is the
named project, its ancestor projects, and `global`.

- `ready_actions`: Open (`ready` or `in_progress`) next actions ordered by priority (`urgent` → `high` → `normal` → `low`) then recency.
- `due_actions`: Open (`ready` or `in_progress`) actions whose `remind_at <= now` or `due_at <= now` and not snoozed (`snooze_until IS NULL OR snooze_until <= now`), with `overdue` and `match_tier` fields.
- `latest_session_summary`: Most recent ended session with a non-empty `summary` for the project (falling back through ancestor projects if none exist on the child, or global if `project_id` is omitted), or `null`.
- `lessons`: Scoped active non-expired (`excludeExpired: true`) notes with `type` in `('lesson', 'bug', 'pattern')`.
- `notes`: Scoped active non-expired (`excludeExpired: true`) notes with `type` in `('architecture', 'workflow', 'preference', 'fact')`.
- `formatted_warnings`: Pre-rendered `CRITICAL WARNINGS` block for prompt injection.

---

## Sessions (Short Term)

### `POST /sessions/start`

Starts a new session or reactivates an existing session if `id` already exists.
Accepts optional `user_id` and `agent_id`.

```json
{
  "id": "sess_optional",
  "scope": "project",
  "project_id": "acme/socials/calendar",
  "user_id": "alice",
  "agent_id": "planner-1",
  "agent_name": "claude-code",
  "cwd": "/path/to/repo"
}
```

`201` → `{ "session": { ... } }`

### `POST /sessions/:id/end`

Ends a session, setting `ended_at`, `status` (`active | paused | completed | abandoned`, default `completed`), `files_touched`, and `handoff_summary_id`. If `summary` is omitted, computes a deterministic arithmetic summary from `observations` (Rule 1).

`200` → `{ "session": { ... } }` · `404` if not found.

### `GET /sessions`

Lists sessions. Query parameters: `project_id`, `include_ancestors` (default `true`), `include_children` (default `false`), `include_global` (default `false` when `project_id` is set), `user_id`, `status`, `agent_name`, `limit` (default `50`, max `200`).

`200` → `{ "sessions": [ ... ] }`

### `GET /sessions/:id`

Returns full session details with linked records:

`200` → `{ "session": { ... }, "observations": [ ... ], "notes": [ ... ], "actions": [ ... ] }` · `404` if not found.

### `GET /sessions/:id/replay`

Returns a chronological replay timeline of `observation`, `note`, and `action` items associated with the session:

`200` → `{ "session": { ... }, "timeline": [ { "kind": "observation|note|action", "timestamp": "...", "id": "...", "title": "...", "detail": "...", "meta": { ... } } ] }` · `404` if not found.

---

## Next Actions & Proactive Reminders (Short Term)

### `POST /actions`

Creates a Next Action (with optional scheduling/recurrence) and explicit 3-state `scope` (`project` requires `project_id`).

```json
{
  "title": "Publish weekly social calendar",
  "description": "Verify asset links before Monday send",
  "scope": "project",
  "project_id": "acme/socials/calendar",
  "user_id": "alice",
  "agent_id": "scheduler-1",
  "session_id": "sess_...",
  "status": "ready",
  "priority": "high",
  "blocked_reason": null,
  "files": ["src/app.ts"],
  "due_at": "2026-12-01T15:00:00Z",
  "remind_at": "2026-12-01T14:00:00Z",
  "recurrence": "P1W",
  "snooze_until": null
}
```

- `status`: `ready | blocked | in_progress | done | dismissed` (default `ready`)
- `priority`: `low | normal | high | urgent` (default `normal`)
- `recurrence`: 5-field UTC cron (`0 9 * * 1`), macro (`@hourly | @daily | @midnight | @weekly | @monthly | @yearly | @annually`), or ISO-8601 duration (`P1D`, `P1W`, `P1M`, `PT2H`)

`201` → `{ "action": { ... } }`

### `GET /actions`

Lists Next Actions ordered by priority (`urgent` → `high` → `normal` → `low`), then `created_at DESC`. Query parameters: `project_id`, `include_ancestors` (default `true`), `include_children` (default `false`), `include_global` (default `true`), `user_id`, `status`, `session_id`, `due_only` (`true | 1`), `before` (ISO-8601), `limit` (default `50`, max `200`).

`200` → `{ "actions": [ ... ] }`

### `GET /actions/due`

Lists open (`ready` or `in_progress`) actions whose `remind_at <= cutoff` or `due_at <= cutoff` and not snoozed (`snooze_until IS NULL OR snooze_until <= cutoff`), ordered by earliest `COALESCE(remind_at, due_at)` ASC then priority. Query parameters: `project_id`, `include_ancestors` (default `true`), `include_children` (default `false`), `include_global` (default `true`), `user_id`, `before` (ISO-8601, defaults to now), `unreminded_only`, `cooldown_ms` (or `cooldown` e.g. `30m`), `limit`.

`200` → `{ "actions": [ ... ] }` (each item includes `match_tier` and `overdue`).

### `POST /actions/reminders/check`

Evaluates due unreminded actions (`unremindedOnly: true`, respecting `cooldown_ms` / `cooldown`) and, unless `dry_run: true`, atomically stamps `last_reminded_at` in SQLite. Accepts JSON body: `project_id`, `include_ancestors`, `include_children`, `include_global`, `user_id`, `before`, `cooldown_ms` / `cooldown`, `dry_run`, `limit`.

`200` → `{ "checked_at": "...", "reminders": [ ... ], "marked_count": 2 }`

### `POST /actions/reminders/ack`

Acknowledges delivered reminders (e.g. after webhook delivery in `neuralbrain reminders check --webhook <url>`) by stamping `last_reminded_at` on the specified action IDs. Body: `{ "ids": ["act_..."], "reminded_at": "..." }` (`reminded_at` optional, defaults to now).

`200` → `{ "updated": 1, "reminded_at": "..." }` · `400 SCHEMA_INVALID` if `ids` is missing/not an array.

### `PATCH /actions/:id`

Updates an existing Next Action (`scope`, `project_id`, `user_id`, `agent_id`, `title`, `description`, `status`, `priority`, `blocked_reason`, `files`, `due_at`, `remind_at`, `recurrence`, `snooze_until`, `resolved_by_session_id`). Automatically sets `resolved_at` when `status` transitions to `done` or `dismissed`. When transitioning to `done` on an action with `recurrence`, atomically spawns the next `'ready'` occurrence (`next_occurrence` in response, linked via `parent_action_id`, preserving `due_at - remind_at` lead time).

`200` → `{ "action": { ... } }` · `404` if not found.

---

## Knowledge Graph & Persistent Entities

### `GET /graph`

Returns a scoped knowledge graph built from SQLite notes, lessons, concepts, files, sessions, actions, persistent entities, summaries, and `entity_edges` / `summary_sources`, with 1..3 hop cross-subproject BFS traversal. Query parameters: `project_id`, `scope`, `include_ancestors` (default `true`), `include_children` (default `false`), `include_global` (default `false`), `depth` (`1..3`, default `1`), `node_id`, `entity_type`, `relation`, `user_id`, `limit` (default `80`, max `200`).

```json
{
  "nodes": [
    { "id": "...", "type": "note|lesson|concept|file|session|action|summary|entity|observation|trajectory", "label": "...", "scope": "...", "project_id": "...", "entity_type": "...", "external_ref": "...", "match_tier": "...", "meta": {} }
  ],
  "edges": [
    { "source": "...", "target": "...", "type": "has_concept|touches_file|supersedes|from_session|cites_source|part_of|depends_on|references|owns|produced_by|blocks|related_to|..." }
  ],
  "stats": { "nodeCount": 0, "edgeCount": 0 }
}
```

### `POST /graph/entities`

Creates or updates a persistent entity node with explicit Rule 4 scope, secret redaction, deduplication on `(scope/project_id, entity_type, lower(name))`, and atomic `embed_queue` enqueueing.

```json
{
  "scope": "project",
  "project_id": "acme/socials/generator",
  "entity_type": "asset",
  "name": "Q4 Launch Video",
  "description": "Primary hero asset",
  "external_ref": "s3://acme-assets/q4-launch.mp4",
  "metadata": { "format": "mp4" },
  "user_id": "alice"
}
```

`201` → `{ "entity": { ... } }`

### `GET /graph/entities` · `GET /graph/entities/:id`

- `GET /graph/entities`: Lists entities with hierarchical filters (`project_id`, `scope`, `include_ancestors`, `include_children`, `include_global`, `entity_type`, `external_ref`, `user_id`, `limit`). `200` → `{ "entities": [ ... ] }`.
- `GET /graph/entities/:id`: Returns `{ "entity": { ... } }` or `404 NOT_FOUND`.

### `POST /graph/edges`

Creates or updates a directed edge in `entity_edges` (supports cross-subproject links; auto-resolves `source_type` / `target_type` when omitted).

```json
{
  "source_id": "note_123",
  "target_id": "ent_456",
  "relation": "references",
  "metadata": { "role": "hero" }
}
```

`201` → `{ "edge": { ... } }`

### `DELETE /graph/edges` · `DELETE /graph/edges/:id`

- `DELETE /graph/edges`: Unlinks edges matching body or query `{ id, source_id, target_id, relation }`. `200` → `{ "deleted": 1 }`.
- `DELETE /graph/edges/:id`: Unlinks a single edge by ID. `200` → `{ "deleted": 1 }` or `404 NOT_FOUND` if absent.

### `GET /dashboard/api/graph` & Dashboard BFF Endpoints

Dashboard BFF endpoints (cookie/Bearer auth + CSRF protection on writes):
- `POST /dashboard/api/notes/:id/retire` · `POST /dashboard/api/notes/:id/supersede` (see Notes section above)
- `GET /dashboard/api/graph` (same params/payload as `GET /graph`)
- `GET /dashboard/api/graph/entities` · `POST /dashboard/api/graph/entities`
- `POST /dashboard/api/graph/edges` · `DELETE /dashboard/api/graph/edges`
- `GET /dashboard/api/actions/due`
- `POST /dashboard/api/embed-queue/retry-failed` · `DELETE /dashboard/api/embed-queue/failed`
- `DELETE /dashboard/api/failure-patterns/:id` · `POST /dashboard/api/failure-patterns/prune`

---

## Consolidation

### `GET /consolidate/candidates`

What needs consolidating. Returns claimable work with a lease so two producers
cannot process the same window. Supports optional `project_id`, `limit`,
`lease_duration_sec`, and `exclude_sessions` (comma-separated list of up to 200
session IDs to skip).

```json
{"candidates":[{"lease_id":"l-77","kind":"session","session_id":"s-4410",
  "observation_ids":["obs_1","..."],"expires_at":1762...}]}
```

### `POST /consolidate/leases/:leaseId/release`

Releases an active consolidation lease early so another worker can claim the
window immediately. Returns `{ "ok": true, "lease_id": "...", "released": true|false }`.

### `POST /consolidate/run`

Triggers server-side consolidation for pending sessions using the configured
`vendor` or `remote` generative tier. Accepts `{ project_id?, limit?, lease_duration_sec?, tier?: "vendor" | "remote" }`. Returns `200` with the run report, or `400` if the tier is invalid or misconfigured.

### `POST /consolidate/summaries`

Accepts a summary. **This is the verification gate** — see `docs/CONTRACTS.md`.

```json
{
  "lease_id": "l-77",
  "outcome": null,
  "claims": [{"text":"...","source_ids":["obs_1","obs_3"]}],
  "producer_tier": "agent",
  "producer_model": null,
  "prompt_version": "extract-v1"
}
```

`201` on pass. `422` on failure, with the specific reason, and the payload goes
to `dead_letters` against that producer. Never stored unverified.

`outcome` submitted by a producer is **ignored** and recomputed from the source
rows. It is accepted in the payload only so the same contract serves agents that
cannot omit it.

> [!NOTE]
> **`BRAIN_AI_SUMMARIZE` Placeholder**: `BRAIN_AI_SUMMARIZE` is an explicit configuration placeholder (reserved for future session-level workers; currently no separate table or leasing surface exists for session-level summaries aside from `/consolidate/*`). It inherits `BRAIN_AI`.

---

## Operations

### `GET /health`

No auth, no rate limit. Reports honestly:

```json
{"status":"ok","db":"ok","qdrant":"ok","embed_queue_pending":12,"resource_warnings":0,
 "store_meta":{"match":true,"embed_model_id":"nomic-embed-text-v1.5","embed_dim":512}}
```

`store_meta.match: false` makes `status` `"degraded"`, never `"ok"`. `resource_warnings` is an additive count of active D26 memory warnings; resource warnings never alter `status` or the HTTP `200` status code (detailed telemetry lives behind authenticated `GET /diagnostics/resources`).

### `POST /maintenance/cleanup`

Archive and delete per retention settings, in a transaction. Returns counts. A
summarised observation archives rather than deletes when
`BRAIN_KEEP_SUMMARIZED_SOURCES=1`, so derived rows keep verifiable sources.

### `POST /maintenance/rollup-sweep`

Rolls up abandoned sessions: any `session_id` whose newest observation is older
than `BRAIN_ROLLUP_IDLE_MINUTES` (default 30) and which has no trajectory.
Arithmetic only. Idempotent — it selects on "no trajectory exists", so running it
twice is a no-op. Takes optional `idle_minutes` and `limit`; `400` on a
non-positive `idle_minutes`. Returns counts.

Exists because a client that crashes mid-task never sends the explicit rollup
signal, so without this its observations are captured and then never used — never
part of a failure pattern or a prior outcome. A later explicit signal replaces
the swept row.

### `POST /maintenance/reembed`

Starts or resumes a re-embed. Builds a new collection, drains `embed_queue` with
`target` set to it, moves the Qdrant alias on completion, updates `store_meta`
last. `GET` the same path for progress. Resumable: a crash continues from the
queue. The old collection is kept until explicitly dropped.

### `POST /maintenance/rederive`

Batched, cursor-resumable, idempotent maintenance endpoint that recomputes
additive derived columns (`condensed_text`, `resolved_dates_json`, `signal_tags`,
`pair_id`, `turn_index`) on existing `observations` and (when `include_archive`
is `true`) `observations_archive`, and refreshes deterministic entity links on
live `observations` only (cleaning stale auto-extracted edges while preserving
manually created edges). Never mutates raw `input` or `output` (Rules 2 & 6).

```json
{
  "batch_size": 200,
  "cursor": null,
  "include_archive": true,
  "scope": "project",
  "project_id": "neuralbrain",
  "dry_run": false
}
```

- `batch_size`: optional finite number (`1..1000`, default `200`).
- `cursor`: optional opaque pagination cursor (`"live:<id>"` or `"archive:<id>"`); omit or `null` to start from the beginning.
- `include_archive`: optional boolean (default `true`); when `true`, processes `observations_archive` stored columns after the live phase finishes (no entity extraction on archived rows).
- `scope` / `project_id`: optional scope filters to restrict re-derivation.
- `dry_run`: optional boolean (default `false`); computes counts without writing to SQLite.

`200` →

```json
{
  "processed_live": 200,
  "updated_live": 142,
  "processed_archive": 0,
  "updated_archive": 0,
  "pairs_assigned": 64,
  "entities_relinked": 38,
  "stale_edges_removed": 5,
  "next_cursor": "live:obs_...",
  "done": false,
  "dry_run": false
}
```

- `updated_live` and `updated_archive` are **per-page** counters for rows modified in the current batch call (repeat with `next_cursor` until `done: true`).
- Session turn-pair assignment runs atomically per session; in mixed pre/post-upgrade sessions, existing non-null `turn_index` values are preserved and only rows with `turn_index IS NULL` receive new sequential indexes appended after the session's max existing `turn_index` (rows without a `session_id` remain `NULL`).

### `POST /maintenance/rename-project`

Renames a `project_id` across SQLite tables (`observations`, `observations_archive`, `trajectories`, `trajectory_archive`, `notes`, `failure_patterns`, `sessions`, `actions`, `summaries`, `entities`, `consolidation_leases`) and updates `project_id` / `project_ancestors` payloads in Qdrant. Body: `{ "from_project_id": "...", "to_project_id": "..." }`.

### `POST /maintenance/backup`

Creates a corruption-safe atomic online SQLite snapshot inside `<dbDir>/backups/` (`path.dirname(path.resolve(getDbPath())) + '/backups'`, aligning automatically with Docker's `/app/data` bind mount).

- **Authentication & CSRF**: Requires a verified API key identity (either `Authorization: Bearer <key>` or a signed `brain_session` cookie). Returns `403 FORBIDDEN` when `BRAIN_REQUIRE_API_KEY=0` leaves `req.apiKeyId` unset or during unkeyed `bootstrap-claim` / `dashboard-session` states. Also explicitly requires the `X-Requested-With` header for **all** callers (including Bearer API key clients; returns `403 CSRF_REJECTED` if omitted).
- **Atomicity & Safety**: Creates `<dbDir>/backups` with `0700` permissions, sweeps orphan `*.db.tmp*` files left by prior crashes, verifies free disk space (`507 INSUFFICIENT_DISK_SPACE` if low), executes `VACUUM INTO '<escapedTmp>'` synchronously on the single writer connection (brief WAL backpressure per Rule 3), sets `0600` file permissions, verifies `PRAGMA integrity_check` via a read-only handle, and atomically `rename()`s into `brain-YYYYMMDD-HHMMSS[-N].db`. Returns `400 MEMORY_DB_UNSUPPORTED` for `:memory:` databases and `409 BACKUP_IN_PROGRESS` on concurrent backup attempts. Note: raw SQLite snapshots are byte-for-byte database copies and therefore contain `api_keys` hashes.
- **Retention**: Keeps the newest `BRAIN_BACKUP_KEEP` snapshots (default `7`, clamped to `1..365`) and prunes older snapshots. Emits a structured `backup_created` audit log entry.

`201` →

```json
{
  "name": "brain-20261218-041500.db",
  "size_bytes": 245760,
  "created_at": "2026-12-18T04:15:00.000Z",
  "sha256": "...",
  "pruned": [],
  "retention_keep": 7
}
```

### `GET /maintenance/backups`

Lists available SQLite snapshots in `<dbDir>/backups/` sorted newest-first. Requires a verified API key identity (`403 FORBIDDEN` without one; `400` for `:memory:`).

`200` → `{ "backups": [{ "name": "brain-20261218-041500.db", "size_bytes": 245760, "created_at": "..." }] }`

### `GET /maintenance/backups/:name`

Streams a verified SQLite backup file as `application/octet-stream` (`Content-Disposition: attachment`, `Cache-Control: no-store`).

- Validates `:name` strictly against `^brain-\d{8}-\d{6}(-\d+)?\.db$` (`400 INVALID_BACKUP_NAME` on traversal or malformed names, `404 NOT_FOUND` if missing).
- Requires a verified API key identity (Bearer key or signed `SameSite=Strict` `brain_session` cookie) and emits an explicit `backup_downloaded` audit log entry.

### `GET /maintenance/export`

Complete cursor-paged read-only export (no SQLite `list*` limit clamping, zero `embedding` BLOBs, and strictly excludes `api_keys`). Requires a verified API key identity (`403 FORBIDDEN` without one).

Query parameters:
- `format`: `'json'` (default) or `'markdown'` (`400 SCHEMA_INVALID` otherwise).
- `project` (alias `project_id`): optional normalized project ID.
  - **When `project` is supplied**: exports only that project (`includeGlobal: false`, `includeChildren: false`, `includeAncestors: false` by default, `onlyLatest: true` by default — excluding `global`, `unknown`, children, and siblings).
  - **When `project` is omitted**: exports **all scopes** (`project`, `global`, and `unknown`).
- `include_ancestors`: optional boolean (default `false`); applies only when `project` is supplied (ignored when `project` is omitted) to also include ancestor project records.
- `include_superseded`: optional boolean (default `false`); when `true`, includes historical `is_latest = 0` versions of notes and summaries.

JSON payload includes `notes` (with `concepts` and `files`), flat `note_concepts` and `note_files`, `actions`, `entities`, `entity_edges` (filtered strictly to edges where **both** `source_id` and `target_id` are in the exported entity set), `sessions`, `trajectories`, `summaries` (with `claims` and `sources`), and `failure_patterns`. High-volume raw `observations`, `dead_letters`, `embedding` BLOBs, and `api_keys` are excluded.

### `POST /maintenance/import`

Unified single-writer import pipeline (`src/import/importService.ts`) used by the `neuralbrain import` CLI, the Dashboard UI, and `npm run migrate:agentmemory`. Defaults to **`dry_run: true`** (preview mode, zero DB writes).

Request body:
- `source`: `'agentmemory'` (default) | `'mcp-memory-json'` | `'generic'`
- `dry_run`: boolean (default `true`; pass `false` to write)
- `default_scope`: `'project'` | `'global'` | `'unknown'` (default `'unknown'`, Rule 4 fallback when a record omits scope/project)
- `default_project`: string or `null` (required when `default_scope === 'project'`)
- `raw`: raw JSON object, array, or JSONL string for service-side normalization
- `source_url`: `http:` or `https:` URL fetched server-side when `raw` and `records` are omitted (SSRF-hardened against link-local/cloud metadata IPs and hosts; 10 MB limit)
- `records`, `entities`, `edges`, `malformed`: pre-normalized payloads sent by the host CLI
- `import_entities`: boolean (default `true`, for `mcp-memory-json`)
- `map`: field mapping object (`{ id, title, content, type, scope, project, concepts, files, author, created_at, updated_at }`) for `generic` JSON/JSONL imports
- `preview_limit`: max preview rows returned (default `100`, max `500`)

Guarantees:
- Routes every created note through `createNote` (`resolveScope`, `project_id` normalization, `redactSecrets`, `embed_queue`, and all 7 note types including `lesson`).
- Enforces Rule 4 explicit scope: uses source scope/project if present, otherwise `default_scope`/`default_project`, falling back to `'unknown'` (never inferred from file paths).
- Drops external scoring fields (`strength`, `importance`, `score`, `confidence`) per Rule 6.
- Routes malformed records to `dead_letters` (`source = 'import'`) when `dry_run: false` (Rule 3).
- Idempotent via `import_sources` `(source, source_id)` with deterministic `note_<sha256>` IDs; for `agentmemory`, existing legacy rows with matching raw ID and title are recorded in `import_sources` and reported as `skipped_legacy` without mutating the existing row.

Response (`200`):

```json
{
  "dry_run": true,
  "source": "agentmemory",
  "total_read": 12,
  "imported": 0,
  "would_import": 10,
  "skipped_duplicate": 1,
  "skipped_legacy": 1,
  "failed": 0,
  "entities_imported": 0,
  "edges_imported": 0,
  "project_scoped": 6,
  "global_scoped": 2,
  "unknown_scoped": 2,
  "preview": [],
  "errors": [],
  "totalRead": 12
}
```

### `POST /dashboard/api/migrate`

Thin CSRF-protected alias of `POST /maintenance/import` (`src/routes/dashboard.ts`). Shares the same request/response contract (including `dry_run: true` by default and the `totalRead` legacy alias) and requires a valid dashboard session + CSRF header.

### `neuralbrain restore` CLI (Offline Only)

Restoring a SQLite backup is strictly an offline CLI operation (`src/scripts/restore.ts`) to preserve Rule 2's single-writer WAL invariant:

```bash
neuralbrain stop
neuralbrain restore ~/.neuralbrain/data/backups/brain-20261218-041500.db [--target <db-path>]
neuralbrain start
curl -X POST http://127.0.0.1:3737/maintenance/reembed -H "Authorization: Bearer $BRAIN_API_KEY"
```

- Resolves the target database from `--target`, `DATABASE_URL`, `BRAIN_DATA_DIR/brain.db`, or `~/.neuralbrain/data/brain.db`.
- Refuses to run if the service is active (checks host PID file, `/health`, and Docker Compose container state in `docker` / `qdrant-docker` modes). Never opens the live `brain.db`.
- Opens `<backup-path>` read-only to verify `PRAGMA integrity_check` and warns cleanly if `store_meta.schema_version` is newer than supported.
- Moves `brain.db`, `brain.db-wal`, and `brain.db-shm` (whichever exist) together under a unique timestamped `brain.db.pre-restore-<ts>` suffix before copying, re-verifying, and atomically renaming the backup into place.
- Restored `api_keys` replace previous live keys and invalidate existing dashboard browser sessions via key-version mismatch (`src/middleware/auth.ts`).

### `neuralbrain hygiene check` CLI

Read-only host-side missing-file check (`src/cli.ts`, HTTP-only — never opens SQLite directly):
- `neuralbrain hygiene check [--project <id>] [--json]`
- Resolves the explicit repository root via `.brainrc`/`.brain.json` or `.git`, fetches `GET /notes` with `scope=project`, `include_global=false`, `include_ancestors=false`, `include_children=false` (paginating past the 200-row limit), skips already-expired notes, normalizes paths against the repo root, and rejects `..` path escapes and symlinks resolving outside the repo root.
- Exits `0` when clean, `1` when missing/unsafe file paths are found, or `2` on operational/argument errors (retiring/superseding stays in the Operator Dashboard).

### `neuralbrain reminders check` CLI

HTTP-only CLI command (`src/cli.ts`) for cron or webhook-based reminder delivery (never opens SQLite directly):
- `neuralbrain reminders check [--json] [--webhook <url>] [--project <id>] [--include-children] [--no-ancestors] [--no-global] [--cooldown <dur>] [--dry-run] [--limit <n>]`
- Without `--webhook`: calls `POST /actions/reminders/check`.
- With `--webhook`: calls `POST /actions/reminders/check` with `dry_run: true`, POSTs `{ event: "neuralbrain.reminders.due", checked_at, count, reminders }` to the webhook URL, and calls `POST /actions/reminders/ack` only if the webhook returns HTTP 2xx and `--dry-run` is not set.

### `neuralbrain import` CLI

Host-side detection and HTTP-only import (`src/cli.ts`, never opens SQLite directly):
- `neuralbrain import detect [--url <agentmemory-url>] [--json]` — scans the host for known external memory stores (AgentMemory live URL `http://127.0.0.1:3113/memories?limit=1000` or `AGENTMEMORY_SNAPSHOT_PATH` / common local snapshot/MCP `memory.json` paths).
- `neuralbrain import preview --source <agentmemory|mcp-memory-json|generic> [--file <path> | --url <url>] [--api-url <url>] [--map k=v,...] [--scope <project|global|unknown>] [--project <id>] [--no-entities] [--json]` — normalizes on the host and POSTs to `POST /maintenance/import` with `dry_run: true`.
- `neuralbrain import run --source <agentmemory|mcp-memory-json|generic> [--file <path> | --url <url>] [--api-url <url>] [--map k=v,...] [--scope <project|global|unknown>] [--project <id>] [--no-entities] [--yes] [--batch-size <n>] [--json]` — defaults to dry-run; pass `--yes` (`-y`) to apply writes in chunked batches (`1..500`, default `200`).
- `npm run migrate:agentmemory` (`src/scripts/migrateAgentMemory.ts`) — HTTP-only compatibility wrapper delegating to `POST /maintenance/import` (honors `AGENTMEMORY_SNAPSHOT_PATH`, live-URL-then-snapshot fallback, defaults to dry-run, pass `--yes` to write).

### `GET /maintenance/api-keys`

Lists active API keys (`id`, `name`, `created_at`, `last_used_at`, `expires_at`).
Strictly omits raw keys and hashes for security.

### `POST /maintenance/api-keys`

Creates a new API key via the single-writer database connection.
Accepts `{ name?: string, expires_in_seconds?: number }`.
Returns `{ id, name, key: rawKey, created_at, expires_at }` with status `201`.
The raw key is returned only upon creation and cannot be retrieved again.

### `DELETE /maintenance/api-keys/:id`

Revokes/deletes an active API key by its `id`. Subsequent requests using this key
fail with `401 Unauthorized`.

### `GET /diagnostics/store`

Read-only inspection of the service's own connection, so `neuralbrain doctor`
never has to open the database file:

```json
{"db":{"ok":true,"journal_mode":"wal"},
 "schema":{"aligned":true,"issues":[]},
 "counts":{"dead_letters":0,"unknown_scope_notes":0,"notes":84,"trajectories":118,"observations":6742}}
```

`schema.issues` includes `PRAGMA foreign_keys is not active` when the service
connection runs without foreign keys.

### `GET /diagnostics/ai`

Runs the conformance fixtures against each configured function and reports
pass/fail per assertion with offending values. Backs `neuralbrain doctor --ai`.

Must never be able to report "N/M passing" and "all checks passing" in the same
response, a failure common to memory-tool health checks. One verdict, computed once.

### `GET /diagnostics/ai-config`

Returns the active AI configuration (`describeAiConfig()`), `auto_consolidate`
settings (`enabled`, `provider`, `interval_ms`, `batch_size`), and
`circuit_breakers` state.

### `GET /diagnostics/resources`

Authenticated (`401` without a valid API key). Reports container/host memory
limits, available memory, live process RSS, active embedder steady-state RSS
floor (`budget_bytes`), and actionable D26 memory warnings:

```json
{
  "limit_bytes": 1610612736,
  "limit_source": "process_constrained",
  "mem_available_bytes": 780140544,
  "rss_bytes": 901775360,
  "embed_tier": "local",
  "embed_model": "nomic",
  "budget_bytes": 901775360,
  "warnings": []
}
```

- **Memory limit resolution**: checks Node `process.constrainedMemory()` first, then Linux cgroup v2 (`/sys/fs/cgroup/memory.max`), cgroup v1 (`/sys/fs/cgroup/memory/memory.limit_in_bytes`), and standalone host total RAM (`host_total`). Available memory uses `process.availableMemory()` with `/proc/meminfo` (`MemAvailable`) fallback (never `os.freemem()`).
- **Steady-state floors** (measured total RSS from `docs/EMBEDDER.md:91-103`): `local` + `nomic` ≈ 860 MiB; `local` + `minilm` ≈ 700 MiB; `none`/`remote`/`vendor`/`local-gpu` report `budget_bytes: null`.
- **Warning checks**:
  - `MEMORY_BUDGET_TIGHT`: emitted when `budget_bytes > 80%` of `limit_bytes` (default Compose `1536M` + `nomic` ≈ 56% stays silent).
  - `MEMORY_RSS_HIGH`: emitted when live `rss_bytes > 85%` of `limit_bytes` (`critical` above 95%). Note: `rss_bytes` measures live process RSS and excludes page cache or mmap pages counted by cgroup limits, so `MEMORY_RSS_HIGH` is a conservative live-RSS signal rather than total cgroup working set.
  - Each warning includes `{ code, severity, message, remediation }` with concrete steps (raising `deploy.resources.limits.memory` in `docker-compose.yml`, switching `BRAIN_EMBED` to `remote`/`vendor`/`none`, or adjusting `.wslconfig` on WSL2).

---

## Error shape

```json
{"error": {"code": "SCOPE_REQUIRED", "message": "...", "trace_id": "..."}}
```

| Status | Meaning |
|---|---|
| `400` | malformed request |
| `401` | missing/invalid key |
| `404` | no such record |
| `422` | failed the verification gate (consolidation only) |
| `429` | rate limited — **never reachable on capture paths** |
| `503` | database unavailable |

`500` must not be returned for a swallowed exception. The inherited code's
`catch (e) {}` in the failure-pattern path is the pattern to avoid: every
handled error logs with its `trace_id`.
