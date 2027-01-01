import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb, getDbPath } from '../lib/db';
import { logger } from '../lib/logger';
import { toIsoTimestamp } from '../lib/recurrence';
import { buildExportScopeSql, normalizeProjectId } from '../lib/scope';
import { openDatabase } from '../lib/sqlite';
import { clampLimit } from '../lib/validation';
import { getAppVersion } from '../lib/version';
import { exportAllActions, type ActionRecord } from './actionStore';
import { exportAllFailurePatterns, type FailurePattern } from './failurePatternStore';
import {
  exportAllEntities,
  exportAllEntityEdges,
  type EntityEdgeRecord,
  type EntityRecord,
} from './graphStore';
import { exportAllNotes, type NoteWithRelations } from './noteStore';
import { exportAllSessions, type SessionRecord } from './sessionStore';
import { exportAllTrajectories, type ExportedTrajectoryRecord } from './trajectoryStore';

/**
 * Named backup & export tuning constants.
 *
 * - `DEFAULT_BACKUP_KEEP = 7`: retains a full week of daily snapshots while
 *   bounding disk usage to ~7x the SQLite database size on workstations and
 *   Docker bind mounts (`~/.neuralbrain/data/backups`).
 * - `MAX_BACKUP_KEEP = 365`: hard upper bound for `BRAIN_BACKUP_KEEP` so an
 *   accidental huge env value cannot cause unbounded disk growth.
 * - `BACKUP_DISK_SAFETY_MULTIPLIER = 1.25` + `BACKUP_MIN_HEADROOM_BYTES = 1 MiB`:
 *   ensures enough free filesystem space for the `.tmp` copy plus SQLite
 *   overhead before starting `VACUUM INTO`.
 */
export const DEFAULT_BACKUP_KEEP = 7;
export const MAX_BACKUP_KEEP = 365;
export const BACKUP_DISK_SAFETY_MULTIPLIER = 1.25;
export const BACKUP_MIN_HEADROOM_BYTES = 1024 * 1024;
export const BACKUP_FILENAME_REGEX = /^brain-\d{8}-\d{6}(-\d+)?\.db$/;
const BACKUP_ORPHAN_TMP_REGEX = /^brain-\d{8}-\d{6}(-\d+)?\.db\.tmp(-wal|-shm)?$/;
export const EXPORT_SUMMARIES_PAGE_SIZE = 500;

export class BackupError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
    this.status = status;
  }
}

export function isBackupError(err: unknown): err is BackupError {
  return err instanceof BackupError;
}

export interface BackupMetadata {
  name: string;
  size_bytes: number;
  created_at: string;
  sha256?: string;
}

export interface BackupCreationResult extends BackupMetadata {
  sha256: string;
  pruned: string[];
  retention_keep: number;
}

export interface CreateBackupOptions {
  now?: Date;
  keep?: number;
  /** Injectable free-bytes probe for unit testing insufficient-disk-space paths. */
  getAvailableBytes?: (dir: string) => number | Promise<number>;
  /** Injectable test hook run inside the lock before VACUUM INTO (e.g., to simulate failure or delay). */
  beforeVacuum?: (tmpPath: string) => void | Promise<void>;
}

let backupInProgress = false;

export function isBackupInProgress(): boolean {
  return backupInProgress;
}

export function resolveBackupKeep(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 1) {
    return Math.min(Math.floor(override), MAX_BACKUP_KEEP);
  }
  const raw = process.env.BRAIN_BACKUP_KEEP?.trim();
  if (!raw) return DEFAULT_BACKUP_KEEP;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    logger.warn(
      { value: raw, fallback: DEFAULT_BACKUP_KEEP },
      'invalid BRAIN_BACKUP_KEEP; falling back to default'
    );
    return DEFAULT_BACKUP_KEEP;
  }
  return Math.min(parsed, MAX_BACKUP_KEEP);
}

/**
 * Derives `<dbDir>/backups` from the active `getDbPath()` so Docker's
 * `/app/data` bind mount and local `~/.neuralbrain/data` automatically store
 * backups alongside `brain.db`. Rejects `:memory:` with HTTP 400.
 */
export function resolveBackupsDir(): string {
  const dbPath = getDbPath();
  if (dbPath === ':memory:' || dbPath.startsWith('file::memory:')) {
    throw new BackupError(
      'MEMORY_DB_UNSUPPORTED',
      'Online backups are not supported for in-memory SQLite databases',
      400
    );
  }
  return path.join(path.dirname(path.resolve(dbPath)), 'backups');
}

export function validateBackupFilename(name: string): string {
  if (
    typeof name !== 'string' ||
    !BACKUP_FILENAME_REGEX.test(name) ||
    path.basename(name) !== name
  ) {
    throw new BackupError(
      'INVALID_BACKUP_NAME',
      `Invalid backup filename '${String(name)}'. Expected format: brain-YYYYMMDD-HHMMSS[-N].db`,
      400
    );
  }
  return name;
}

export function resolveBackupFilePath(name: string): {
  name: string;
  fullPath: string;
  stat: fs.Stats;
} {
  const validName = validateBackupFilename(name);
  const backupsDir = path.resolve(resolveBackupsDir());
  const fullPath = path.resolve(backupsDir, validName);

  if (!fullPath.startsWith(backupsDir + path.sep)) {
    throw new BackupError('INVALID_BACKUP_NAME', 'Backup path escapes backups directory', 400);
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(fullPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      throw new BackupError('NOT_FOUND', `Backup '${validName}' not found`, 404);
    }
    throw err;
  }

  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new BackupError('NOT_FOUND', `Backup '${validName}' not found`, 404);
  }

  return { name: validName, fullPath, stat };
}

function ensureBackupsDir(backupsDir: string): void {
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(backupsDir, 0o700);
  } catch {
    // Best-effort on filesystems without POSIX mode bits
  }
}

function formatCompactUtcParts(date: Date): { datePart: string; timePart: string; msPart: string } {
  const iso = toIsoTimestamp(date); // YYYY-MM-DDTHH:MM:SS.mmmZ
  const datePart = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timePart = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  const msPart = iso.slice(20, 23);
  return { datePart, timePart, msPart };
}

function allocateBackupFilename(backupsDir: string, now: Date): string {
  const { datePart, timePart, msPart } = formatCompactUtcParts(now);
  const basePrefix = `brain-${datePart}-${timePart}`;

  const isFree = (candidate: string): boolean => {
    const finalPath = path.join(backupsDir, candidate);
    const tmpPath = `${finalPath}.tmp`;
    return !fs.existsSync(finalPath) && !fs.existsSync(tmpPath);
  };

  const primary = `${basePrefix}.db`;
  if (isFree(primary)) return primary;

  const withMs = `${basePrefix}-${msPart}.db`;
  if (isFree(withMs)) return withMs;

  let counter = 1;
  while (counter < 10_000) {
    const candidate = `${basePrefix}-${counter}.db`;
    if (isFree(candidate)) return candidate;
    counter += 1;
  }

  throw new BackupError('BACKUP_FILENAME_EXHAUSTED', 'Unable to allocate unique backup filename', 500);
}

export function computeDatabaseFootprintBytes(dbPath: string): number {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      const st = fs.statSync(`${dbPath}${suffix}`);
      if (st.isFile()) total += st.size;
    } catch {
      // Companion file may not exist
    }
  }
  return total;
}

export function computeRequiredBackupBytes(sourceBytes: number): number {
  return Math.ceil(sourceBytes * BACKUP_DISK_SAFETY_MULTIPLIER) + BACKUP_MIN_HEADROOM_BYTES;
}

export function formatCompactUtcStamp(date: Date, withMs = false): string {
  const { datePart, timePart, msPart } = formatCompactUtcParts(date);
  return withMs ? `${datePart}-${timePart}-${msPart}` : `${datePart}-${timePart}`;
}

export function getAvailableDiskBytesSync(dir: string): number | null {
  if (typeof fs.statfsSync !== 'function') return null;
  try {
    const stats = fs.statfsSync(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

async function getAvailableDiskBytesAsync(dir: string): Promise<number | null> {
  if (typeof fs.promises?.statfs !== 'function') {
    return getAvailableDiskBytesSync(dir);
  }
  try {
    const stats = await fs.promises.statfs(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

function assertSufficientDiskSpace(availableBytes: number | null, requiredBytes: number, dir: string): void {
  if (availableBytes === null || !Number.isFinite(availableBytes)) return;
  if (availableBytes < requiredBytes) {
    throw new BackupError(
      'INSUFFICIENT_DISK_SPACE',
      `Insufficient disk space in '${dir}': need at least ${requiredBytes} bytes, only ${availableBytes} bytes available`,
      507
    );
  }
}

/**
 * Verifies a SQLite file using a read-only connection and `PRAGMA integrity_check`.
 * Throws `BackupError('BACKUP_INTEGRITY_FAILED', ..., 500)` if any check row is not `'ok'`.
 */
export function verifySqliteIntegrityReadOnly(filePath: string): void {
  const checkDb = openDatabase(filePath, { readOnly: true });
  try {
    const rows = checkDb.prepare('PRAGMA integrity_check').all() as Array<{
      integrity_check?: string;
    }>;
    if (
      rows.length === 0 ||
      !rows.every((row) => String(row.integrity_check ?? '').toLowerCase() === 'ok')
    ) {
      const detail = rows.map((r) => String(r.integrity_check ?? '')).join('; ');
      throw new BackupError(
        'BACKUP_INTEGRITY_FAILED',
        `Backup integrity_check failed: ${detail || 'empty result'}`,
        500
      );
    }
  } catch (err) {
    if (isBackupError(err)) throw err;
    throw new BackupError(
      'BACKUP_INTEGRITY_FAILED',
      `Backup integrity_check failed: ${err instanceof Error ? err.message : String(err)}`,
      500
    );
  } finally {
    try {
      checkDb.close();
    } catch {
      // ignore close errors
    }
  }
}

function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function cleanupTempArtifacts(tmpPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.rmSync(`${tmpPath}${suffix}`, { force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

/**
 * Removes orphan `brain-*.db.tmp*` artifacts left behind by an unclean crash
 * (e.g. SIGKILL mid-`VACUUM INTO`). Must only be called while `backupInProgress`
 * is held so no active backup temp file can ever be touched.
 */
function sweepOrphanBackupTemps(backupsDir: string): void {
  if (!fs.existsSync(backupsDir)) return;
  let entries: string[];
  try {
    entries = fs.readdirSync(backupsDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!BACKUP_ORPHAN_TMP_REGEX.test(name)) continue;
    const fullPath = path.join(backupsDir, name);
    try {
      const st = fs.lstatSync(fullPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        fs.unlinkSync(fullPath);
      }
    } catch {
      // ignore races or permission errors on orphan cleanup
    }
  }
}

function listBackupEntriesInternal(backupsDir: string): Array<{
  name: string;
  size_bytes: number;
  mtimeMs: number;
  created_at: string;
}> {
  if (!fs.existsSync(backupsDir)) return [];
  const entries = fs.readdirSync(backupsDir);
  const items: Array<{ name: string; size_bytes: number; mtimeMs: number; created_at: string }> = [];

  for (const name of entries) {
    if (!BACKUP_FILENAME_REGEX.test(name)) continue;
    const fullPath = path.join(backupsDir, name);
    try {
      const st = fs.lstatSync(fullPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      items.push({
        name,
        size_bytes: st.size,
        mtimeMs: st.mtimeMs,
        created_at: toIsoTimestamp(st.mtime),
      });
    } catch {
      // skip files that vanished between readdir and lstat
    }
  }

  items.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name.localeCompare(a.name);
  });

  return items;
}

export function listBackups(): BackupMetadata[] {
  const backupsDir = resolveBackupsDir();
  return listBackupEntriesInternal(backupsDir).map(({ name, size_bytes, created_at }) => ({
    name,
    size_bytes,
    created_at,
  }));
}

function pruneOldBackups(backupsDir: string, keep: number, protectedName?: string): string[] {
  const entries = listBackupEntriesInternal(backupsDir);
  if (entries.length <= keep) return [];

  // Never prune the snapshot that was just created, even if clock step-back or a
  // hand-copied file has a newer mtime.
  const ordered = protectedName
    ? [
        ...entries.filter((e) => e.name === protectedName),
        ...entries.filter((e) => e.name !== protectedName),
      ]
    : entries;

  const toDelete = ordered.slice(keep);
  const pruned: string[] = [];
  for (const item of toDelete) {
    try {
      fs.unlinkSync(path.join(backupsDir, item.name));
      pruned.push(item.name);
    } catch (err) {
      logger.warn(
        { file: item.name, error: err instanceof Error ? err.message : String(err) },
        'failed to prune old backup file'
      );
    }
  }
  return pruned;
}

function executeVacuumIntoAndFinalize(
  backupsDir: string,
  filename: string,
  keep: number
): BackupCreationResult {
  const db = getDb();
  const finalPath = path.resolve(backupsDir, filename);
  const tmpPath = path.resolve(backupsDir, `${filename}.tmp`);

  try {
    // Escape single quotes in the server-controlled path (`'` -> `''`) because
    // SQLite's `VACUUM INTO` statement does not accept bound parameters.
    //
    // Rule 3 note: `db.exec('VACUUM INTO ...')` runs synchronously on the
    // single writer connection (`node:sqlite`), applying brief WAL backpressure
    // rather than rejecting writes or opening a second writer connection.
    const escapedTmp = tmpPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedTmp}'`);

    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Best-effort on filesystems without POSIX mode bits
    }

    verifySqliteIntegrityReadOnly(tmpPath);

    fs.renameSync(tmpPath, finalPath);
    try {
      fs.chmodSync(finalPath, 0o600);
    } catch {
      // Best-effort on filesystems without POSIX mode bits
    }

    const stat = fs.statSync(finalPath);
    const sha256 = computeFileSha256(finalPath);
    const pruned = pruneOldBackups(backupsDir, keep, filename);

    return {
      name: filename,
      size_bytes: stat.size,
      created_at: toIsoTimestamp(stat.mtime),
      sha256,
      pruned,
      retention_keep: keep,
    };
  } catch (err) {
    cleanupTempArtifacts(tmpPath);
    throw err;
  }
}

/**
 * Synchronous online SQLite backup helper (ideal for `withIsolatedDb()` tests).
 * Shares the `backupInProgress` concurrency guard with `createOnlineBackup()`.
 */
export function createBackupSnapshot(options?: CreateBackupOptions): BackupCreationResult {
  if (backupInProgress) {
    throw new BackupError('BACKUP_IN_PROGRESS', 'A backup is already in progress', 409);
  }

  backupInProgress = true;
  try {
    const dbPath = path.resolve(getDbPath());
    const backupsDir = resolveBackupsDir();
    ensureBackupsDir(backupsDir);
    sweepOrphanBackupTemps(backupsDir);

    const requiredBytes = computeRequiredBackupBytes(computeDatabaseFootprintBytes(dbPath));
    const availableBytes = options?.getAvailableBytes
      ? (options.getAvailableBytes(backupsDir) as number)
      : getAvailableDiskBytesSync(backupsDir);
    assertSufficientDiskSpace(availableBytes, requiredBytes, backupsDir);

    const filename = allocateBackupFilename(backupsDir, options?.now ?? new Date());
    const tmpPath = path.resolve(backupsDir, `${filename}.tmp`);
    if (options?.beforeVacuum) {
      const hookResult = options.beforeVacuum(tmpPath);
      if (hookResult && typeof (hookResult as Promise<void>).then === 'function') {
        throw new Error('createBackupSnapshot does not accept an async beforeVacuum hook');
      }
    }

    const keep = resolveBackupKeep(options?.keep);
    return executeVacuumIntoAndFinalize(backupsDir, filename, keep);
  } finally {
    backupInProgress = false;
  }
}

/**
 * Asynchronous online SQLite backup entry point used by `POST /maintenance/backup`.
 * Acquires the concurrency lock before awaiting the filesystem disk-space check
 * so concurrent requests deterministically receive `409 Conflict`.
 */
export async function createOnlineBackup(options?: CreateBackupOptions): Promise<BackupCreationResult> {
  if (backupInProgress) {
    throw new BackupError('BACKUP_IN_PROGRESS', 'A backup is already in progress', 409);
  }

  backupInProgress = true;
  try {
    const dbPath = path.resolve(getDbPath());
    const backupsDir = resolveBackupsDir();
    ensureBackupsDir(backupsDir);
    sweepOrphanBackupTemps(backupsDir);

    const requiredBytes = computeRequiredBackupBytes(computeDatabaseFootprintBytes(dbPath));
    const availableBytes = options?.getAvailableBytes
      ? await options.getAvailableBytes(backupsDir)
      : await getAvailableDiskBytesAsync(backupsDir);
    assertSufficientDiskSpace(availableBytes, requiredBytes, backupsDir);

    const filename = allocateBackupFilename(backupsDir, options?.now ?? new Date());
    const tmpPath = path.resolve(backupsDir, `${filename}.tmp`);
    if (options?.beforeVacuum) {
      await options.beforeVacuum(tmpPath);
    }

    const keep = resolveBackupKeep(options?.keep);
    return executeVacuumIntoAndFinalize(backupsDir, filename, keep);
  } finally {
    backupInProgress = false;
  }
}

// ---------------------------------------------------------------------------
// Complete Paged Read-Only Export (JSON & Markdown)
// ---------------------------------------------------------------------------

export interface ExportedSummaryClaim {
  id: string;
  summary_id: string;
  text: string;
  ordinal: number;
}

export interface ExportedSummarySource {
  summary_id: string;
  claim_id: string | null;
  record_id: string;
  record_type: string;
}

export interface ExportedSummaryRecord {
  id: string;
  scope: string;
  project_id: string | null;
  user_id: string | null;
  agent_id: string | null;
  kind: string;
  window_from: number | null;
  window_to: number | null;
  outcome: string | null;
  producer_tier: string;
  producer_model: string | null;
  prompt_version: string;
  verified: number;
  version: number;
  supersedes: string | null;
  is_latest: number;
  sources_expired: number;
  created_at: number;
  claims: ExportedSummaryClaim[];
  sources: ExportedSummarySource[];
}

export interface ExportedNoteConcept {
  note_id: string;
  concept: string;
}

export interface ExportedNoteFile {
  note_id: string;
  file_path: string;
}

export interface ExportOptions {
  project?: string;
  includeAncestors?: boolean;
  includeSuperseded?: boolean;
  pageSize?: number;
}

export interface ReadOnlyExportPayload {
  format: 'neuralbrain-export-v1';
  exported_at: string;
  version: string;
  filters: {
    project: string | null;
    include_ancestors: boolean;
    include_superseded: boolean;
    scope_mode: 'project_filtered' | 'all_scopes';
  };
  counts: {
    notes: number;
    note_concepts: number;
    note_files: number;
    actions: number;
    entities: number;
    entity_edges: number;
    sessions: number;
    trajectories: number;
    summaries: number;
    failure_patterns: number;
  };
  notes: NoteWithRelations[];
  note_concepts: ExportedNoteConcept[];
  note_files: ExportedNoteFile[];
  actions: ActionRecord[];
  entities: EntityRecord[];
  entity_edges: EntityEdgeRecord[];
  sessions: SessionRecord[];
  trajectories: ExportedTrajectoryRecord[];
  summaries: ExportedSummaryRecord[];
  failure_patterns: FailurePattern[];
}

const SUMMARY_EXPORT_COLUMNS =
  'id, scope, project_id, user_id, agent_id, kind, window_from, window_to, outcome, producer_tier, producer_model, prompt_version, verified, version, supersedes, is_latest, sources_expired, created_at';

/**
 * Cursor-paged read-only export of verified/derived summaries with claims and
 * source citations attached. Explicitly omits the `embedding` BLOB column.
 */
export function exportAllSummaries(options?: {
  projectId?: string;
  includeAncestors?: boolean;
  includeChildren?: boolean;
  includeGlobal?: boolean;
  onlyLatest?: boolean;
  pageSize?: number;
}): ExportedSummaryRecord[] {
  const db = getDb();
  const pageSize = clampLimit(options?.pageSize, EXPORT_SUMMARIES_PAGE_SIZE, 2000);
  const onlyLatest = options?.onlyLatest ?? true;

  const baseConditions: string[] = [];
  const baseParams: unknown[] = [];

  if (onlyLatest) {
    baseConditions.push('is_latest = 1');
  }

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

  const results: ExportedSummaryRecord[] = [];
  let lastRowId = 0;

  while (true) {
    const conditions = [...baseConditions, 'rowid > ?'];
    const params = [...baseParams, lastRowId, pageSize];
    const rows = db
      .prepare(
        `
        SELECT rowid AS _export_rowid, ${SUMMARY_EXPORT_COLUMNS}
        FROM summaries
        WHERE ${conditions.join(' AND ')}
        ORDER BY rowid ASC
        LIMIT ?
        `
      )
      .all(...params) as Array<Omit<ExportedSummaryRecord, 'claims' | 'sources'> & { _export_rowid: number }>;

    if (rows.length === 0) break;
    lastRowId = Number(rows[rows.length - 1]._export_rowid);

    const summaryIds = rows.map((r) => r.id);
    const placeholders = summaryIds.map(() => '?').join(',');

    const claims = db
      .prepare(
        `SELECT id, summary_id, text, ordinal FROM summary_claims WHERE summary_id IN (${placeholders}) ORDER BY ordinal ASC`
      )
      .all(...summaryIds) as ExportedSummaryClaim[];
    const sources = db
      .prepare(
        `SELECT summary_id, claim_id, record_id, record_type FROM summary_sources WHERE summary_id IN (${placeholders})`
      )
      .all(...summaryIds) as ExportedSummarySource[];

    const claimsBySummary = new Map<string, ExportedSummaryClaim[]>();
    for (const c of claims) {
      const list = claimsBySummary.get(c.summary_id) ?? [];
      list.push(c);
      claimsBySummary.set(c.summary_id, list);
    }

    const sourcesBySummary = new Map<string, ExportedSummarySource[]>();
    for (const s of sources) {
      const list = sourcesBySummary.get(s.summary_id) ?? [];
      list.push(s);
      sourcesBySummary.set(s.summary_id, list);
    }

    for (const row of rows) {
      const { _export_rowid: _ignored, ...record } = row;
      results.push({
        ...record,
        claims: claimsBySummary.get(record.id) ?? [],
        sources: sourcesBySummary.get(record.id) ?? [],
      });
    }

    if (rows.length < pageSize) break;
  }

  return results;
}

/**
 * Builds a complete, paged, read-only export payload strictly excluding
 * `api_keys` and all `embedding` BLOB columns.
 *
 * Scope semantics:
 * - When `project` is supplied: explicitly forces `includeGlobal: false`,
 *   `includeChildren: false`, `includeAncestors: options.includeAncestors ?? false`,
 *   and `onlyLatest: !(options.includeSuperseded ?? false)`. Excludes `global`,
 *   `unknown`, child subprojects, and siblings.
 * - When `project` is omitted: exports all scopes (`project`, `global`, `unknown`)
 *   while still honoring `onlyLatest: !(options.includeSuperseded ?? false)`.
 */
export function buildReadOnlyExport(options?: ExportOptions): ReadOnlyExportPayload {
  let normalizedProject: string | undefined;
  if (typeof options?.project === 'string' && options.project.trim() !== '') {
    const norm = normalizeProjectId(options.project);
    if (!norm.ok) {
      const err = new Error(norm.error);
      (err as any).code = 'SCHEMA_INVALID';
      throw err;
    }
    normalizedProject = norm.projectId;
  }

  const includeAncestors = options?.includeAncestors === true;
  const includeSuperseded = options?.includeSuperseded === true;
  const onlyLatest = !includeSuperseded;
  const pageSize = options?.pageSize;

  const scopeArgs = normalizedProject
    ? {
        projectId: normalizedProject,
        includeAncestors,
        includeChildren: false,
        includeGlobal: false,
        pageSize,
      }
    : { pageSize };

  const notes = exportAllNotes({ ...scopeArgs, onlyLatest });
  const noteConcepts: ExportedNoteConcept[] = [];
  const noteFiles: ExportedNoteFile[] = [];
  for (const note of notes) {
    for (const concept of note.concepts) {
      noteConcepts.push({ note_id: note.id, concept });
    }
    for (const filePath of note.files) {
      noteFiles.push({ note_id: note.id, file_path: filePath });
    }
  }

  const actions = exportAllActions(scopeArgs);
  const entities = exportAllEntities(scopeArgs);
  const exportedEntityIds = new Set(entities.map((e) => e.id));
  const entityEdges = exportAllEntityEdges(exportedEntityIds, { pageSize });
  const sessions = exportAllSessions(scopeArgs);
  const trajectories = exportAllTrajectories(scopeArgs);
  const summaries = exportAllSummaries({ ...scopeArgs, onlyLatest });
  const failurePatterns = exportAllFailurePatterns(scopeArgs);

  return {
    format: 'neuralbrain-export-v1',
    exported_at: toIsoTimestamp(new Date()),
    version: getAppVersion(),
    filters: {
      project: normalizedProject ?? null,
      include_ancestors: includeAncestors,
      include_superseded: includeSuperseded,
      scope_mode: normalizedProject ? 'project_filtered' : 'all_scopes',
    },
    counts: {
      notes: notes.length,
      note_concepts: noteConcepts.length,
      note_files: noteFiles.length,
      actions: actions.length,
      entities: entities.length,
      entity_edges: entityEdges.length,
      sessions: sessions.length,
      trajectories: trajectories.length,
      summaries: summaries.length,
      failure_patterns: failurePatterns.length,
    },
    notes,
    note_concepts: noteConcepts,
    note_files: noteFiles,
    actions,
    entities,
    entity_edges: entityEdges,
    sessions,
    trajectories,
    summaries,
    failure_patterns: failurePatterns,
  };
}

function escapeMdInline(text: string | null | undefined): string {
  if (!text) return '';
  return String(text).replace(/\r?\n/g, ' ').trim();
}

export function formatExportMarkdown(payload: ReadOnlyExportPayload): string {
  const lines: string[] = [];
  const scopeLabel = payload.filters.project ? `Project \`${payload.filters.project}\`` : 'All Scopes';

  lines.push(`# Neuralbrain Export (${scopeLabel})`);
  lines.push('');
  lines.push(`- **Exported at**: ${payload.exported_at}`);
  lines.push(`- **Version**: ${payload.version}`);
  lines.push(`- **Scope mode**: ${payload.filters.scope_mode}`);
  if (payload.filters.project) {
    lines.push(`- **Project**: \`${payload.filters.project}\``);
    lines.push(`- **Include ancestors**: ${payload.filters.include_ancestors}`);
  }
  lines.push(`- **Include superseded**: ${payload.filters.include_superseded}`);
  lines.push(
    `- **Counts**: ${payload.counts.notes} notes, ${payload.counts.actions} actions, ${payload.counts.entities} entities, ${payload.counts.entity_edges} entity edges, ${payload.counts.sessions} sessions, ${payload.counts.trajectories} trajectories, ${payload.counts.summaries} summaries, ${payload.counts.failure_patterns} failure patterns`
  );
  lines.push('');

  lines.push(`## Notes (${payload.notes.length})`);
  lines.push('');
  if (payload.notes.length === 0) {
    lines.push('_None._');
    lines.push('');
  } else {
    for (const note of payload.notes) {
      const scopeTag = note.project_id ? `${note.scope}:${note.project_id}` : note.scope;
      const latestTag = note.is_latest === 1 ? 'latest' : 'superseded';
      lines.push(`### [${note.type}] ${escapeMdInline(note.title)}`);
      lines.push('');
      lines.push(
        `- **ID**: \`${note.id}\` | **Scope**: \`${scopeTag}\` | **Version**: v${note.version} (${latestTag}) | **Updated**: ${toIsoTimestamp(note.updated_at)}`
      );
      if (note.concepts.length > 0) {
        lines.push(`- **Concepts**: ${note.concepts.map((c) => `\`${c}\``).join(', ')}`);
      }
      if (note.files.length > 0) {
        lines.push(`- **Files**: ${note.files.map((f) => `\`${f}\``).join(', ')}`);
      }
      if (note.valid_from || note.valid_until || note.event_at) {
        const temporal: string[] = [];
        if (note.event_at) temporal.push(`event_at=${note.event_at}`);
        if (note.valid_from) temporal.push(`valid_from=${note.valid_from}`);
        if (note.valid_until) temporal.push(`valid_until=${note.valid_until}`);
        lines.push(`- **Temporal**: ${temporal.join(', ')}`);
      }
      lines.push('');
      lines.push(note.content);
      lines.push('');
    }
  }

  lines.push(`## Actions (${payload.actions.length})`);
  lines.push('');
  if (payload.actions.length === 0) {
    lines.push('_None._');
    lines.push('');
  } else {
    for (const action of payload.actions) {
      const scopeTag = action.project_id ? `${action.scope}:${action.project_id}` : action.scope;
      const dueStr = action.due_at ? ` | due ${action.due_at}` : '';
      lines.push(
        `- **[${action.status} / ${action.priority}]** ${escapeMdInline(action.title)} (\`${action.id}\`, \`${scopeTag}\`${dueStr})`
      );
      if (action.description) {
        lines.push(`  - ${escapeMdInline(action.description)}`);
      }
    }
    lines.push('');
  }

  lines.push(`## Entities (${payload.entities.length})`);
  lines.push('');
  if (payload.entities.length === 0) {
    lines.push('_None._');
    lines.push('');
  } else {
    for (const entity of payload.entities) {
      const scopeTag = entity.project_id ? `${entity.scope}:${entity.project_id}` : entity.scope;
      const desc = entity.description ? ` — ${escapeMdInline(entity.description)}` : '';
      lines.push(
        `- **[${entity.entity_type}] ${escapeMdInline(entity.name)}** (\`${entity.id}\`, \`${scopeTag}\`)${desc}`
      );
    }
    lines.push('');
  }

  lines.push(`## Entity Edges (${payload.entity_edges.length})`);
  lines.push('');
  if (payload.entity_edges.length === 0) {
    lines.push('_None._');
    lines.push('');
  } else {
    for (const edge of payload.entity_edges) {
      lines.push(`- \`${edge.source_id}\` — *${edge.relation}* → \`${edge.target_id}\``);
    }
    lines.push('');
  }

  lines.push(`## Sessions (${payload.sessions.length})`);
  lines.push('');
  if (payload.sessions.length === 0) {
    lines.push('_None._');
    lines.push('');
  } else {
    for (const session of payload.sessions) {
      const scopeTag = session.project_id ? `${session.scope}:${session.project_id}` : session.scope;
      const summaryText = session.summary ? ` — ${escapeMdInline(session.summary)}` : '';
      lines.push(
        `- \`${session.id}\` [${session.status}] (\`${scopeTag}\`, started ${session.started_at})${summaryText}`
      );
    }
    lines.push('');
  }

  lines.push(`## Summaries (${payload.summaries.length})`);
  lines.push('');
  if (payload.summaries.length === 0) {
    lines.push('_None._');
    lines.push('');
  } else {
    for (const summary of payload.summaries) {
      const scopeTag = summary.project_id ? `${summary.scope}:${summary.project_id}` : summary.scope;
      lines.push(
        `### \`${summary.id}\` (${summary.kind}, outcome=${summary.outcome ?? 'unknown'}, \`${scopeTag}\`, v${summary.version})`
      );
      for (const claim of summary.claims) {
        lines.push(`- ${escapeMdInline(claim.text)}`);
      }
      lines.push('');
    }
  }

  lines.push(`## Trajectories (${payload.trajectories.length})`);
  lines.push('');
  if (payload.trajectories.length === 0) {
    lines.push('_None._');
    lines.push('');
  } else {
    for (const traj of payload.trajectories) {
      const scopeTag = traj.project_id ? `${traj.scope}:${traj.project_id}` : traj.scope;
      const outcome = traj.success === 1 ? 'success' : traj.success === 0 ? 'failure' : 'unknown';
      lines.push(
        `- \`${traj.id}\` [${outcome}] (${traj.task_type ?? 'general'}, \`${scopeTag}\`): ${escapeMdInline(traj.description)}`
      );
    }
    lines.push('');
  }

  lines.push(`## Failure Patterns (${payload.failure_patterns.length})`);
  lines.push('');
  if (payload.failure_patterns.length === 0) {
    lines.push('_None._');
    lines.push('');
  } else {
    for (const fp of payload.failure_patterns) {
      const scopeTag = fp.project_id ? `${fp.scope}:${fp.project_id}` : fp.scope;
      lines.push(
        `- **[${fp.task_type}]** (count=${fp.count}, \`${scopeTag}\`): ${escapeMdInline(fp.error_text)}`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}
