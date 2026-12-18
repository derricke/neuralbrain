import { getDb } from '../lib/db';
import { normalizeUtcIso, parseTimestampMs } from '../lib/recurrence';
import { buildHierarchicalScopeSql, normalizeProjectId } from '../lib/scope';
import { clampLimit } from '../lib/validation';
import { NoteScope, NoteType } from './noteStore';

/**
 * Curated note hygiene thresholds.
 *
 * Measured against the live `neuralbrain` store (66 active project notes across 93 referenced
 * files in `note_files`):
 * - Active notes per file distribution: 1->41, 2->19, 3->9, 4->7, 5->5, 6..20->12
 *   (core hub files: src/learning/search.ts=20, src/learning/embedWorker.ts=12,
 *   src/lib/db.ts=11, src/mcp/server.ts=9, docker-compose.yml=8, src/cli.ts=8,
 *   src/app.ts=5, src/routes/mcp.ts=5).
 * - Deduplicated same-(project, type) overlap pairs by threshold:
 *   N=3 -> 7 pairs, N=4 -> 18 pairs, N=5 -> 46 pairs, N=6 -> 53 pairs.
 *
 * Setting `HOT_FILE_MAX_ACTIVE_NOTES = 4` covers 81.7% (76/93) of referenced files while
 * excluding the 5+ active-note hub files where overlap pair volume jumps 2.6x.
 */
export const NOTE_HYGIENE_CONSTANTS = {
  HOT_FILE_MAX_ACTIVE_NOTES: 4,
  DEFAULT_HYGIENE_LIMIT: 50,
  MAX_HYGIENE_LIMIT: 200,
  DEFAULT_OVERLAP_CAP: 50,
} as const;

const FILE_PATH_SEPARATOR = '\x1f';

export interface NoteHygieneOptions {
  projectId?: string;
  includeAncestors?: boolean;
  includeChildren?: boolean;
  includeGlobal?: boolean;
  userId?: string;
  limit?: number;
  overlapLimit?: number;
  hotFileMaxActiveNotes?: number;
  now?: string | Date;
}

export interface ExpiredNoteItem {
  id: string;
  scope: NoteScope;
  project_id: string | null;
  type: NoteType;
  title: string;
  version: number;
  valid_from: string | null;
  valid_until: string;
  updated_at: number;
}

export interface SiblingHeadSummary {
  id: string;
  scope: NoteScope;
  project_id: string | null;
  type: NoteType;
  title: string;
  version: number;
  updated_at: number;
}

export interface SiblingHeadConflictItem {
  parent_id: string;
  heads: SiblingHeadSummary[];
}

export interface PotentialOverlapNoteRef {
  id: string;
  title: string;
  updated_at: number;
}

export interface PotentialOverlapItem {
  label: 'potential overlap';
  project_id: string;
  type: NoteType;
  shared_files: string[];
  note_a: PotentialOverlapNoteRef;
  note_b: PotentialOverlapNoteRef;
}

export interface NoteHygieneReport {
  checked_at: string;
  scope_notes: {
    hierarchical_subprojects: string;
    global_and_unknown: string;
  };
  thresholds: {
    hot_file_max_active_notes: number;
    limit: number;
    overlap_cap: number;
  };
  counts: {
    expired: number;
    sibling_head_conflicts: number;
    potential_overlaps: number;
    total: number;
  };
  expired: ExpiredNoteItem[];
  sibling_head_conflicts: SiblingHeadConflictItem[];
  potential_overlaps: PotentialOverlapItem[];
  truncated: {
    expired: boolean;
    sibling_head_conflicts: boolean;
    potential_overlaps: boolean;
  };
}

/**
 * Evaluates server-side SQLite curated-note hygiene:
 * 1. Expired active notes (`is_latest = 1 AND valid_until IS NOT NULL AND valid_until <= now`).
 * 2. Sibling-head conflicts (active notes with `is_latest = 1` sharing the same `supersedes` parent).
 * 3. Bounded potential file overlaps via a single SQL self-join using `idx_note_files_f` across
 *    active non-expired `scope = 'project'` notes with equal non-null `project_id`, identical
 *    `type`, and shared non-hot `file_path` (excluding files referenced by `> N` active notes).
 *
 * Hierarchical subprojects & `global`/`unknown` handling:
 * - When `projectId` is supplied, expired notes and sibling-head conflicts follow the requested
 *   hierarchy (`includeAncestors`, `includeChildren`, `includeGlobal`).
 * - Potential file overlaps strictly require `scope = 'project'` and `n1.project_id = n2.project_id`:
 *   hierarchical subprojects are never cross-joined with ancestors or children, and `global`/
 *   `unknown` notes are excluded from file overlap detection because `project_id` is NULL.
 */
export function getNoteHygiene(options?: NoteHygieneOptions): NoteHygieneReport {
  const db = getDb();

  let normalizedProjectId: string | undefined;
  if (typeof options?.projectId === 'string' && options.projectId.trim() !== '') {
    const norm = normalizeProjectId(options.projectId);
    if (!norm.ok) {
      const err = new Error(norm.error);
      (err as any).code = 'SCHEMA_INVALID';
      throw err;
    }
    normalizedProjectId = norm.projectId;
  }

  const nowIso =
    options?.now !== undefined
      ? normalizeUtcIso(options.now, 'now') || new Date().toISOString()
      : new Date().toISOString();
  const nowMs = parseTimestampMs(nowIso) ?? Date.now();

  const limit = clampLimit(
    options?.limit,
    NOTE_HYGIENE_CONSTANTS.DEFAULT_HYGIENE_LIMIT,
    NOTE_HYGIENE_CONSTANTS.MAX_HYGIENE_LIMIT,
    { nonPositiveFallback: 'default' }
  );
  const overlapCap = clampLimit(
    options?.overlapLimit ?? options?.limit,
    NOTE_HYGIENE_CONSTANTS.DEFAULT_OVERLAP_CAP,
    NOTE_HYGIENE_CONSTANTS.MAX_HYGIENE_LIMIT,
    { nonPositiveFallback: 'default' }
  );
  const hotFileMax = clampLimit(
    options?.hotFileMaxActiveNotes,
    NOTE_HYGIENE_CONSTANTS.HOT_FILE_MAX_ACTIVE_NOTES,
    NOTE_HYGIENE_CONSTANTS.MAX_HYGIENE_LIMIT,
    { nonPositiveFallback: 'default' }
  );

  const includeAncestors = options?.includeAncestors !== false;
  const includeChildren = options?.includeChildren === true;
  const includeGlobal = options?.includeGlobal !== false;
  const cleanUserId =
    typeof options?.userId === 'string' && options.userId.trim() !== ''
      ? options.userId.trim()
      : undefined;

  // Build scope clause for expired & sibling-head checks
  const buildScopeFilter = (tableAlias: string, forProjectOnlyOverlaps = false) => {
    if (normalizedProjectId) {
      return buildHierarchicalScopeSql({
        tableAlias,
        projectId: normalizedProjectId,
        includeAncestors,
        includeChildren,
        includeGlobal: forProjectOnlyOverlaps ? false : includeGlobal,
        userId: cleanUserId,
      });
    }
    const prefix = `${tableAlias}.`;
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!forProjectOnlyOverlaps && !includeGlobal) {
      clauses.push(`${prefix}scope != 'global'`);
    }
    if (cleanUserId) {
      clauses.push(`${prefix}user_id = ?`);
      params.push(cleanUserId);
    }
    return {
      clause: clauses.length > 0 ? clauses.join(' AND ') : '1 = 1',
      params,
      normalizedProjectId: null,
    };
  };

  // -------------------------------------------------------------------------
  // 1. Expired active notes (valid_until IS NOT NULL AND valid_until <= now)
  // -------------------------------------------------------------------------
  const expiredScope = buildScopeFilter('n', false);
  const expiredCandidates = db
    .prepare(`
      SELECT n.id, n.scope, n.project_id, n.type, n.title, n.version, n.valid_from, n.valid_until, n.updated_at
      FROM notes n
      WHERE n.is_latest = 1
        AND n.valid_until IS NOT NULL
        AND n.valid_until <= ?
        AND ${expiredScope.clause}
      ORDER BY n.valid_until ASC, n.updated_at DESC, n.id ASC
      LIMIT ?
    `)
    .all(nowIso, ...expiredScope.params, limit + 1) as Array<{
    id: string;
    scope: NoteScope;
    project_id: string | null;
    type: NoteType;
    title: string;
    version: number;
    valid_from: string | null;
    valid_until: string;
    updated_at: number;
  }>;

  const allExpired = expiredCandidates.filter((row) => {
    const ms = parseTimestampMs(row.valid_until);
    return ms !== null && ms <= nowMs;
  });
  const expiredTruncated = allExpired.length > limit;
  const expired = allExpired.slice(0, limit);

  // -------------------------------------------------------------------------
  // 2. Sibling-head conflicts (active notes sharing the same supersedes parent)
  //    Enforce scope (Rule 4) and user_id (Rule 7) directly on the grouped rows
  //    AND the fetched head rows so out-of-scope / other-user heads never leak.
  // -------------------------------------------------------------------------
  const conflictScope = buildScopeFilter('n', false);
  const conflictParents = db
    .prepare(`
      SELECT n.supersedes AS parent_id, MAX(n.updated_at) AS latest_updated_at
      FROM notes n
      WHERE n.is_latest = 1
        AND n.supersedes IS NOT NULL
        AND ${conflictScope.clause}
      GROUP BY n.supersedes
      HAVING COUNT(*) > 1
      ORDER BY latest_updated_at DESC, parent_id ASC
      LIMIT ?
    `)
    .all(...conflictScope.params, limit + 1) as Array<{
    parent_id: string;
    latest_updated_at: number;
  }>;

  const conflictsTruncated = conflictParents.length > limit;
  const boundedParentIds = conflictParents.slice(0, limit).map((r) => r.parent_id);
  const siblingHeadConflicts: SiblingHeadConflictItem[] = [];

  if (boundedParentIds.length > 0) {
    const placeholders = boundedParentIds.map(() => '?').join(',');
    const headRows = db
      .prepare(`
        SELECT n.id, n.scope, n.project_id, n.type, n.title, n.version, n.supersedes, n.updated_at
        FROM notes n
        WHERE n.is_latest = 1
          AND n.supersedes IN (${placeholders})
          AND ${conflictScope.clause}
        ORDER BY n.updated_at DESC, n.id ASC
      `)
      .all(...boundedParentIds, ...conflictScope.params) as Array<
      SiblingHeadSummary & { supersedes: string }
    >;

    const byParent = new Map<string, SiblingHeadSummary[]>();
    for (const row of headRows) {
      const list = byParent.get(row.supersedes) ?? [];
      list.push({
        id: row.id,
        scope: row.scope,
        project_id: row.project_id,
        type: row.type,
        title: row.title,
        version: row.version,
        updated_at: row.updated_at,
      });
      byParent.set(row.supersedes, list);
    }

    for (const parentId of boundedParentIds) {
      const heads = byParent.get(parentId) ?? [];
      if (heads.length > 1) {
        siblingHeadConflicts.push({ parent_id: parentId, heads });
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Potential file overlaps (single SQL self-join using idx_note_files_f)
  //    `active_file_counts` intentionally measures project-wide active file
  //    fan-out across all users (hot-file hub detection reflects repository
  //    file density rather than one user's subset), while the paired note rows
  //    strictly enforce `user_id` on BOTH `n1` and `n2` when `userId` is set.
  // -------------------------------------------------------------------------
  const overlapScope = buildScopeFilter('n1', true);
  const n2UserClause = cleanUserId ? 'AND n2.user_id = ?' : '';
  const n2UserParams = cleanUserId ? [cleanUserId] : [];
  const overlapRows = db
    .prepare(`
      WITH active_file_counts AS (
        SELECT n.project_id, nf.file_path, COUNT(DISTINCT n.id) AS active_count
        FROM note_files nf
        JOIN notes n ON n.id = nf.note_id
        WHERE n.is_latest = 1
          AND n.scope = 'project'
          AND n.project_id IS NOT NULL
          AND (n.valid_until IS NULL OR n.valid_until > ?)
        GROUP BY n.project_id, nf.file_path
        HAVING COUNT(DISTINCT n.id) <= ?
      )
      SELECT
        n1.id AS note_a_id,
        n1.title AS note_a_title,
        n1.updated_at AS note_a_updated_at,
        n2.id AS note_b_id,
        n2.title AS note_b_title,
        n2.updated_at AS note_b_updated_at,
        n1.project_id AS project_id,
        n1.type AS type,
        GROUP_CONCAT(nf1.file_path, char(31)) AS shared_files_raw,
        COUNT(DISTINCT nf1.file_path) AS shared_file_count
      FROM note_files nf1
      JOIN note_files nf2
        ON nf1.file_path = nf2.file_path
       AND nf1.note_id < nf2.note_id
      JOIN notes n1 ON n1.id = nf1.note_id
      JOIN notes n2 ON n2.id = nf2.note_id
      JOIN active_file_counts afc
        ON afc.project_id = n1.project_id
       AND afc.file_path = nf1.file_path
      WHERE n1.is_latest = 1
        AND n2.is_latest = 1
        AND n1.scope = 'project'
        AND n2.scope = 'project'
        AND n1.project_id IS NOT NULL
        AND n1.project_id = n2.project_id
        AND n1.type = n2.type
        AND (n1.valid_until IS NULL OR n1.valid_until > ?)
        AND (n2.valid_until IS NULL OR n2.valid_until > ?)
        AND ${overlapScope.clause}
        ${n2UserClause}
      GROUP BY n1.id, n2.id
      ORDER BY shared_file_count DESC, MAX(n1.updated_at, n2.updated_at) DESC, n1.id ASC, n2.id ASC
      LIMIT ?
    `)
    .all(
      nowIso,
      hotFileMax,
      nowIso,
      nowIso,
      ...overlapScope.params,
      ...n2UserParams,
      overlapCap + 1
    ) as Array<{
    note_a_id: string;
    note_a_title: string;
    note_a_updated_at: number;
    note_b_id: string;
    note_b_title: string;
    note_b_updated_at: number;
    project_id: string;
    type: NoteType;
    shared_files_raw: string | null;
    shared_file_count: number;
  }>;

  const overlapsTruncated = overlapRows.length > overlapCap;
  const potentialOverlaps: PotentialOverlapItem[] = overlapRows
    .slice(0, overlapCap)
    .map((row) => ({
      label: 'potential overlap' as const,
      project_id: row.project_id,
      type: row.type,
      shared_files: Array.from(
        new Set(
          (row.shared_files_raw ? row.shared_files_raw.split(FILE_PATH_SEPARATOR) : []).filter(Boolean)
        )
      ).sort(),
      note_a: {
        id: row.note_a_id,
        title: row.note_a_title,
        updated_at: row.note_a_updated_at,
      },
      note_b: {
        id: row.note_b_id,
        title: row.note_b_title,
        updated_at: row.note_b_updated_at,
      },
    }));

  return {
    checked_at: nowIso,
    scope_notes: {
      hierarchical_subprojects:
        'When project_id is provided, expired and sibling_head_conflicts include the requested hierarchy (include_ancestors/include_children/include_global); potential_overlaps only compare active project notes with identical project_id (never across different subprojects).',
      global_and_unknown:
        'global and unknown notes are checked for expired valid_until and sibling_head_conflicts, and are excluded from potential_overlaps because project_id is null.',
    },
    thresholds: {
      hot_file_max_active_notes: hotFileMax,
      limit,
      overlap_cap: overlapCap,
    },
    counts: {
      expired: expired.length,
      sibling_head_conflicts: siblingHeadConflicts.length,
      potential_overlaps: potentialOverlaps.length,
      total: expired.length + siblingHeadConflicts.length + potentialOverlaps.length,
    },
    expired,
    sibling_head_conflicts: siblingHeadConflicts,
    potential_overlaps: potentialOverlaps,
    truncated: {
      expired: expiredTruncated,
      sibling_head_conflicts: conflictsTruncated,
      potential_overlaps: overlapsTruncated,
    },
  };
}
