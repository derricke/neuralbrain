import { randomUUID } from 'crypto';
import { getDb } from '../lib/db';
import { emitBrainEvent } from '../lib/eventBus';
import { toIsoTimestamp } from '../lib/recurrence';
import { redactSecrets } from '../lib/redactSecrets';
import { clampLimit, optionalString } from '../lib/validation';
import {
  buildExportScopeSql,
  buildHierarchicalScopeSql,
  classifyMatchTier,
  getProjectAncestors,
  MatchTier,
  normalizeProjectId,
  resolveScope,
  ScopeValue,
} from '../lib/scope';
import type { ObservationRecord } from './observationStore';
import { NOTE_COLUMNS, type NoteRecord } from './noteStore';
import { ACTION_COLUMNS, type ActionRecord } from './actionStore';

const DEFAULT_DETAIL_LIMIT = 200;
const MAX_DETAIL_LIMIT = 500;
const MAX_PREVIEW_CHARS = 2000;
const TRUNCATED_SUFFIX = '... [truncated]';

export type SessionStatus = 'active' | 'paused' | 'completed' | 'abandoned';

const VALID_SESSION_STATUSES = new Set<SessionStatus>([
  'active',
  'paused',
  'completed',
  'abandoned',
]);

export interface SessionRecord {
  id: string;
  scope: ScopeValue;
  project_id: string | null;
  user_id?: string | null;
  agent_id?: string | null;
  agent_name: string | null;
  cwd: string | null;
  status: SessionStatus;
  started_at: string;
  ended_at: string | null;
  summary: string | null;
  files_touched_json: string | null;
  handoff_summary_id: string | null;
  match_tier?: MatchTier;
  observation_count?: number;
  error_count?: number;
}

export interface StartSessionInput {
  id?: string;
  scope?: ScopeValue;
  project_id?: string | null;
  projectId?: string | null;
  user_id?: string | null;
  userId?: string | null;
  agent_id?: string | null;
  agentId?: string | null;
  agent_name?: string | null;
  agentName?: string | null;
  cwd?: string | null;
}

export interface EndSessionInput {
  status?: SessionStatus;
  summary?: string | null;
  files_touched?: string[];
  filesTouched?: string[];
  handoff_summary_id?: string | null;
  handoffSummaryId?: string | null;
}

export interface SessionDetails {
  session: SessionRecord;
  observations: ObservationRecord[];
  notes: NoteRecord[];
  actions: ActionRecord[];
}

export interface SessionQueryOptions {
  limit?: number;
  offset?: number;
}

export interface SessionReplayItem {
  kind: 'observation' | 'note' | 'action';
  timestamp: string;
  id: string;
  title: string;
  detail: string | null;
  meta?: Record<string, unknown>;
}

export interface SessionReplay {
  session: SessionRecord;
  timeline: SessionReplayItem[];
}

function makeSchemaError(message: string): Error {
  const err = new Error(message);
  (err as any).code = 'SCHEMA_INVALID';
  return err;
}

/**
 * Start a new session or reactivate an existing session with the given id.
 */
export function startSession(input: StartSessionInput = {}): SessionRecord {
  const rawProject = input.projectId !== undefined ? input.projectId : input.project_id;
  const scoped = resolveScope(input.scope, rawProject);
  if (!scoped.ok) {
    throw makeSchemaError(scoped.error);
  }

  const db = getDb();
  const customId = optionalString(input.id, 'id');
  const id = customId || `sess_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const rawUser = input.userId !== undefined ? input.userId : input.user_id;
  const userId = optionalString(rawUser, 'user_id');
  const rawAgentId = input.agentId !== undefined ? input.agentId : input.agent_id;
  const agentId = optionalString(rawAgentId, 'agent_id');
  const rawAgent = input.agentName !== undefined ? input.agentName : input.agent_name;
  const agentName = optionalString(rawAgent, 'agent_name');
  const cwd = optionalString(input.cwd, 'cwd');

  const existing = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
    | SessionRecord
    | undefined;

  if (existing) {
    let nextScope = existing.scope;
    let nextProjectId = existing.project_id;

    if (existing.scope === 'unknown' && scoped.scope !== 'unknown') {
      nextScope = scoped.scope;
      nextProjectId = scoped.projectId;
    } else if (
      existing.scope !== 'unknown' &&
      (scoped.scope !== existing.scope || scoped.projectId !== existing.project_id)
    ) {
      throw makeSchemaError(
        `Session '${id}' already exists with scope '${existing.scope}'${existing.project_id ? ` (project '${existing.project_id}')` : ''}; cannot reactivate with scope '${scoped.scope}'${scoped.projectId ? ` (project '${scoped.projectId}')` : ''}`
      );
    }

    db.prepare(
      `
      UPDATE sessions
      SET status = 'active',
          ended_at = NULL,
          scope = ?,
          project_id = ?,
          user_id = COALESCE(?, user_id),
          agent_id = COALESCE(?, agent_id),
          agent_name = COALESCE(?, agent_name),
          cwd = COALESCE(?, cwd)
      WHERE id = ?
      `
    ).run(nextScope, nextProjectId, userId, agentId, agentName, cwd, id);

    const reactivated = getSession(id)!;
    try {
      emitBrainEvent({
        category: 'SESSION',
        variant: 'emerald',
        domain: 'sessions',
        message: `Session running: ${reactivated.project_id ?? 'global'}`,
        project_id: reactivated.project_id,
        record_id: reactivated.id,
      });
    } catch {
      // Never disrupt session writes
    }
    return reactivated;
  }

  db.prepare(
    `
    INSERT INTO sessions (id, scope, project_id, user_id, agent_id, agent_name, cwd, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active')
    `
  ).run(id, scoped.scope, scoped.projectId, userId, agentId, agentName, cwd);

  const started = getSession(id)!;
  try {
    emitBrainEvent({
      category: 'SESSION',
      variant: 'emerald',
      domain: 'sessions',
      message: `Session running: ${started.project_id ?? 'global'}`,
      project_id: started.project_id,
      record_id: started.id,
    });
  } catch {
    // Never disrupt session writes
  }
  return started;
}

const MAX_SUMMARY_TOOLS = 12;
const MAX_SUMMARY_FILES = 5;
const STATS_BATCH_SIZE = 500;

/**
 * Returns true for internal agent scratch, spool, or tool-result metadata paths
 * that should be excluded from human-facing session summaries and files_touched_json.
 */
export function isAgentScratchPath(filePath: string): boolean {
  if (typeof filePath !== 'string') return false;
  const norm = filePath.trim().replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
  if (!norm) return false;
  const p = norm.startsWith('/') ? norm : `/${norm}`;

  if (
    p.includes('/.gemini/antigravity-cli/brain/') ||
    p.includes('/.gemini/antigravity-cli/mcp/') ||
    p.includes('/.gemini/antigravity-cli/builtin/')
  ) {
    return true;
  }
  if (
    p.includes('/.claude/projects/') &&
    (p.includes('/tool-results/') || p.includes('/scratchpad/'))
  ) {
    return true;
  }
  if (p.includes('/tmp/claude-')) {
    return true;
  }
  if (p.includes('/.neuralbrain/spool/') || p.includes('/.neuralbrain/sessions/')) {
    return true;
  }
  return false;
}

const HOME_PREFIX_RE =
  /^(\/home\/[^/]+\/|\/Users\/[^/]+\/|\/mnt\/[A-Za-z]\/Users\/[^/]+\/|[A-Za-z]:\/Users\/[^/]+\/)/;

/**
 * Normalizes a file path and strips `cwd` (at a strict directory boundary)
 * when `filePath` lies beneath `cwd`. When `cwd` is absent or does not match,
 * home-directory prefixes are stripped either to repo-relative (via `projectId`
 * basename) or to `~/...`.
 */
export function formatSessionFilePath(
  filePath: string,
  cwd?: string | null,
  projectId?: string | null
): string {
  let normPath = filePath.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  while (normPath.startsWith('./')) {
    normPath = normPath.slice(2);
  }
  if (!normPath) return '';

  if (typeof cwd === 'string' && cwd.trim() !== '') {
    let normCwd = cwd.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
    while (normCwd.length > 1 && normCwd.endsWith('/')) {
      normCwd = normCwd.slice(0, -1);
    }
    const prefix = normCwd === '/' ? '/' : `${normCwd}/`;
    if (normPath.startsWith(prefix)) {
      let rel = normPath.slice(prefix.length);
      while (rel.startsWith('./')) {
        rel = rel.slice(2);
      }
      if (rel) return rel;
    }
  }

  const homeMatch = HOME_PREFIX_RE.exec(normPath);
  if (homeMatch) {
    const homePrefix = homeMatch[1];
    const basename =
      typeof projectId === 'string' && projectId.trim() !== ''
        ? projectId.trim().split('/').pop()?.trim() || ''
        : '';
    if (basename) {
      const marker = `/${basename}/`;
      const markerIdx = normPath.indexOf(marker, homePrefix.length - 1);
      if (markerIdx !== -1 && markerIdx + marker.length < normPath.length) {
        return normPath.slice(markerIdx + marker.length);
      }
    }
    const afterHome = normPath.slice(homePrefix.length);
    return afterHome ? `~/${afterHome}` : '~/';
  }

  return normPath;
}

const AUTO_ROLLUP_HEAD_RE = /^(\d+) observations \((\d+) errors\)/;
const AUTO_ROLLUP_FILES_RE = /^\. Files \(\d+\): .+\.$/;

/**
 * Parses `{ total, errors }` from deterministic auto-rollup session summaries,
 * returning `null` for agent-authored or non-rollup summaries (linear O(n), ReDoS-free).
 */
export function parseAutoRollupCounts(
  summary: string | null | undefined
): { total: number; errors: number } | null {
  if (typeof summary !== 'string') return null;
  const trimmed = summary.trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) return null;
  if (trimmed === '0 observations recorded.') {
    return { total: 0, errors: 0 };
  }

  const head = AUTO_ROLLUP_HEAD_RE.exec(trimmed);
  if (!head) return null;
  const total = Number(head[1]);
  const errors = Number(head[2]);
  const rest = trimmed.slice(head[0].length);
  if (rest === '.') {
    return { total, errors };
  }
  if (!rest.endsWith('.')) return null;

  if (rest.startsWith('. Tools: ')) {
    const afterTools = rest.slice('. Tools: '.length);
    // Single character before '.' minimum (".+.")
    if (afterTools.length < 2) return null;
    const filesIdx = rest.lastIndexOf('. Files (');
    if (filesIdx !== -1) {
      // Tools section before ". Files (" must also be non-empty (at least 1 char)
      if (filesIdx <= '. Tools: '.length) return null;
      return AUTO_ROLLUP_FILES_RE.test(rest.slice(filesIdx)) ? { total, errors } : null;
    }
    return { total, errors };
  }

  if (rest.startsWith('. Files (')) {
    return AUTO_ROLLUP_FILES_RE.test(rest) ? { total, errors } : null;
  }

  return null;
}

export function isAutoRollupSummary(summary: string | null | undefined): boolean {
  return parseAutoRollupCounts(summary) !== null;
}

interface SessionSummaryRollup {
  total: number;
  errors: number;
  files: string[];
  summary: string;
}

function normalizeUniqueSessionFiles(
  filePaths: string[],
  cwd?: string | null,
  projectId?: string | null
): string[] {
  const fileSet = new Set<string>();
  for (const rawFile of filePaths) {
    if (typeof rawFile !== 'string') continue;
    if (isAgentScratchPath(rawFile)) continue;
    const formatted = formatSessionFilePath(rawFile, cwd, projectId);
    if (formatted) {
      const redacted = redactSecrets(formatted);
      if (redacted) {
        fileSet.add(redacted);
      }
    }
  }
  return Array.from(fileSet).sort();
}

function formatSessionSummaryFromParts(
  total: number,
  errors: number,
  tools: string[],
  filePaths: string[],
  cwd?: string | null,
  projectId?: string | null
): SessionSummaryRollup {
  if (total === 0) {
    return {
      total: 0,
      errors: 0,
      files: [],
      summary: '0 observations recorded.',
    };
  }

  const files = normalizeUniqueSessionFiles(filePaths, cwd, projectId);
  const parts = [`${total} observations (${errors} errors)`];
  if (tools.length > 0) {
    const visibleTools = tools.slice(0, MAX_SUMMARY_TOOLS).join(', ');
    const extraTools =
      tools.length > MAX_SUMMARY_TOOLS ? ` (+${tools.length - MAX_SUMMARY_TOOLS} more)` : '';
    parts.push(`Tools: ${visibleTools}${extraTools}`);
  }
  if (files.length > 0) {
    const visibleFiles = files.slice(0, MAX_SUMMARY_FILES).join(', ');
    const extraFiles =
      files.length > MAX_SUMMARY_FILES ? ` (+${files.length - MAX_SUMMARY_FILES} more)` : '';
    parts.push(`Files (${files.length}): ${visibleFiles}${extraFiles}`);
  }

  return {
    total,
    errors,
    files,
    summary: `${parts.join('. ')}.`,
  };
}

/**
 * Collect compact deterministic rollup counts, filtered repo-relative files,
 * and summary prose from active and archived observations for a session. Never uses an LLM (Rule 1).
 */
function collectSessionSummaryData(
  db: ReturnType<typeof getDb>,
  sessionId: string,
  cwd?: string | null,
  projectId?: string | null
): SessionSummaryRollup {
  const stats = db
    .prepare(
      `
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN failed = 1 THEN 1 ELSE 0 END), 0) AS errors
      FROM (
        SELECT failed FROM observations WHERE session_id = ?
        UNION ALL
        SELECT failed FROM observations_archive WHERE session_id = ?
      )
      `
    )
    .get(sessionId, sessionId) as { total: number; errors: number };

  if (stats.total === 0) {
    return formatSessionSummaryFromParts(0, 0, [], [], cwd, projectId);
  }

  const toolRows = db
    .prepare(
      `
      SELECT DISTINCT tool_name
      FROM (
        SELECT tool_name FROM observations WHERE session_id = ? AND tool_name IS NOT NULL AND tool_name != ''
        UNION ALL
        SELECT tool_name FROM observations_archive WHERE session_id = ? AND tool_name IS NOT NULL AND tool_name != ''
      )
      ORDER BY tool_name ASC
      `
    )
    .all(sessionId, sessionId) as Array<{ tool_name: string }>;

  const fileRows = db
    .prepare(
      `
      SELECT DISTINCT file_path
      FROM (
        SELECT file_path FROM observations WHERE session_id = ? AND file_path IS NOT NULL AND file_path != ''
        UNION ALL
        SELECT file_path FROM observations_archive WHERE session_id = ? AND file_path IS NOT NULL AND file_path != ''
      )
      ORDER BY file_path ASC
      `
    )
    .all(sessionId, sessionId) as Array<{ file_path: string }>;

  return formatSessionSummaryFromParts(
    stats.total,
    stats.errors,
    toolRows.map((r) => r.tool_name),
    fileRows.map((r) => r.file_path),
    cwd,
    projectId
  );
}

function getSessionRaw(db: ReturnType<typeof getDb>, id: string): SessionRecord | undefined {
  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
    | SessionRecord
    | undefined;
}

function hydrateLiveSessionStats(
  db: ReturnType<typeof getDb>,
  sessions: SessionRecord[]
): SessionRecord[] {
  if (sessions.length === 0) return sessions;

  const countsBySessionId = new Map<string, { total: number; errors: number }>();
  const uniqueIds = Array.from(new Set(sessions.map((s) => s.id)));
  for (let i = 0; i < uniqueIds.length; i += STATS_BATCH_SIZE) {
    const batch = uniqueIds.slice(i, i + STATS_BATCH_SIZE);
    const placeholders = batch.map(() => '?').join(',');
    const rows = db
      .prepare(
        `
        SELECT
          session_id,
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN failed = 1 THEN 1 ELSE 0 END), 0) AS errors
        FROM (
          SELECT session_id, failed FROM observations WHERE session_id IN (${placeholders})
          UNION ALL
          SELECT session_id, failed FROM observations_archive WHERE session_id IN (${placeholders})
        )
        GROUP BY session_id
        `
      )
      .all(...batch, ...batch) as Array<{ session_id: string; total: number; errors: number }>;
    for (const r of rows) {
      countsBySessionId.set(r.session_id, { total: r.total, errors: r.errors });
    }
  }

  const rollupIdSet = new Set<string>();
  const parsedBySessionId = new Map<string, { total: number; errors: number } | null>();
  for (const sess of sessions) {
    const counts = countsBySessionId.get(sess.id) ?? { total: 0, errors: 0 };
    if (sess.status === 'active') {
      if (counts.total > 0) {
        rollupIdSet.add(sess.id);
      }
    } else {
      const parsed = isAutoRollupSummary(sess.summary)
        ? parseAutoRollupCounts(sess.summary)
        : null;
      parsedBySessionId.set(sess.id, parsed);
      // Only recompute on late-arriving observations; preserve stored rollups/counts after 90-day observation purge
      if (parsed !== null && (counts.total > parsed.total || counts.errors > parsed.errors)) {
        rollupIdSet.add(sess.id);
      }
    }
  }

  const toolsBySession = new Map<string, string[]>();
  const filesBySession = new Map<string, string[]>();
  const rollupIds = Array.from(rollupIdSet);
  for (let i = 0; i < rollupIds.length; i += STATS_BATCH_SIZE) {
    const batch = rollupIds.slice(i, i + STATS_BATCH_SIZE);
    const placeholders = batch.map(() => '?').join(',');

    const toolRows = db
      .prepare(
        `
        SELECT DISTINCT session_id, tool_name
        FROM (
          SELECT session_id, tool_name FROM observations WHERE session_id IN (${placeholders}) AND tool_name IS NOT NULL AND tool_name != ''
          UNION ALL
          SELECT session_id, tool_name FROM observations_archive WHERE session_id IN (${placeholders}) AND tool_name IS NOT NULL AND tool_name != ''
        )
        ORDER BY tool_name ASC
        `
      )
      .all(...batch, ...batch) as Array<{ session_id: string; tool_name: string }>;
    for (const r of toolRows) {
      const list = toolsBySession.get(r.session_id);
      if (list) list.push(r.tool_name);
      else toolsBySession.set(r.session_id, [r.tool_name]);
    }

    const fileRows = db
      .prepare(
        `
        SELECT DISTINCT session_id, file_path
        FROM (
          SELECT session_id, file_path FROM observations WHERE session_id IN (${placeholders}) AND file_path IS NOT NULL AND file_path != ''
          UNION ALL
          SELECT session_id, file_path FROM observations_archive WHERE session_id IN (${placeholders}) AND file_path IS NOT NULL AND file_path != ''
        )
        ORDER BY file_path ASC
        `
      )
      .all(...batch, ...batch) as Array<{ session_id: string; file_path: string }>;
    for (const r of fileRows) {
      const list = filesBySession.get(r.session_id);
      if (list) list.push(r.file_path);
      else filesBySession.set(r.session_id, [r.file_path]);
    }
  }

  return sessions.map((sess) => {
    const counts = countsBySessionId.get(sess.id) ?? { total: 0, errors: 0 };
    const parsed = parsedBySessionId.get(sess.id) ?? null;
    let summary = sess.summary;
    if (rollupIdSet.has(sess.id)) {
      const computed = formatSessionSummaryFromParts(
        counts.total,
        counts.errors,
        toolsBySession.get(sess.id) ?? [],
        filesBySession.get(sess.id) ?? [],
        sess.cwd,
        sess.project_id
      );
      summary = redactSecrets(computed.summary);
    }
    return {
      ...sess,
      observation_count:
        sess.status === 'active' ? counts.total : Math.max(counts.total, parsed?.total ?? 0),
      error_count:
        sess.status === 'active' ? counts.errors : Math.max(counts.errors, parsed?.errors ?? 0),
      summary,
    };
  });
}

/**
 * End a session, setting ended_at, status, files_touched_json, and a
 * compact arithmetic summary if none was provided.
 */
export function endSession(
  id: string,
  input: EndSessionInput = {}
): SessionRecord | undefined {
  const db = getDb();
  const existing = getSessionRaw(db, id);
  if (!existing) return undefined;

  const status: SessionStatus = input.status ?? 'completed';
  if (!VALID_SESSION_STATUSES.has(status)) {
    throw makeSchemaError(
      `Invalid session status '${String(status)}'. Must be 'active', 'paused', 'completed', or 'abandoned'`
    );
  }

  const rollup = collectSessionSummaryData(db, id, existing.cwd, existing.project_id);

  const filesTouched = input.filesTouched ?? input.files_touched;
  let filesTouchedJson = existing.files_touched_json;
  if (Array.isArray(filesTouched)) {
    const sanitizedFiles = normalizeUniqueSessionFiles(
      filesTouched.filter((f): f is string => typeof f === 'string'),
      existing.cwd,
      existing.project_id
    );
    filesTouchedJson = JSON.stringify(sanitizedFiles);
  } else if (rollup.files.length > 0) {
    filesTouchedJson = JSON.stringify(rollup.files);
  }

  const providedSummary = optionalString(input.summary, 'summary');
  const summary = redactSecrets(providedSummary ?? rollup.summary);

  const rawHandoff =
    input.handoffSummaryId !== undefined
      ? input.handoffSummaryId
      : input.handoff_summary_id;
  const handoffSummaryId =
    optionalString(rawHandoff, 'handoff_summary_id') ?? existing.handoff_summary_id;

  db.prepare(
    `
    UPDATE sessions
    SET status = ?,
        ended_at = datetime('now'),
        summary = ?,
        files_touched_json = ?,
        handoff_summary_id = ?
    WHERE id = ?
    `
  ).run(status, summary, filesTouchedJson, handoffSummaryId, id);

  const ended = getSession(id)!;
  try {
    emitBrainEvent({
      category: 'SESSION',
      variant: 'neutral',
      domain: 'sessions',
      message: `Session ended: ${ended.project_id ?? 'global'}`,
      project_id: ended.project_id,
      record_id: ended.id,
    });
  } catch {
    // Never disrupt session persistence
  }
  return ended;
}

export function getSession(id: string): SessionRecord | undefined {
  const db = getDb();
  const row = getSessionRaw(db, id);
  if (!row) return undefined;
  return hydrateLiveSessionStats(db, [row])[0];
}

export function listSessions(filters?: {
  projectId?: string;
  includeAncestors?: boolean;
  includeChildren?: boolean;
  includeGlobal?: boolean;
  userId?: string;
  status?: string;
  agentName?: string;
  limit?: number;
}): SessionRecord[] {
  const db = getDb();
  const conditions: string[] = [];
  const params: unknown[] = [];

  const cleanProjectId =
    typeof filters?.projectId === 'string' && filters.projectId.trim()
      ? filters.projectId.trim()
      : undefined;
  const cleanUserId =
    typeof filters?.userId === 'string' && filters.userId.trim() ? filters.userId.trim() : undefined;
  const hasIncludeGlobal = filters?.includeGlobal !== undefined;

  let queryProjectId: string | null = null;
  const shouldAttachTier = Boolean(cleanProjectId || hasIncludeGlobal || cleanUserId);

  if (cleanProjectId) {
    const scopeSql = buildHierarchicalScopeSql({
      projectId: cleanProjectId,
      includeAncestors: filters?.includeAncestors ?? true,
      includeChildren: filters?.includeChildren ?? false,
      includeGlobal: filters?.includeGlobal === true,
      userId: cleanUserId,
    });
    conditions.push(scopeSql.clause);
    params.push(...scopeSql.params);
    queryProjectId = scopeSql.normalizedProjectId;
  } else if (hasIncludeGlobal) {
    if (filters!.includeGlobal === true) {
      const scopeSql = buildHierarchicalScopeSql({
        includeGlobal: true,
        userId: cleanUserId,
      });
      conditions.push(scopeSql.clause);
      params.push(...scopeSql.params);
    } else {
      conditions.push("scope != 'global'");
      if (cleanUserId) {
        conditions.push('user_id = ?');
        params.push(cleanUserId);
      }
    }
  } else if (cleanUserId) {
    conditions.push('user_id = ?');
    params.push(cleanUserId);
  }

  if (typeof filters?.status === 'string' && filters.status.trim()) {
    conditions.push('status = ?');
    params.push(filters.status.trim());
  }

  if (typeof filters?.agentName === 'string' && filters.agentName.trim()) {
    conditions.push('agent_name = ?');
    params.push(filters.agentName.trim());
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = filters?.limit ?? 50;
  params.push(limit);

  const rows = db
    .prepare(
      `
      SELECT * FROM sessions
      ${whereClause}
      ORDER BY started_at DESC, rowid DESC
      LIMIT ?
      `
    )
    .all(...params) as SessionRecord[];

  const hydrated = hydrateLiveSessionStats(db, rows);

  if (!shouldAttachTier) {
    return hydrated;
  }

  return hydrated.map((row) => ({
    ...row,
    match_tier: classifyMatchTier(row.scope, row.project_id, queryProjectId).match_tier,
  }));
}

function clampOffset(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  return Math.floor(raw);
}

function truncatePreview(value: string | null): string | null {
  if (value === null || value.length <= MAX_PREVIEW_CHARS) return value;
  return value.slice(0, MAX_PREVIEW_CHARS) + TRUNCATED_SUFFIX;
}

export function getSessionDetails(
  id: string,
  options: SessionQueryOptions = {}
): SessionDetails | undefined {
  const session = getSession(id);
  if (!session) return undefined;

  const limit = clampLimit(options.limit, DEFAULT_DETAIL_LIMIT, MAX_DETAIL_LIMIT);
  const offset = clampOffset(options.offset);

  const db = getDb();
  const rawObservations = db
    .prepare('SELECT * FROM observations WHERE session_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?')
    .all(id, limit, offset) as ObservationRecord[];

  const observations = rawObservations.map((obs) => ({
    ...obs,
    input: truncatePreview(obs.input),
    output: truncatePreview(obs.output),
  }));

  const notes = db
    .prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE session_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?`)
    .all(id, limit, offset) as NoteRecord[];

  const actions = db
    .prepare(`SELECT ${ACTION_COLUMNS} FROM actions WHERE session_id = ? ORDER BY created_at ASC LIMIT ? OFFSET ?`)
    .all(id, limit, offset) as ActionRecord[];

  return { session, observations, notes, actions };
}

/**
 * Build a chronological replay timeline of observations, notes, and actions
 * associated with a session.
 */
export function getSessionReplay(
  id: string,
  options: SessionQueryOptions = {}
): SessionReplay | undefined {
  const details = getSessionDetails(id, options);
  if (!details) return undefined;

  const timeline: SessionReplayItem[] = [
    ...details.observations.map((obs): SessionReplayItem => ({
      kind: 'observation',
      timestamp: toIsoTimestamp(obs.created_at, { fallback: 'raw' }),
      id: obs.id,
      title: obs.tool_name ? `${obs.kind}: ${obs.tool_name}` : obs.kind,
      detail: obs.output ?? obs.input ?? null,
      meta: {
        obs_kind: obs.kind,
        tool_name: obs.tool_name,
        file_path: obs.file_path,
        duration_ms: obs.duration_ms,
        failed: obs.failed === 1,
      },
    })),
    ...details.notes.map((note): SessionReplayItem => ({
      kind: 'note',
      timestamp: toIsoTimestamp(note.created_at, { fallback: 'raw' }),
      id: note.id,
      title: note.title,
      detail: note.content,
      meta: {
        type: note.type,
        scope: note.scope,
        version: note.version,
      },
    })),
    ...details.actions.map((action): SessionReplayItem => ({
      kind: 'action',
      timestamp: toIsoTimestamp(action.created_at, { fallback: 'raw' }),
      id: action.id,
      title: action.title,
      detail: action.description,
      meta: {
        status: action.status,
        priority: action.priority,
        blocked_reason: action.blocked_reason,
      },
    })),
  ];

  timeline.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  return {
    session: details.session,
    timeline,
  };
}

const HANDOFF_PREFERENCE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const EXPLICIT_HANDOFF_PREDICATE = `
  (
    (handoff_summary_id IS NOT NULL AND trim(handoff_summary_id) != '')
    OR (
      summary != '0 observations recorded.'
      AND summary NOT GLOB '[0-9]* observations ([0-9]* errors)*'
    )
  )
`;

function pickPreferredLatestSession(
  newestStmt: { get: (...params: unknown[]) => unknown },
  handoffStmt: { get: (...params: unknown[]) => unknown },
  ...params: unknown[]
): SessionRecord | undefined {
  const newestRow = newestStmt.get(...params) as SessionRecord | undefined;
  if (!newestRow) return undefined;
  const handoffRow = handoffStmt.get(...params) as SessionRecord | undefined;
  if (!handoffRow || handoffRow.id === newestRow.id) return newestRow;

  const newestMs = newestRow.ended_at ? Date.parse(toIsoTimestamp(newestRow.ended_at, { fallback: 'raw' })) : Number.NaN;
  const handoffMs = handoffRow.ended_at ? Date.parse(toIsoTimestamp(handoffRow.ended_at, { fallback: 'raw' })) : Number.NaN;
  if (
    Number.isFinite(newestMs) &&
    Number.isFinite(handoffMs) &&
    newestMs - handoffMs <= HANDOFF_PREFERENCE_WINDOW_MS
  ) {
    return handoffRow;
  }
  return newestRow;
}

/**
 * Return the most recent ended session with a non-empty summary for a project
 * (falling back through ancestor projects when includeAncestors !== false, or
 * global if no projectId is given), preferring handoff/agent-written summaries
 * within 14 days of recent activity ahead of automatic rollups, or null if none exists.
 */
export function getLatestSessionSummary(
  projectId?: string,
  options?: { includeAncestors?: boolean; userId?: string }
): SessionRecord | null {
  const db = getDb();
  const cleanProject = typeof projectId === 'string' ? projectId.trim() || null : null;
  const cleanUserId =
    typeof options?.userId === 'string' && options.userId.trim() ? options.userId.trim() : null;
  const userClause = cleanUserId ? ' AND user_id = ?' : '';
  const userParams = cleanUserId ? [cleanUserId] : [];

  if (cleanProject) {
    const norm = normalizeProjectId(cleanProject);
    const targetProject = norm.ok ? norm.projectId : cleanProject;
    const newestStmt = db.prepare(
      `
      SELECT * FROM sessions
      WHERE project_id = ? AND scope = 'project'${userClause}
        AND ended_at IS NOT NULL
        AND summary IS NOT NULL AND summary != ''
      ORDER BY ended_at DESC, rowid DESC
      LIMIT 1
      `
    );
    const handoffStmt = db.prepare(
      `
      SELECT * FROM sessions
      WHERE project_id = ? AND scope = 'project'${userClause}
        AND ended_at IS NOT NULL
        AND summary IS NOT NULL AND summary != ''
        AND ${EXPLICIT_HANDOFF_PREDICATE}
      ORDER BY ended_at DESC, rowid DESC
      LIMIT 1
      `
    );

    const exactRow = pickPreferredLatestSession(newestStmt, handoffStmt, targetProject, ...userParams);
    if (exactRow) {
      return {
        ...exactRow,
        match_tier: 'exact',
      };
    }

    if (options?.includeAncestors !== false) {
      const ancestors = getProjectAncestors(targetProject).slice(0, -1).reverse();
      for (const ancestor of ancestors) {
        const ancestorRow = pickPreferredLatestSession(newestStmt, handoffStmt, ancestor, ...userParams);
        if (ancestorRow) {
          return {
            ...ancestorRow,
            match_tier: classifyMatchTier(ancestorRow.scope, ancestorRow.project_id, targetProject).match_tier,
          };
        }
      }
    }

    return null;
  }

  const newestGlobalStmt = db.prepare(
    `
    SELECT * FROM sessions
    WHERE scope = 'global'${userClause}
      AND ended_at IS NOT NULL
      AND summary IS NOT NULL AND summary != ''
    ORDER BY ended_at DESC, rowid DESC
    LIMIT 1
    `
  );
  const handoffGlobalStmt = db.prepare(
    `
    SELECT * FROM sessions
    WHERE scope = 'global'${userClause}
      AND ended_at IS NOT NULL
      AND summary IS NOT NULL AND summary != ''
      AND ${EXPLICIT_HANDOFF_PREDICATE}
    ORDER BY ended_at DESC, rowid DESC
    LIMIT 1
    `
  );
  const row = pickPreferredLatestSession(newestGlobalStmt, handoffGlobalStmt, ...userParams);
  return row ? { ...row, match_tier: 'global' } : null;
}

const EXPORT_SESSIONS_PAGE_SIZE = 500;
const SESSION_EXPORT_COLUMNS =
  'id, scope, project_id, user_id, agent_id, agent_name, cwd, status, started_at, ended_at, summary, files_touched_json, handoff_summary_id';

export interface ExportSessionsOptions {
  projectId?: string;
  includeAncestors?: boolean;
  includeChildren?: boolean;
  includeGlobal?: boolean;
  pageSize?: number;
}

/**
 * Cursor-paged read-only export of all matching sessions.
 */
export function exportAllSessions(options?: ExportSessionsOptions): SessionRecord[] {
  const db = getDb();
  const pageSize = clampLimit(options?.pageSize, EXPORT_SESSIONS_PAGE_SIZE, 2000);

  const baseConditions: string[] = [];
  const baseParams: unknown[] = [];

  const scopeSql = buildExportScopeSql({
    projectId: options?.projectId,
    includeAncestors: options?.includeAncestors ?? false,
    includeChildren: options?.includeChildren ?? false,
    includeGlobal: options?.includeGlobal ?? false,
  });
  if (scopeSql.clause) {
    baseConditions.push(scopeSql.clause);
    baseParams.push(...scopeSql.params);
  }

  const results: SessionRecord[] = [];
  let lastRowId = 0;

  while (true) {
    const conditions = [...baseConditions, 'rowid > ?'];
    const params = [...baseParams, lastRowId, pageSize];
    const rows = db
      .prepare(
        `
        SELECT rowid AS _export_rowid, ${SESSION_EXPORT_COLUMNS}
        FROM sessions
        WHERE ${conditions.join(' AND ')}
        ORDER BY rowid ASC
        LIMIT ?
        `
      )
      .all(...params) as Array<SessionRecord & { _export_rowid: number }>;

    if (rows.length === 0) break;
    lastRowId = Number(rows[rows.length - 1]._export_rowid);

    for (const row of rows) {
      const { _export_rowid: _ignored, ...record } = row;
      results.push(record);
    }

    if (rows.length < pageSize) break;
  }

  return results;
}
