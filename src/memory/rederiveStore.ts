import { getDb } from '../lib/db';
import { transaction } from '../lib/sqlite';
import { parseTimestampMs } from '../lib/recurrence';
import { clampLimit, optionalString } from '../lib/validation';
import { normalizeProjectId, resolveScope } from '../lib/scope';
import {
  deriveObservationFields,
  ObservationKind,
  ObservationScope,
} from './observationStore';
import {
  extractDeterministicEntities,
  extractAndLinkObservationEntities,
  extractReplacementTransitions,
} from '../learning/deterministicExtractor';

const DEFAULT_REDERIVE_BATCH_SIZE = 200;
const MAX_REDERIVE_BATCH_SIZE = 1000;
const AUTO_EXTRACTOR_METADATA_JSON = '{"source":"deterministic_extractor"}';

export interface RederiveOptions {
  batchSize?: number;
  cursor?: string | null;
  includeArchive?: boolean;
  scope?: ObservationScope | string | null;
  projectId?: string | null;
  dryRun?: boolean;
}

export interface RederiveResult {
  processed_live: number;
  updated_live: number;
  processed_archive: number;
  updated_archive: number;
  pairs_assigned: number;
  entities_relinked: number;
  stale_edges_removed: number;
  next_cursor: string | null;
  done: boolean;
  dry_run: boolean;
}

interface StoredObservationRow {
  id: string;
  scope: ObservationScope;
  project_id: string | null;
  user_id: string | null;
  agent_id: string | null;
  session_id: string | null;
  kind: ObservationKind;
  tool_name: string | null;
  file_path: string | null;
  input: string | null;
  output: string | null;
  condensed_text: string | null;
  resolved_dates_json: string | null;
  signal_tags: string | null;
  pair_id: string | null;
  turn_index: number | null;
  event_at: string | null;
  created_at: number;
}

interface SessionOrderRow {
  rowid: number;
  id: string;
  kind: ObservationKind;
  pair_id: string | null;
  turn_index: number | null;
  event_at: string | null;
  created_at: number;
}

interface ExistingMentionEdgeRow {
  edge_id: string;
  entity_id: string;
  edge_metadata_json: string | null;
  entity_type: string | null;
  name: string | null;
  entity_metadata_json: string | null;
}

interface ParsedCursor {
  phase: 'live' | 'archive';
  afterId: string | null;
}

function makeSchemaInvalidError(message: string): Error {
  const err = new Error(message);
  (err as { code?: string }).code = 'SCHEMA_INVALID';
  return err;
}

function parseCursor(rawCursor: string | null): ParsedCursor {
  if (!rawCursor) {
    return { phase: 'live', afterId: null };
  }
  if (rawCursor.startsWith('live:')) {
    const afterId = rawCursor.slice('live:'.length);
    return { phase: 'live', afterId: afterId === '' ? null : afterId };
  }
  if (rawCursor.startsWith('archive:')) {
    const afterId = rawCursor.slice('archive:'.length);
    return { phase: 'archive', afterId: afterId === '' ? null : afterId };
  }
  throw makeSchemaInvalidError("Invalid cursor format; expected 'live:<id>' or 'archive:<id>'");
}

function normalizedRowTimestampMs(row: { event_at: string | null; created_at: number }): number {
  if (row.event_at !== null && row.event_at !== undefined) {
    const parsed = parseTimestampMs(row.event_at);
    if (parsed !== null) {
      return parsed;
    }
  }
  const createdMs = parseTimestampMs(row.created_at);
  return createdMs ?? 0;
}

function computeSessionTurnAssignments(
  sessionId: string,
  rows: SessionOrderRow[]
): Map<string, { turnIndex: number; pairId: string | null }> {
  let maxExistingTurn = -1;
  const missingTurnRows: SessionOrderRow[] = [];

  for (const row of rows) {
    if (typeof row.turn_index === 'number' && Number.isFinite(row.turn_index)) {
      if (row.turn_index > maxExistingTurn) {
        maxExistingTurn = row.turn_index;
      }
    } else {
      missingTurnRows.push(row);
    }
  }

  // Only fill turn_index on rows where turn_index IS NULL, ordered by normalized
  // timestamp with rowid ASC as tie-breaker so same-second batches preserve insertion order.
  missingTurnRows.sort((a, b) => {
    const tsDiff = normalizedRowTimestampMs(a) - normalizedRowTimestampMs(b);
    if (tsDiff !== 0) return tsDiff;
    return a.rowid - b.rowid;
  });

  const effectiveTurnById = new Map<string, number>();
  for (const row of rows) {
    if (typeof row.turn_index === 'number' && Number.isFinite(row.turn_index)) {
      effectiveTurnById.set(row.id, row.turn_index);
    }
  }
  let nextTurnIndex = maxExistingTurn + 1;
  for (const row of missingTurnRows) {
    effectiveTurnById.set(row.id, nextTurnIndex++);
  }

  const ordered = [...rows].sort((a, b) => {
    const turnDiff = (effectiveTurnById.get(a.id) ?? 0) - (effectiveTurnById.get(b.id) ?? 0);
    if (turnDiff !== 0) return turnDiff;
    return a.rowid - b.rowid;
  });

  // Never overwrite or null out an existing non-null pair_id or turn_index.
  const assignments = new Map<string, { turnIndex: number; pairId: string | null }>();
  for (const row of ordered) {
    assignments.set(row.id, {
      turnIndex: effectiveTurnById.get(row.id) ?? 0,
      pairId: row.pair_id ?? null,
    });
  }

  // Pair each unpaired response with the most recent preceding unpaired prompt in the session,
  // allowing intervening tool_call observations while preventing a prompt from pairing across
  // another prompt or a second response.
  let pendingPrompt: { row: SessionOrderRow; turn: number } | null = null;
  for (let i = 0; i < ordered.length; i++) {
    const row = ordered[i];
    const turn = effectiveTurnById.get(row.id) ?? i;
    if (row.kind === 'prompt') {
      pendingPrompt = { row, turn };
    } else if (row.kind === 'response') {
      if (pendingPrompt) {
        const expectedPairId = `pair_${sessionId}_${pendingPrompt.turn}`;
        const promptEligible =
          pendingPrompt.row.pair_id === null || pendingPrompt.row.pair_id === expectedPairId;
        const responseEligible = row.pair_id === null || row.pair_id === expectedPairId;
        if (promptEligible && responseEligible) {
          assignments.set(pendingPrompt.row.id, {
            turnIndex: pendingPrompt.turn,
            pairId: expectedPairId,
          });
          assignments.set(row.id, { turnIndex: turn, pairId: expectedPairId });
        }
      }
      pendingPrompt = null;
    }
  }

  return assignments;
}

function buildFilterClause(
  scope: ObservationScope | null,
  projectId: string | null
): { conditions: string[]; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (scope !== null) {
    conditions.push('scope = ?');
    params.push(scope);
  }
  if (projectId !== null) {
    conditions.push('project_id = ?');
    params.push(projectId);
  }

  return { conditions, params };
}

/**
 * Batched, resumable, idempotent recomputation of derived observation fields
 * (`condensed_text`, `resolved_dates_json`, `signal_tags`, `pair_id`, `turn_index`)
 * across `observations` and (when `includeArchive !== false`) `observations_archive`,
 * plus stale `'mentions'` entity-edge cleanup and deterministic entity re-linking
 * on live `observations` only.
 *
 * Raw `input` and `output` are never modified (Rules 2 & 6).
 */
export function rederiveObservations(options?: RederiveOptions): RederiveResult {
  const batchSize = clampLimit(
    options?.batchSize,
    DEFAULT_REDERIVE_BATCH_SIZE,
    MAX_REDERIVE_BATCH_SIZE,
    { nonPositiveFallback: 'min' }
  );
  const includeArchive = options?.includeArchive !== false;
  const dryRun = Boolean(options?.dryRun);

  const cursorStr = optionalString(options?.cursor, 'cursor');
  const parsedCursor = parseCursor(cursorStr);

  const rawScope = optionalString(options?.scope, 'scope');
  const rawProjectId = optionalString(options?.projectId, 'project_id');

  let filterScope: ObservationScope | null = null;
  let filterProjectId: string | null = null;

  if (rawScope !== null) {
    if (rawScope !== 'project' && rawScope !== 'global' && rawScope !== 'unknown') {
      throw makeSchemaInvalidError(
        `Invalid scope '${rawScope}'. Must be 'project', 'global', or 'unknown'`
      );
    }
    filterScope = rawScope;
  }

  if (rawProjectId !== null) {
    if (filterScope !== null && filterScope !== 'project') {
      throw makeSchemaInvalidError("project_id is only allowed when scope is 'project'");
    }
    const norm = normalizeProjectId(rawProjectId);
    if (!norm.ok) {
      throw makeSchemaInvalidError(norm.error);
    }
    filterScope = 'project';
    filterProjectId = norm.projectId;
  }

  const db = getDb();
  const baseFilter = buildFilterClause(filterScope, filterProjectId);

  const fetchBatch = (
    table: 'observations' | 'observations_archive',
    afterId: string | null,
    limit: number
  ): StoredObservationRow[] => {
    const conditions = [...baseFilter.conditions];
    const params = [...baseFilter.params];
    if (afterId !== null) {
      conditions.push('id > ?');
      params.push(afterId);
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);

    return db
      .prepare(
        `SELECT id, scope, project_id, user_id, agent_id, session_id, kind,
                tool_name, file_path, input, output,
                condensed_text, resolved_dates_json, signal_tags,
                pair_id, turn_index, event_at, created_at
         FROM ${table}
         ${whereSql}
         ORDER BY id ASC
         LIMIT ?`
      )
      .all(...params) as StoredObservationRow[];
  };

  const hasAnyArchiveRows = (): boolean => {
    const whereSql =
      baseFilter.conditions.length > 0 ? `WHERE ${baseFilter.conditions.join(' AND ')}` : '';
    const row = db
      .prepare(`SELECT id FROM observations_archive ${whereSql} ORDER BY id ASC LIMIT 1`)
      .get(...baseFilter.params) as { id: string } | undefined;
    return Boolean(row);
  };

  let liveBatch: StoredObservationRow[] = [];
  let archiveBatch: StoredObservationRow[] = [];
  let nextCursor: string | null = null;
  let remaining = batchSize;

  if (parsedCursor.phase === 'live') {
    const fetchedLive = fetchBatch('observations', parsedCursor.afterId, remaining + 1);
    if (fetchedLive.length > remaining) {
      liveBatch = fetchedLive.slice(0, remaining);
      nextCursor = `live:${liveBatch[liveBatch.length - 1].id}`;
      remaining = 0;
    } else {
      liveBatch = fetchedLive;
      remaining -= liveBatch.length;
      if (includeArchive) {
        if (remaining > 0) {
          const fetchedArchive = fetchBatch('observations_archive', null, remaining + 1);
          if (fetchedArchive.length > remaining) {
            archiveBatch = fetchedArchive.slice(0, remaining);
            nextCursor = `archive:${archiveBatch[archiveBatch.length - 1].id}`;
          } else {
            archiveBatch = fetchedArchive;
            nextCursor = null;
          }
        } else if (hasAnyArchiveRows()) {
          nextCursor = 'archive:';
        }
      }
    }
  } else if (includeArchive) {
    const fetchedArchive = fetchBatch('observations_archive', parsedCursor.afterId, remaining + 1);
    if (fetchedArchive.length > remaining) {
      archiveBatch = fetchedArchive.slice(0, remaining);
      nextCursor = `archive:${archiveBatch[archiveBatch.length - 1].id}`;
    } else {
      archiveBatch = fetchedArchive;
      nextCursor = null;
    }
  }

  let updatedLive = 0;
  let updatedArchive = 0;
  let entitiesRelinked = 0;
  let staleEdgesRemoved = 0;
  const assignedPairs = new Set<string>();

  const sessionCache = new Map<string, Map<string, { turnIndex: number; pairId: string | null }>>();
  const updatedSessions = new Set<string>();

  const selectSessionLiveStmt = db.prepare(
    `SELECT rowid, id, kind, pair_id, turn_index, event_at, created_at
     FROM observations
     WHERE session_id = ? AND scope = ? AND project_id IS ?`
  );
  const selectSessionArchiveStmt = db.prepare(
    `SELECT rowid, id, kind, pair_id, turn_index, event_at, created_at
     FROM observations_archive
     WHERE session_id = ? AND scope = ? AND project_id IS ?`
  );

  const updateLiveSessionOrderStmt = db.prepare(
    `UPDATE observations
     SET pair_id = ?,
         turn_index = ?
     WHERE id = ?`
  );
  const updateArchiveSessionOrderStmt = db.prepare(
    `UPDATE observations_archive
     SET pair_id = ?,
         turn_index = ?
     WHERE id = ?`
  );

  const getSessionAssignment = (
    table: 'observations' | 'observations_archive',
    row: StoredObservationRow
  ): { turnIndex: number | null; pairId: string | null } => {
    if (!row.session_id) {
      return { turnIndex: null, pairId: null };
    }
    const cacheKey = `${table}\0${row.scope}\0${row.project_id ?? ''}\0${row.session_id}`;
    let assignments = sessionCache.get(cacheKey);
    if (!assignments) {
      const stmt = table === 'observations' ? selectSessionLiveStmt : selectSessionArchiveStmt;
      const sessionRows = stmt.all(
        row.session_id,
        row.scope,
        row.project_id
      ) as SessionOrderRow[];
      assignments = computeSessionTurnAssignments(row.session_id, sessionRows);
      sessionCache.set(cacheKey, assignments);

      // Persist whole-session turn_index / pair_id atomically inside the current transaction
      // so subsequent batch pages never observe a partially-assigned session and scramble order.
      if (!updatedSessions.has(cacheKey)) {
        updatedSessions.add(cacheKey);
        const orderStmt =
          table === 'observations' ? updateLiveSessionOrderStmt : updateArchiveSessionOrderStmt;
        const pairPrefix = table === 'observations' ? 'live' : 'archive';
        for (const sRow of sessionRows) {
          const target = assignments.get(sRow.id);
          if (!target) continue;
          if (sRow.turn_index !== target.turnIndex || sRow.pair_id !== target.pairId) {
            if (target.pairId !== null && sRow.pair_id !== target.pairId) {
              assignedPairs.add(`${pairPrefix}:${target.pairId}`);
            }
            if (!dryRun) {
              orderStmt.run(target.pairId, target.turnIndex, sRow.id);
            }
          }
        }
      }
    }
    return assignments.get(row.id) ?? { turnIndex: null, pairId: null };
  };

  const updateLiveStmt = db.prepare(
    `UPDATE observations
     SET condensed_text = ?,
         resolved_dates_json = ?,
         signal_tags = ?,
         pair_id = ?,
         turn_index = ?
     WHERE id = ?`
  );

  const updateArchiveStmt = db.prepare(
    `UPDATE observations_archive
     SET condensed_text = ?,
         resolved_dates_json = ?,
         signal_tags = ?,
         pair_id = ?,
         turn_index = ?
     WHERE id = ?`
  );

  const existingMentionEdgesStmt = db.prepare(
    `SELECT ee.id AS edge_id,
            ee.source_id AS entity_id,
            ee.metadata_json AS edge_metadata_json,
            e.entity_type,
            e.name,
            e.metadata_json AS entity_metadata_json
     FROM entity_edges ee
     LEFT JOIN entities e ON e.id = ee.source_id
     WHERE ee.source_type = 'entity'
       AND ee.target_type = 'observation'
       AND ee.target_id = ?
       AND ee.relation = 'mentions'`
  );

  const existingReplacedByEdgesStmt = db.prepare(
    `SELECT ee.id AS edge_id,
            ee.metadata_json AS edge_metadata_json,
            src.rowid AS src_rowid,
            COALESCE(src.event_at, strftime('%Y-%m-%dT%H:%M:%fZ', src.created_at, 'unixepoch')) AS src_ts,
            tgt.rowid AS tgt_rowid,
            COALESCE(tgt.event_at, strftime('%Y-%m-%dT%H:%M:%fZ', tgt.created_at, 'unixepoch')) AS tgt_ts
     FROM entity_edges ee
     LEFT JOIN observations src ON src.id = ee.source_id
     LEFT JOIN observations tgt ON tgt.id = ee.target_id
     WHERE ee.source_type = 'observation'
       AND ee.target_type = 'observation'
       AND ee.target_id = ?
       AND ee.relation = 'replaced_by'`
  );

  const deleteEdgeStmt = db.prepare(`DELETE FROM entity_edges WHERE id = ?`);
  const pruneOrphanAutoEntityStmt = db.prepare(
    `DELETE FROM entities
     WHERE id = ?
       AND metadata_json = ?
       AND NOT EXISTS (
         SELECT 1 FROM entity_edges
         WHERE source_id = entities.id OR target_id = entities.id
       )`
  );

  const processBatch = () => {
    for (const row of liveBatch) {
      const derived = deriveObservationFields({
        kind: row.kind,
        toolName: row.tool_name,
        filePath: row.file_path,
        input: row.input,
        output: row.output,
        eventAt: row.event_at,
        createdAt: row.created_at,
      });
      const { turnIndex: desiredTurnIndex, pairId: desiredPairId } = getSessionAssignment(
        'observations',
        row
      );

      const columnsChanged =
        row.condensed_text !== derived.condensedText ||
        row.resolved_dates_json !== derived.resolvedDatesJson ||
        row.signal_tags !== derived.signalTagsJson ||
        row.pair_id !== desiredPairId ||
        row.turn_index !== desiredTurnIndex;

      if (columnsChanged) {
        updatedLive++;
        if (desiredPairId !== null && row.pair_id !== desiredPairId) {
          assignedPairs.add(`live:${desiredPairId}`);
        }
        if (!dryRun) {
          updateLiveStmt.run(
            derived.condensedText,
            derived.resolvedDatesJson,
            derived.signalTagsJson,
            desiredPairId,
            desiredTurnIndex,
            row.id
          );
        }
      }

      // Live observations only: diff stale 'mentions' edges & re-link current deterministic entities
      const scoped = resolveScope(row.scope, row.project_id);
      const extracted = scoped.ok
        ? extractDeterministicEntities({
            kind: row.kind,
            filePath: row.file_path,
            input: row.input,
            output: row.output,
          })
        : [];
      const desiredEntityKeys = new Set(
        extracted.map((e) => `${e.entity_type}\0${e.name.toLowerCase()}`)
      );

      const existingEdges = existingMentionEdgesStmt.all(row.id) as ExistingMentionEdgeRow[];
      const keptKeys = new Set<string>();
      const staleEdges: ExistingMentionEdgeRow[] = [];

      for (const edge of existingEdges) {
        if (edge.entity_type && edge.name) {
          const key = `${edge.entity_type}\0${edge.name.toLowerCase()}`;
          if (desiredEntityKeys.has(key)) {
            keptKeys.add(key);
            continue;
          }
        }
        // Only remove stale auto-extracted 'mentions' edges; never delete manual/curated brain_graph link edges.
        const isAutoExtractedEntity =
          typeof edge.entity_metadata_json === 'string' &&
          edge.entity_metadata_json.includes('"source":"deterministic_extractor"');
        if (isAutoExtractedEntity && edge.edge_metadata_json === null) {
          staleEdges.push(edge);
        }
      }

      const missingCount = extracted.filter(
        (e) => !keptKeys.has(`${e.entity_type}\0${e.name.toLowerCase()}`)
      ).length;

      if (staleEdges.length > 0) {
        staleEdgesRemoved += staleEdges.length;
        if (!dryRun) {
          for (const stale of staleEdges) {
            deleteEdgeStmt.run(stale.edge_id);
            if (stale.entity_metadata_json === AUTO_EXTRACTOR_METADATA_JSON) {
              pruneOrphanAutoEntityStmt.run(stale.entity_id, AUTO_EXTRACTOR_METADATA_JSON);
            }
          }
        }
      }

      // Reconcile deterministic 'replaced_by' edges targeting this observation
      // (preserves manual/curated replaced_by edges lacking deterministic_extractor source).
      const replacements = scoped.ok
        ? extractReplacementTransitions({
            kind: row.kind,
            input: row.input,
            output: row.output,
          })
        : [];
      const desiredReplacementKeys = new Set(
        replacements.map((r) => `${r.oldSubject.toLowerCase()}\0${r.newSubject.toLowerCase()}`)
      );
      const existingRepEdges = existingReplacedByEdgesStmt.all(row.id) as Array<{
        edge_id: string;
        edge_metadata_json: string | null;
        src_rowid: number | null;
        src_ts: string | null;
        tgt_rowid: number | null;
        tgt_ts: string | null;
      }>;
      const keptReplacementKeys = new Set<string>();
      const staleRepEdgeIds: string[] = [];

      for (const repEdge of existingRepEdges) {
        if (
          typeof repEdge.edge_metadata_json !== 'string' ||
          !repEdge.edge_metadata_json.includes('"source":"deterministic_extractor"')
        ) {
          continue;
        }
        // Reject dangling or chronologically backwards edges (e.g. from pre-fix mixed timestamps)
        const isChronologicallyValid =
          repEdge.src_ts !== null &&
          repEdge.tgt_ts !== null &&
          repEdge.src_rowid !== null &&
          repEdge.tgt_rowid !== null &&
          (repEdge.src_ts < repEdge.tgt_ts ||
            (repEdge.src_ts === repEdge.tgt_ts && repEdge.src_rowid < repEdge.tgt_rowid));
        let edgeKey: string | null = null;
        try {
          const parsedMeta = JSON.parse(repEdge.edge_metadata_json) as {
            old?: unknown;
            new?: unknown;
          };
          if (typeof parsedMeta.old === 'string' && typeof parsedMeta.new === 'string') {
            edgeKey = `${parsedMeta.old.toLowerCase()}\0${parsedMeta.new.toLowerCase()}`;
          }
        } catch {
          // Malformed metadata on auto-extracted edge -> treat as stale
        }
        if (isChronologicallyValid && edgeKey && desiredReplacementKeys.has(edgeKey)) {
          keptReplacementKeys.add(edgeKey);
        } else {
          staleRepEdgeIds.push(repEdge.edge_id);
        }
      }

      if (staleRepEdgeIds.length > 0) {
        staleEdgesRemoved += staleRepEdgeIds.length;
        if (!dryRun) {
          for (const edgeId of staleRepEdgeIds) {
            deleteEdgeStmt.run(edgeId);
          }
        }
      }

      const missingReplacements = replacements.filter(
        (r) => !keptReplacementKeys.has(`${r.oldSubject.toLowerCase()}\0${r.newSubject.toLowerCase()}`)
      ).length;

      if (missingCount > 0 || missingReplacements > 0) {
        entitiesRelinked += missingCount;
        if (!dryRun) {
          extractAndLinkObservationEntities(db, {
            id: row.id,
            scope: row.scope,
            project_id: row.project_id,
            user_id: row.user_id,
            agent_id: row.agent_id,
            kind: row.kind,
            file_path: row.file_path,
            input: row.input,
            output: row.output,
          });
        }
      }
    }

    for (const row of archiveBatch) {
      const derived = deriveObservationFields({
        kind: row.kind,
        toolName: row.tool_name,
        filePath: row.file_path,
        input: row.input,
        output: row.output,
        eventAt: row.event_at,
        createdAt: row.created_at,
      });
      const { turnIndex: desiredTurnIndex, pairId: desiredPairId } = getSessionAssignment(
        'observations_archive',
        row
      );

      const columnsChanged =
        row.condensed_text !== derived.condensedText ||
        row.resolved_dates_json !== derived.resolvedDatesJson ||
        row.signal_tags !== derived.signalTagsJson ||
        row.pair_id !== desiredPairId ||
        row.turn_index !== desiredTurnIndex;

      if (columnsChanged) {
        updatedArchive++;
        if (desiredPairId !== null && row.pair_id !== desiredPairId) {
          assignedPairs.add(`archive:${desiredPairId}`);
        }
        if (!dryRun) {
          updateArchiveStmt.run(
            derived.condensedText,
            derived.resolvedDatesJson,
            derived.signalTagsJson,
            desiredPairId,
            desiredTurnIndex,
            row.id
          );
        }
      }
    }
  };

  if (dryRun) {
    processBatch();
  } else {
    transaction(db, processBatch)();
  }

  return {
    processed_live: liveBatch.length,
    updated_live: updatedLive,
    processed_archive: archiveBatch.length,
    updated_archive: updatedArchive,
    pairs_assigned: assignedPairs.size,
    entities_relinked: entitiesRelinked,
    stale_edges_removed: staleEdgesRemoved,
    next_cursor: nextCursor,
    done: nextCursor === null,
    dry_run: dryRun,
  };
}
