import { randomUUID } from 'crypto';
import { getDb } from '../lib/db';
import { logger } from '../lib/logger';
import { redactSecrets } from '../lib/redactSecrets';
import {
  buildExportScopeSql,
  buildHierarchicalScopeSql,
  classifyMatchTier,
  MatchTier,
  resolveScope,
} from '../lib/scope';
import { transaction } from '../lib/sqlite';
import { clampLimit } from '../lib/validation';

export type FailureScope = 'project' | 'global' | 'unknown';

/**
 * Sanitize error text to neutralize prompt injection, strip control characters,
 * normalize line breaks, and truncate to 500 characters.
 */
export function sanitizeErrorText(raw: unknown): string {
  if (raw === null || raw === undefined) return 'Unknown error';
  let text = redactSecrets(String(raw));

  // 1. Normalize line breaks and tabs to single spaces
  text = text.replace(/[\r\n\t]+/g, ' ');

  // 2. Strip any remaining ASCII control characters (0x00-0x1F, 0x7F)
  text = text.replace(/[\x00-\x1F\x7F]/g, '');

  // 3. Neutralize prompt delimiter markers (e.g. [SYSTEM], <|...|>, <<SYS>>)
  text = text
    .replace(/<\|/g, '< |')
    .replace(/\|>/g, '| >')
    .replace(/\[\s*(system|assistant|user|inst|\/system|\/assistant|\/user|\/inst)\s*\]/gi, (match) => `(${match.slice(1, -1)})`)
    .replace(/<<\s*(sys|\/sys)\s*>>/gi, (match) => `(${match.slice(2, -2)})`);

  // 4. Collapse consecutive spaces and trim
  text = text.replace(/\s+/g, ' ').trim();

  // 5. Truncate to at most 500 characters
  if (text.length > 500) {
    text = text.slice(0, 500).trimEnd();
  }

  return text || 'Unknown error';
}

const TRANSIENT_FAILURE_PATTERNS: RegExp[] = [
  /\bMCP error -32602\b/i,
  /\bInput validation error\b/i,
  /\bInvalid arguments for tool\b/i,
  /\b(SCHEMA_INVALID|SCOPE_REQUIRED)\b/,
  /\bfile does not exist\b/i,
  /\bno such file or directory\b/i,
  /^Task failed$/i,
  /\btarget content not found in the file\b/i,
  /\btask is not running\b/i,
  /\bLease ['"][^'"]+['"] has expired\b/i,
  /\bMCP Transport Error:\s*fetch failed\b/i,
];

export const DEFAULT_FAILURE_PATTERN_TTL_DAYS = 30;

/**
 * Returns the configured TTL (in days) after which unseen failure patterns expire
 * from push-injection and active counts. Set `BRAIN_FAILURE_PATTERN_TTL_DAYS=0` to disable.
 */
export function resolveFailurePatternTtlDays(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
    return override;
  }
  const raw = process.env.BRAIN_FAILURE_PATTERN_TTL_DAYS?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return DEFAULT_FAILURE_PATTERN_TTL_DAYS;
}

/**
 * Returns true for transient agent/tool mistakes (schema validation errors,
 * missing-file probes, edit target misses, expired leases, generic task wrappers)
 * that should not be persisted or surfaced as failure patterns.
 */
export function isTransientFailureError(errorText: string): boolean {
  return TRANSIENT_FAILURE_PATTERNS.some((re) => re.test(errorText));
}

export interface FailurePattern {
  id: string;
  scope: FailureScope;
  project_id: string | null;
  user_id?: string | null;
  agent_id?: string | null;
  session_id: string | null;
  task_type: string;
  error_text: string;
  count: number;
  first_seen_at: number;
  last_seen_at: number;
  match_tier?: MatchTier;
}

export function upsertFailurePattern(params: {
  scope: FailureScope;
  projectId?: string | null;
  userId?: string | null;
  user_id?: string | null;
  agentId?: string | null;
  agent_id?: string | null;
  sessionId?: string | null;
  session_id?: string | null;
  taskType?: string | null;
  errorText: string;
}): string | null {
  const { scope } = params;
  const taskType = params.taskType?.trim() || 'unknown';
  const cleanErrorText = sanitizeErrorText(params.errorText);
  const sessionId = (params.sessionId ?? params.session_id)?.trim() || null;
  const userId = (params.userId ?? params.user_id)?.trim() || null;
  const agentId = (params.agentId ?? params.agent_id)?.trim() || null;

  // Normalised here too, or the UNIQUE(project_id, task_type, error_text) key
  // would split one project's failure counts across spellings of its name —
  // and the count is the whole value of this table.
  const scoped = resolveScope(scope, params.projectId ?? null);
  if (!scoped.ok) {
    const err = new Error(scoped.error);
    (err as any).code = 'SCHEMA_INVALID';
    logger.error({ scope, projectId: params.projectId }, err.message);
    throw err;
  }

  if (isTransientFailureError(cleanErrorText)) {
    return null;
  }

  const projectId = scoped.projectId;

  const db = getDb();

  try {
    if (projectId !== null) {
      // For project-scoped rows, project_id is NOT NULL, so standard UNIQUE(project_id, task_type, error_text) applies
      const newId = randomUUID();
      const stmt = db.prepare(`
        INSERT INTO failure_patterns (id, scope, project_id, user_id, agent_id, session_id, task_type, error_text, count, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, unixepoch(), unixepoch())
        ON CONFLICT(project_id, task_type, error_text) DO UPDATE SET
          count = failure_patterns.count + 1,
          user_id = COALESCE(excluded.user_id, failure_patterns.user_id),
          agent_id = COALESCE(excluded.agent_id, failure_patterns.agent_id),
          session_id = COALESCE(excluded.session_id, failure_patterns.session_id),
          last_seen_at = unixepoch()
        RETURNING id
      `);

      const result = stmt.get(
        newId,
        scoped.scope,
        projectId,
        userId,
        agentId,
        sessionId,
        taskType,
        cleanErrorText
      ) as { id: string } | undefined;
      return result?.id ?? newId;
    } else {
      // For global or unknown scope, project_id IS NULL.
      // SQLite UNIQUE constraints treat NULL as distinct, so we use a transaction with check-and-update.
      const tx = transaction(db, () => {
        const existing = db
          .prepare(`
            SELECT id, count FROM failure_patterns
            WHERE scope = ? AND project_id IS NULL AND task_type = ? AND error_text = ?
            LIMIT 1
          `)
          .get(scoped.scope, taskType, cleanErrorText) as { id: string; count: number } | undefined;

        if (existing) {
          db.prepare(`
            UPDATE failure_patterns
            SET count = count + 1,
                user_id = COALESCE(?, user_id),
                agent_id = COALESCE(?, agent_id),
                session_id = COALESCE(?, session_id),
                last_seen_at = unixepoch()
            WHERE id = ?
          `).run(userId, agentId, sessionId, existing.id);
          return existing.id;
        } else {
          const newId = randomUUID();
          db.prepare(`
            INSERT INTO failure_patterns (id, scope, project_id, user_id, agent_id, session_id, task_type, error_text, count, first_seen_at, last_seen_at)
            VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 1, unixepoch(), unixepoch())
          `).run(newId, scoped.scope, userId, agentId, sessionId, taskType, cleanErrorText);
          return newId;
        }
      });

      return tx();
    }
  } catch (error) {
    logger.error(
      {
        scope,
        projectId,
        taskType,
        errorText: cleanErrorText,
        error: error instanceof Error ? error.message : String(error),
      },
      'failed to upsert failure pattern'
    );
    throw error;
  }
}

export function getFailurePatterns(params: {
  projectId?: string | null;
  taskType?: string | null;
  includeAncestors?: boolean;
  includeChildren?: boolean;
  includeGlobal?: boolean;
  userId?: string | null;
  maxAgeDays?: number;
  limit?: number;
}): FailurePattern[] {
  const db = getDb();
  const conditions: string[] = [];
  const queryParams: unknown[] = [];

  const scopeSql = buildHierarchicalScopeSql({
    projectId: params.projectId,
    includeAncestors: params.includeAncestors ?? true,
    includeChildren: params.includeChildren ?? false,
    includeGlobal: params.includeGlobal !== false,
    userId: params.userId,
  });
  conditions.push(scopeSql.clause);
  queryParams.push(...scopeSql.params);

  if (params.taskType) {
    conditions.push('task_type = ?');
    queryParams.push(params.taskType.trim());
  }

  const ttlDays = resolveFailurePatternTtlDays(params.maxAgeDays);
  if (ttlDays > 0) {
    const cutoffEpoch = Math.floor(Date.now() / 1000) - Math.floor(ttlDays * 86400);
    conditions.push('last_seen_at >= ?');
    queryParams.push(cutoffEpoch);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = params.limit ?? 50;
  const fetchLimit = Math.max(limit * 3, limit + 20);
  queryParams.push(fetchLimit);

  try {
    const rows = db
      .prepare(`
        SELECT id, scope, project_id, user_id, agent_id, session_id, task_type, error_text, count, first_seen_at, last_seen_at
        FROM failure_patterns
        ${whereClause}
        ORDER BY count DESC, last_seen_at DESC
        LIMIT ?
      `)
      .all(...queryParams) as FailurePattern[];

    return rows
      .filter((row) => !isTransientFailureError(row.error_text))
      .slice(0, limit)
      .map((row) => ({
        ...row,
        match_tier: classifyMatchTier(row.scope, row.project_id, scopeSql.normalizedProjectId).match_tier,
      }));
  } catch (error) {
    logger.error(
      {
        params,
        error: error instanceof Error ? error.message : String(error),
      },
      'failed to query failure patterns'
    );
    throw error;
  }
}

export function deleteFailurePattern(id: string): { deleted: boolean } {
  const cleanId = id.trim();
  if (!cleanId) return { deleted: false };
  const db = getDb();
  const res = db.prepare('DELETE FROM failure_patterns WHERE id = ?').run(cleanId);
  return { deleted: (res.changes ?? 0) > 0 };
}

export function pruneFailurePatterns(options?: {
  includeStale?: boolean;
  maxAgeDays?: number;
  clearAll?: boolean;
}): { deleted: number } {
  const db = getDb();
  if (options?.clearAll) {
    const res = db.prepare('DELETE FROM failure_patterns').run();
    return { deleted: Number(res.changes ?? 0) };
  }

  const includeStale = options?.includeStale !== false;
  const ttlDays = resolveFailurePatternTtlDays(options?.maxAgeDays);
  const cutoffEpoch =
    includeStale && ttlDays > 0
      ? Math.floor(Date.now() / 1000) - Math.floor(ttlDays * 86400)
      : null;

  const rows = db
    .prepare('SELECT id, error_text, last_seen_at FROM failure_patterns')
    .all() as Array<{ id: string; error_text: string; last_seen_at: number }>;

  const idsToDelete: string[] = [];
  for (const row of rows) {
    const isNoise = isTransientFailureError(row.error_text);
    const isStale = cutoffEpoch !== null && Number(row.last_seen_at) < cutoffEpoch;
    if (isNoise || isStale) {
      idsToDelete.push(row.id);
    }
  }

  if (idsToDelete.length === 0) {
    return { deleted: 0 };
  }

  const delStmt = db.prepare('DELETE FROM failure_patterns WHERE id = ?');
  const tx = transaction(db, () => {
    let deleted = 0;
    for (const id of idsToDelete) {
      const res = delStmt.run(id);
      deleted += Number(res.changes ?? 0);
    }
    return deleted;
  });

  return { deleted: tx() };
}

export function formatCriticalWarnings(
  patterns: Array<{ task_type: string; error_text: string; count: number }>
): string {
  if (!patterns || patterns.length === 0) {
    return '';
  }

  const patternsText = patterns
    .map((p) => {
      const taskType = sanitizeErrorText(p.task_type || 'unknown');
      const errorText = sanitizeErrorText(p.error_text || 'Unknown error');
      const count = Number(p.count) || 1;
      return `- Previous failure when attempting task type '${taskType}': ${errorText} (occurred ${count} times)`;
    })
    .join('\n');

  return `CRITICAL WARNINGS (Learn from past failures in this project):\n${patternsText}`;
}

const EXPORT_FAILURE_PATTERNS_PAGE_SIZE = 500;
const FAILURE_PATTERN_EXPORT_COLUMNS =
  'id, scope, project_id, user_id, agent_id, session_id, task_type, error_text, count, first_seen_at, last_seen_at';

export interface ExportFailurePatternsOptions {
  projectId?: string;
  includeAncestors?: boolean;
  includeChildren?: boolean;
  includeGlobal?: boolean;
  pageSize?: number;
}

/**
 * Cursor-paged read-only export of all matching failure patterns.
 */
export function exportAllFailurePatterns(options?: ExportFailurePatternsOptions): FailurePattern[] {
  const db = getDb();
  const pageSize = clampLimit(options?.pageSize, EXPORT_FAILURE_PATTERNS_PAGE_SIZE, 2000);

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

  const results: FailurePattern[] = [];
  let lastRowId = 0;

  while (true) {
    const conditions = [...baseConditions, 'rowid > ?'];
    const params = [...baseParams, lastRowId, pageSize];
    const rows = db
      .prepare(
        `
        SELECT rowid AS _export_rowid, ${FAILURE_PATTERN_EXPORT_COLUMNS}
        FROM failure_patterns
        WHERE ${conditions.join(' AND ')}
        ORDER BY rowid ASC
        LIMIT ?
        `
      )
      .all(...params) as Array<FailurePattern & { _export_rowid: number }>;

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
