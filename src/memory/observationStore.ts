import { randomUUID } from 'crypto';
import { getDb } from '../lib/db';
import { emitBrainEvent, classifyObservationEvent, formatObservationEventMessage } from '../lib/eventBus';
import { logger } from '../lib/logger';
import { enqueueForEmbedding } from './embedQueueStore';
import { recordDeadLetter } from './deadLetterStore';
import { buildHierarchicalScopeSql, resolveScope } from '../lib/scope';
import { normalizeUtcIso, parseTimestampMs } from '../lib/recurrence';
import { redactOptional } from '../lib/redactSecrets';
import { condenseObservation } from '../lib/condenser';
import { extractSignalTags } from '../lib/signalTags';
import { resolveRelativeDates } from '../lib/temporal';
import { transaction } from '../lib/sqlite';

export type ObservationScope = 'project' | 'global' | 'unknown';
export type ObservationKind = 'tool_call' | 'prompt' | 'response';

export interface ObservationRecord {
  id: string;
  scope: ObservationScope;
  project_id: string | null;
  user_id?: string | null;
  agent_id?: string | null;
  note_ref: string | null;
  task_ref: string | null;
  session_id: string | null;
  agent: string | null;
  kind: ObservationKind;
  tool_name: string | null;
  file_path: string | null;
  input: string | null;
  output: string | null;
  condensed_text?: string | null;
  resolved_dates_json?: string | null;
  signal_tags?: string | null;
  pair_id?: string | null;
  turn_index?: number | null;
  duration_ms: number;
  failed: number;
  event_at: string | null;
  created_at: number;
  archived_at: number | null;
}

export interface CaptureResult {
  accepted: number;
  ids: string[];
  rejected: Array<{
    index: number;
    reason: string;
    error: string;
  }>;
}

interface ValidatedObservation {
  id: string;
  scope: ObservationScope;
  projectId: string | null;
  userId: string | null;
  agentId: string | null;
  noteRef: string | null;
  taskRef: string | null;
  sessionId: string | null;
  agent: string | null;
  kind: ObservationKind;
  toolName: string | null;
  filePath: string | null;
  input: string | null;
  output: string | null;
  pairId: string | null;
  turnIndex: number | null;
  durationMs: number;
  failed: number;
  eventAt: string | null;
  createdAt: number;
}

function validateObservationItem(
  item: unknown,
  _index: number
): { valid: true; item: ValidatedObservation } | { valid: false; error: string } {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { valid: false, error: 'Observation item must be a non-null object' };
  }

  const raw = item as Record<string, unknown>;

  // Scope defaults to 'unknown' (NEVER 'global'); project_id is normalised so
  // that two spellings of one name converge. See src/lib/scope.ts.
  const scoped = resolveScope(raw.scope, raw.project_id ?? raw.projectId);
  if (!scoped.ok) {
    return { valid: false, error: scoped.error };
  }
  const scope: ObservationScope = scoped.scope;
  const projectId: string | null = scoped.projectId;

  // kind must be 'tool_call', 'prompt', or 'response'
  if (raw.kind !== 'tool_call' && raw.kind !== 'prompt' && raw.kind !== 'response') {
    return {
      valid: false,
      error: `Invalid kind '${String(raw.kind)}'. Must be 'tool_call', 'prompt', or 'response'`,
    };
  }
  const kind = raw.kind as ObservationKind;

  // failed: comes from client (0 or 1, or boolean converted to 0 or 1), never inferred
  let failed = 0;
  if (typeof raw.failed === 'boolean') {
    failed = raw.failed ? 1 : 0;
  } else if (raw.failed === 1 || raw.failed === '1') {
    failed = 1;
  } else if (raw.failed === 0 || raw.failed === '0' || raw.failed === undefined || raw.failed === null) {
    failed = 0;
  } else {
    return { valid: false, error: `Invalid failed value '${String(raw.failed)}'. Must be 0, 1, or boolean` };
  }

  // duration_ms: non-negative integer
  let durationMs = 0;
  const rawDuration = raw.duration_ms ?? raw.durationMs;
  if (rawDuration !== undefined && rawDuration !== null) {
    const num = Number(rawDuration);
    if (!Number.isFinite(num) || num < 0) {
      return { valid: false, error: `duration_ms must be a non-negative number` };
    }
    durationMs = Math.round(num);
  }

  // id: client-provided or generate
  const id = typeof raw.id === 'string' && raw.id.trim() !== ''
    ? raw.id.trim()
    : `obs_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  const toCleanString = (val: unknown): string | null =>
    typeof val === 'string' && val.trim() !== '' ? val.trim() : null;

  // Optional string fields
  const userId = toCleanString(raw.user_id ?? raw.userId);
  const agentId = toCleanString(raw.agent_id ?? raw.agentId);
  const noteRef = toCleanString(raw.note_ref ?? raw.noteRef);
  const taskRef = toCleanString(raw.task_ref ?? raw.taskRef);
  const sessionId = toCleanString(raw.session_id ?? raw.sessionId);
  const agent = toCleanString(raw.agent);
  const toolName = toCleanString(raw.tool_name ?? raw.toolName);
  const filePath = toCleanString(raw.file_path ?? raw.filePath);

  // Optional dialogue-pair and turn sequence fields (Rule 4: strictly null without session_id)
  const rawPairId = toCleanString(raw.pair_id ?? raw.pairId);
  let rawTurnIndex: number | null = null;
  const rawTurnVal = raw.turn_index !== undefined ? raw.turn_index : raw.turnIndex;
  if (rawTurnVal !== undefined && rawTurnVal !== null) {
    if (typeof rawTurnVal !== 'number' || !Number.isInteger(rawTurnVal) || rawTurnVal < 0) {
      return { valid: false, error: 'turn_index must be a non-negative integer' };
    }
    rawTurnIndex = rawTurnVal;
  }
  const pairId = sessionId ? rawPairId : null;
  const turnIndex = sessionId ? rawTurnIndex : null;

  // input / output stored whole (no truncation!), with known secret patterns redacted
  const input = raw.input !== undefined && raw.input !== null ? redactOptional(String(raw.input)) : null;
  const output = raw.output !== undefined && raw.output !== null ? redactOptional(String(raw.output)) : null;

  // event_at: optional ISO-8601 string (or Date) or finite numeric Unix epoch seconds
  let eventAt: string | null = null;
  const rawEventAt = raw.event_at !== undefined ? raw.event_at : raw.eventAt;
  if (rawEventAt !== undefined && rawEventAt !== null) {
    if (typeof rawEventAt === 'number') {
      if (!Number.isFinite(rawEventAt)) {
        return { valid: false, error: 'event_at must be a finite Unix epoch timestamp in seconds' };
      }
      const d = new Date(rawEventAt * 1000);
      if (Number.isNaN(d.getTime())) {
        return { valid: false, error: `event_at '${String(rawEventAt)}' is out of valid date range` };
      }
      eventAt = d.toISOString();
    } else {
      try {
        eventAt = normalizeUtcIso(rawEventAt, 'event_at');
      } catch (err) {
        return {
          valid: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  const rawCreatedAt = raw.created_at ?? raw.createdAt;
  const createdAt = typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt)
    ? Math.floor(rawCreatedAt)
    : Math.floor(Date.now() / 1000);

  return {
    valid: true,
    item: {
      id,
      scope,
      projectId,
      userId,
      agentId,
      noteRef,
      taskRef,
      sessionId,
      agent,
      kind,
      toolName,
      filePath,
      input,
      output,
      pairId,
      turnIndex,
      durationMs,
      failed,
      eventAt,
      createdAt,
    },
  };
}

export interface DerivedObservationFields {
  condensedText: string | null;
  resolvedDatesJson: string | null;
  signalTagsJson: string | null;
}

/**
 * Pure capture-time derivation for additive observation columns (`condensed_text`,
 * `resolved_dates_json`, `signal_tags`). Shared between `captureObservations` and
 * `rederiveObservations` so both paths stay 100% identical. Never modifies raw
 * `input` or `output`.
 */
export function deriveObservationFields(obs: {
  kind: ObservationKind;
  toolName: string | null;
  filePath: string | null;
  input: string | null;
  output: string | null;
  eventAt: string | null;
  createdAt: number;
}): DerivedObservationFields {
  let anchorIso: string;
  if (obs.eventAt) {
    const parsedMs = parseTimestampMs(obs.eventAt);
    anchorIso =
      parsedMs !== null
        ? new Date(parsedMs).toISOString()
        : new Date(obs.createdAt * 1000).toISOString();
  } else {
    anchorIso = new Date(obs.createdAt * 1000).toISOString();
  }

  const inputTemporal = obs.input ? resolveRelativeDates(obs.input, anchorIso) : null;
  const outputTemporal = obs.output ? resolveRelativeDates(obs.output, anchorIso) : null;

  const combinedResolved = [
    ...(inputTemporal
      ? inputTemporal.resolved.map((ann) => ({ field: 'input' as const, ...ann }))
      : []),
    ...(outputTemporal
      ? outputTemporal.resolved.map((ann) => ({ field: 'output' as const, ...ann }))
      : []),
  ];
  const resolvedDatesJson =
    combinedResolved.length > 0 ? JSON.stringify(combinedResolved) : null;

  // Raw input and output stay 100% verbatim in SQLite;
  // inline [YYYY-MM-DD] annotations feed additive condensed_text.
  const condensedText = condenseObservation({
    kind: obs.kind,
    toolName: obs.toolName,
    filePath: obs.filePath,
    input: inputTemporal ? inputTemporal.annotatedText : obs.input,
    output: outputTemporal ? outputTemporal.annotatedText : obs.output,
  });
  const tags = extractSignalTags({
    kind: obs.kind,
    input: obs.input,
    output: obs.output,
  });
  const signalTagsJson = tags.length > 0 ? JSON.stringify(tags) : null;

  return {
    condensedText,
    resolvedDatesJson,
    signalTagsJson,
  };
}

export function captureObservations(rawItems: unknown[]): CaptureResult {
  if (!Array.isArray(rawItems)) {
    throw new Error('captureObservations expects an array of observation items');
  }

  const validItems: Array<{ item: ValidatedObservation; index: number; raw: unknown }> = [];
  const rejected: Array<{ index: number; reason: string; error: string }> = [];

  rawItems.forEach((rawItem, index) => {
    const res = validateObservationItem(rawItem, index);
    if (res.valid) {
      validItems.push({ item: res.item, index, raw: rawItem });
    } else {
      recordDeadLetter({
        source: 'capture',
        reason: 'schema_invalid',
        producer: (rawItem as any)?.agent ?? null,
        payload: rawItem,
      });
      rejected.push({
        index,
        reason: 'schema_invalid',
        error: res.error,
      });
    }
  });

  const ids: string[] = [];
  const acceptedItems: ValidatedObservation[] = [];
  if (validItems.length > 0) {
    const db = getDb();
    const insertStmt = db.prepare(`
      INSERT INTO observations (
        id, scope, project_id, user_id, agent_id, note_ref, task_ref, session_id, agent,
        kind, tool_name, file_path, input, output, condensed_text, resolved_dates_json, signal_tags,
        pair_id, turn_index, duration_ms, failed, event_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const maxTurnStmt = db.prepare(`
      SELECT MAX(turn_index) AS max_turn
      FROM observations
      WHERE scope = ? AND project_id IS ? AND session_id = ?
    `);

    const lastSessionDialogObsStmt = db.prepare(`
      SELECT id, kind, turn_index, pair_id
      FROM observations
      WHERE scope = ? AND project_id IS ? AND session_id = ?
        AND turn_index IS NOT NULL
        AND kind IN ('prompt', 'response')
      ORDER BY turn_index DESC, rowid DESC
      LIMIT 1
    `);

    const linkPromptPairStmt = db.prepare(`
      UPDATE observations
      SET pair_id = ?
      WHERE id = ? AND pair_id IS NULL
    `);

    const reactivateSessionStmt = db.prepare(`
      UPDATE sessions
      SET status = 'active',
          ended_at = NULL
      WHERE id = ? AND status != 'active'
    `);

    interface SessionTurnState {
      nextTurnIndex: number;
      lastDialogObs: {
        id: string;
        kind: ObservationKind;
        turnIndex: number;
        pairId: string | null;
      } | null;
    }

    const sessionTurnStates = new Map<string, SessionTurnState>();
    const getSessionTurnState = (
      scope: ObservationScope,
      projectId: string | null,
      sessionId: string
    ): SessionTurnState => {
      const stateKey = `${scope}\0${projectId ?? ''}\0${sessionId}`;
      let state = sessionTurnStates.get(stateKey);
      if (!state) {
        const maxRow = maxTurnStmt.get(scope, projectId, sessionId) as
          | { max_turn: number | null }
          | undefined;
        const lastRow = lastSessionDialogObsStmt.get(scope, projectId, sessionId) as
          | { id: string; kind: ObservationKind; turn_index: number; pair_id: string | null }
          | undefined;
        state = {
          nextTurnIndex:
            maxRow && typeof maxRow.max_turn === 'number' && Number.isFinite(maxRow.max_turn)
              ? maxRow.max_turn + 1
              : 0,
          lastDialogObs: lastRow
            ? {
                id: lastRow.id,
                kind: lastRow.kind,
                turnIndex: lastRow.turn_index,
                pairId: lastRow.pair_id,
              }
            : null,
        };
        sessionTurnStates.set(stateKey, state);
      }
      return state;
    };

    // Nested transaction() calls run as SAVEPOINTs (src/lib/sqlite.ts).
    // If insertSingle throws, its savepoint is rolled back without aborting the outer transaction.
    const insertSingle = transaction(
      db,
      (
        entry: { item: ValidatedObservation; index: number; raw: unknown },
        assignedPairId: string | null,
        assignedTurnIndex: number | null,
        partnerPromptIdToLink: string | null
      ) => {
        const item = entry.item;
        const { condensedText, resolvedDatesJson, signalTagsJson } = deriveObservationFields({
          kind: item.kind,
          toolName: item.toolName,
          filePath: item.filePath,
          input: item.input,
          output: item.output,
          eventAt: item.eventAt,
          createdAt: item.createdAt,
        });
        insertStmt.run(
          item.id,
          item.scope,
          item.projectId,
          item.userId,
          item.agentId,
          item.noteRef,
          item.taskRef,
          item.sessionId,
          item.agent,
          item.kind,
          item.toolName,
          item.filePath,
          item.input,
          item.output,
          condensedText,
          resolvedDatesJson,
          signalTagsJson,
          assignedPairId,
          assignedTurnIndex,
          item.durationMs,
          item.failed,
          item.eventAt,
          item.createdAt
        );
        if (partnerPromptIdToLink && assignedPairId) {
          linkPromptPairStmt.run(assignedPairId, partnerPromptIdToLink);
        }
        if (item.sessionId) {
          reactivateSessionStmt.run(item.sessionId);
        }
        enqueueForEmbedding(item.id, 'observation');
      }
    );

    const batchTx = transaction(db, () => {
      for (const entry of validItems) {
        const item = entry.item;
        let assignedTurnIndex = item.turnIndex;
        let assignedPairId = item.pairId;
        let partnerPromptIdToLink: string | null = null;
        let state: SessionTurnState | null = null;

        if (item.sessionId) {
          state = getSessionTurnState(item.scope, item.projectId, item.sessionId);
          if (assignedTurnIndex === null) {
            assignedTurnIndex = state.nextTurnIndex;
          }
          if (
            item.kind === 'response' &&
            assignedPairId === null &&
            state.lastDialogObs &&
            state.lastDialogObs.kind === 'prompt' &&
            state.lastDialogObs.pairId === null &&
            assignedTurnIndex !== null &&
            assignedTurnIndex > state.lastDialogObs.turnIndex
          ) {
            assignedPairId = `pair_${item.sessionId}_${state.lastDialogObs.turnIndex}`;
            partnerPromptIdToLink = state.lastDialogObs.id;
          }
        }

        try {
          insertSingle(entry, assignedPairId, assignedTurnIndex, partnerPromptIdToLink);
          item.turnIndex = assignedTurnIndex;
          item.pairId = assignedPairId;
          if (state && assignedTurnIndex !== null) {
            state.nextTurnIndex = Math.max(state.nextTurnIndex, assignedTurnIndex + 1);
            if (item.kind === 'prompt' || item.kind === 'response') {
              state.lastDialogObs = {
                id: item.id,
                kind: item.kind,
                turnIndex: assignedTurnIndex,
                pairId: assignedPairId,
              };
            }
          }
          ids.push(item.id);
          acceptedItems.push(item);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          recordDeadLetter({
            source: 'capture',
            reason: 'schema_invalid',
            producer: entry.item.agent ?? null,
            payload: entry.raw,
          });
          rejected.push({
            index: entry.index,
            reason: 'schema_invalid',
            error: errMsg,
          });
        }
      }
    });

    batchTx();

    const emitItems = acceptedItems.slice(-20);
    for (const obs of emitItems) {
      try {
        const classified = classifyObservationEvent({
          failed: obs.failed,
          kind: obs.kind,
          tool_name: obs.toolName,
        });
        emitBrainEvent({
          category: classified.category,
          variant: classified.variant,
          domain: 'observations',
          message: formatObservationEventMessage({
            failed: obs.failed,
            kind: obs.kind,
            tool_name: obs.toolName,
            file_path: obs.filePath,
            input: obs.input,
            output: obs.output,
          }),
          project_id: obs.projectId,
          record_id: obs.id,
        });
      } catch {
        // Never disrupt capture persistence
      }
    }
  }

  return {
    accepted: ids.length,
    ids,
    rejected,
  };
}

export function getObservation(id: string): ObservationRecord | undefined {
  const db = getDb();
  return db.prepare('SELECT * FROM observations WHERE id = ?').get(id) as ObservationRecord | undefined;
}

export function listObservations(filters?: {
  projectId?: string;
  scope?: string;
  sessionId?: string;
  failed?: number;
  includeAncestors?: boolean;
  includeChildren?: boolean;
  includeGlobal?: boolean;
  userId?: string;
  limit?: number;
  offset?: number;
}): ObservationRecord[] {
  const db = getDb();
  const conditions: string[] = [];
  const queryParams: unknown[] = [];

  const hasProjectId = typeof filters?.projectId === 'string' && filters.projectId.trim() !== '';
  const hasScope = typeof filters?.scope === 'string' && filters.scope.trim() !== '';

  if (hasProjectId || hasScope) {
    const scopeSql = buildHierarchicalScopeSql({
      scope: hasScope ? filters!.scope : undefined,
      projectId: hasProjectId ? filters!.projectId : undefined,
      includeAncestors: filters?.includeAncestors ?? true,
      includeChildren: filters?.includeChildren ?? false,
      includeGlobal: filters?.includeGlobal ?? false,
      userId: filters?.userId,
    });
    conditions.push(scopeSql.clause);
    queryParams.push(...scopeSql.params);
  } else if (typeof filters?.userId === 'string' && filters.userId.trim() !== '') {
    conditions.push('user_id = ?');
    queryParams.push(filters.userId.trim());
  }

  if (filters?.sessionId) {
    conditions.push('session_id = ?');
    queryParams.push(filters.sessionId);
  }
  if (filters?.failed !== undefined) {
    conditions.push('failed = ?');
    queryParams.push(filters.failed ? 1 : 0);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = filters?.limit ?? 50;
  const offset = filters?.offset ?? 0;
  queryParams.push(limit, offset);

  return db
    .prepare(`
      SELECT * FROM observations
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `)
    .all(...queryParams) as ObservationRecord[];
}
