#!/usr/bin/env node
/**
 * Offline SQLite restore CLI (`neuralbrain restore <backup-path>`).
 *
 * Strictly complies with Rule 2 ("One Process, One Connection"):
 * - Never opens the live `brain.db` file.
 * - Verifies the Brain service is stopped across BOTH host PID/health AND
 *   Docker Compose container state (`docker` / `qdrant-docker` modes).
 * - Opens `<backup-path>` read-only to verify `PRAGMA integrity_check` and
 *   inspect `store_meta.schema_version`.
 * - Moves `brain.db`, `brain.db-wal`, and `brain.db-shm` (whichever exist)
 *   together under a timestamped `brain.db.pre-restore-<ts>` suffix so
 *   un-checkpointed WAL transactions are preserved and repeat restores never
 *   clobber an earlier safety net.
 * - Copies the backup to a temp file in the target directory, re-verifies
 *   integrity, and atomically `rename()`s it into place.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  checkHealth,
  COMPOSE_PROJECT_NAME,
  type ConfiguredMode,
  getPidFilePath,
  isHttpsEnabled,
  isPidAlive,
  modeUsesCompose,
  readRuntimeMode,
} from '../cli';
import { getBrainEnvPath, getDefaultDbPath, loadBrainEnv } from '../lib/brainHome';
import { toIsoTimestamp } from '../lib/recurrence';
import { openDatabase } from '../lib/sqlite';
import { CURRENT_SCHEMA_VERSION } from '../learning/storeMeta';
import {
  computeRequiredBackupBytes,
  verifySqliteIntegrityReadOnly,
} from '../memory/backupStore';

export class RestoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RestoreError';
    this.code = code;
  }
}

export interface RestoreOptions {
  backupPath: string;
  targetDbPath?: string;
  homeDir?: string;
  pidFilePath?: string;
  port?: number;
  useHttps?: boolean;
  mode?: ConfiguredMode | null;
  now?: Date;
  quiet?: boolean;
  /** Injectable test overrides for runtime/filesystem checks. */
  isPidAliveFn?: (pid: number) => boolean;
  checkHealthFn?: (port: number, useHttps: boolean) => Promise<{ ok: boolean; status: number } | null>;
  checkDockerComposeRunningFn?: (mode: ConfiguredMode) => string[];
  getAvailableBytesFn?: (dir: string) => number | null;
}

export interface RestoreResult {
  backupPath: string;
  targetDbPath: string;
  preRestoreBasePath: string | null;
  preservedFiles: string[];
  backupSchemaVersion: number | null;
  warnings: string[];
  nextSteps: string[];
}

export interface ParsedRestoreArgs {
  backupPath?: string;
  targetDbPath?: string;
  help: boolean;
}

export function parseRestoreArgs(argv: string[]): ParsedRestoreArgs {
  const result: ParsedRestoreArgs = { help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      result.help = true;
    } else if (arg === '--target' && i + 1 < argv.length) {
      result.targetDbPath = argv[++i];
    } else if (arg.startsWith('--target=')) {
      result.targetDbPath = arg.slice('--target='.length);
    } else if (!arg.startsWith('-') && !result.backupPath) {
      result.backupPath = arg;
    } else {
      throw new RestoreError('INVALID_ARGS', `Unknown argument '${arg}'`);
    }
  }
  return result;
}

export function resolveRestoreTargetDbPath(options?: {
  targetDbPath?: string;
  homeDir?: string;
}): string {
  const explicit = options?.targetDbPath?.trim();
  const dbUrl = process.env.DATABASE_URL?.trim();
  const dataDir = process.env.BRAIN_DATA_DIR?.trim();

  let rawTarget: string;
  if (explicit) {
    rawTarget = explicit;
  } else if (dbUrl) {
    rawTarget = dbUrl;
  } else if (dataDir) {
    rawTarget = path.join(path.resolve(dataDir), 'brain.db');
  } else {
    rawTarget = getDefaultDbPath(options?.homeDir);
  }

  if (rawTarget === ':memory:' || rawTarget.startsWith('file::memory:')) {
    throw new RestoreError(
      'INVALID_TARGET',
      'Cannot restore into an in-memory SQLite database (:memory:)'
    );
  }

  return path.resolve(rawTarget);
}

function getPackageRoot(): string {
  return path.resolve(__dirname, '..', '..');
}

function defaultCheckDockerComposeRunning(mode: ConfiguredMode, homeDir?: string): string[] {
  const packageRoot = getPackageRoot();
  const composeFile = path.join(packageRoot, 'docker-compose.yml');
  const envPath = getBrainEnvPath(homeDir);

  if (fs.existsSync(composeFile) && fs.existsSync(envPath)) {
    const extraFiles =
      mode === 'qdrant-docker'
        ? [path.join(packageRoot, 'docker-compose.qdrant-port.yml')]
        : [];
    const fileFlags = [composeFile, ...extraFiles].flatMap((f) => ['-f', f]);
    const res = spawnSync(
      'docker',
      [
        'compose',
        '-p',
        COMPOSE_PROJECT_NAME,
        ...fileFlags,
        '--env-file',
        envPath,
        'ps',
        '--status',
        'running',
        '--services',
      ],
      {
        cwd: packageRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HOME: os.homedir() },
      }
    );

    if (res.status === 0) {
      return (res.stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }

    if (mode === 'docker') {
      const detail = (res.stderr || res.error?.message || `exit ${res.status}`).trim();
      throw new RestoreError(
        'DOCKER_CHECK_FAILED',
        `Unable to verify Docker Compose container state in 'docker' mode (${detail}). Stop containers and verify Docker is reachable before restoring.`
      );
    }
  }

  // Fallback check by compose project label when .env is absent
  const psRes = spawnSync(
    'docker',
    [
      'ps',
      '--filter',
      `label=com.docker.compose.project=${COMPOSE_PROJECT_NAME}`,
      '--filter',
      'status=running',
      '--format',
      '{{.Names}}',
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  if (psRes.status === 0) {
    return (psRes.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  if (mode === 'docker') {
    const detail = (psRes.stderr || psRes.error?.message || `exit ${psRes.status}`).trim();
    throw new RestoreError(
      'DOCKER_CHECK_FAILED',
      `Unable to verify Docker container state in 'docker' mode (${detail}).`
    );
  }

  return [];
}

async function assertServiceStopped(options: RestoreOptions): Promise<void> {
  const pidFile = options.pidFilePath ?? getPidFilePath(options.homeDir);
  const pidAlive = options.isPidAliveFn ?? isPidAlive;

  // 1. Check host daemon PID file
  if (fs.existsSync(pidFile)) {
    const rawPid = fs.readFileSync(pidFile, 'utf8').trim();
    const pid = Number.parseInt(rawPid, 10);
    if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) {
      throw new RestoreError(
        'SERVICE_RUNNING',
        `Refusing to restore: host Brain daemon is still running (pid ${pid}). Run 'neuralbrain stop' first.`
      );
    }
  }

  // 2. Check HTTP/HTTPS /health endpoint on configured port
  const port = options.port ?? Number.parseInt(process.env.PORT || '3737', 10);
  const useHttps = options.useHttps ?? isHttpsEnabled();
  const healthFn = options.checkHealthFn ?? checkHealth;
  const health = await healthFn(port, useHttps);
  if (health !== null) {
    throw new RestoreError(
      'SERVICE_RUNNING',
      `Refusing to restore: Brain service is still answering /health on port ${port} (HTTP ${health.status}). Run 'neuralbrain stop' first.`
    );
  }

  // 3. Check Docker Compose container state in docker / qdrant-docker modes
  const mode = options.mode !== undefined ? options.mode : readRuntimeMode(options.homeDir);
  if (modeUsesCompose(mode) && mode) {
    const checkDocker =
      options.checkDockerComposeRunningFn ??
      ((m: ConfiguredMode) => defaultCheckDockerComposeRunning(m, options.homeDir));
    const runningServices = checkDocker(mode);
    if (runningServices.length > 0) {
      throw new RestoreError(
        'SERVICE_RUNNING',
        `Refusing to restore: Docker Compose service(s) still running (${runningServices.join(', ')}). Run 'neuralbrain stop' first.`
      );
    }
  }
}

function inspectBackupSchemaVersionReadOnly(backupPath: string): number | null {
  const db = openDatabase(backupPath, { readOnly: true });
  try {
    const row = db
      .prepare('SELECT schema_version FROM store_meta WHERE id = 1')
      .get() as { schema_version?: number } | undefined;
    if (row && typeof row.schema_version === 'number' && Number.isFinite(row.schema_version)) {
      return row.schema_version;
    }
    return null;
  } catch {
    // Backup may predate store_meta or omit it; integrity_check already passed
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
}

function getAvailableDiskBytesSync(dir: string): number | null {
  if (typeof fs.statfsSync !== 'function') return null;
  try {
    const stats = fs.statfsSync(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

function formatCompactUtcStamp(now: Date): string {
  const iso = toIsoTimestamp(now); // YYYY-MM-DDTHH:MM:SS.mmmZ
  const datePart = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timePart = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  const msPart = iso.slice(20, 23);
  return `${datePart}-${timePart}-${msPart}`;
}

function allocatePreRestoreBase(targetDbPath: string, now: Date): string {
  const stamp = formatCompactUtcStamp(now);
  const basePrefix = `${targetDbPath}.pre-restore-${stamp}`;

  const isFree = (candidateBase: string): boolean =>
    !fs.existsSync(candidateBase) &&
    !fs.existsSync(`${candidateBase}-wal`) &&
    !fs.existsSync(`${candidateBase}-shm`);

  if (isFree(basePrefix)) return basePrefix;

  let counter = 1;
  while (counter < 10_000) {
    const candidate = `${basePrefix}-${counter}`;
    if (isFree(candidate)) return candidate;
    counter += 1;
  }

  throw new RestoreError(
    'PRE_RESTORE_COLLISION',
    'Unable to allocate unique .pre-restore-* safety backup path'
  );
}

function allocateRestoreTempPath(targetDbPath: string, now: Date): string {
  const stamp = formatCompactUtcStamp(now);
  let counter = 0;
  while (counter < 10_000) {
    const suffix = counter === 0 ? '' : `-${counter}`;
    const candidate = `${targetDbPath}.restore-${stamp}${suffix}.tmp`;
    if (!fs.existsSync(candidate)) return candidate;
    counter += 1;
  }
  throw new RestoreError('TEMP_PATH_COLLISION', 'Unable to allocate temp restore file path');
}

export async function restoreDatabase(options: RestoreOptions): Promise<RestoreResult> {
  if (!options.backupPath || typeof options.backupPath !== 'string' || !options.backupPath.trim()) {
    throw new RestoreError('INVALID_ARGS', 'Backup path is required');
  }

  const backupPath = path.resolve(options.backupPath.trim());
  const targetDbPath = resolveRestoreTargetDbPath({
    targetDbPath: options.targetDbPath,
    homeDir: options.homeDir,
  });

  const isSameCanonicalFile = (a: string, b: string): boolean => {
    if (a === b) return true;
    try {
      return fs.realpathSync(a) === fs.realpathSync(b);
    } catch {
      return false;
    }
  };

  if (isSameCanonicalFile(backupPath, targetDbPath)) {
    throw new RestoreError(
      'INVALID_BACKUP',
      'Backup path cannot be the same file as the target brain.db'
    );
  }

  // 1. Refuse if the Brain service is still running (host PID/health + Docker Compose)
  await assertServiceStopped(options);

  // 2. Verify backup exists and is a regular file
  let backupStat: fs.Stats;
  try {
    backupStat = fs.statSync(backupPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      throw new RestoreError('BACKUP_NOT_FOUND', `Backup file not found: ${backupPath}`);
    }
    throw err;
  }
  if (!backupStat.isFile()) {
    throw new RestoreError('INVALID_BACKUP', `Backup path is not a regular file: ${backupPath}`);
  }

  // 3. Verify backup integrity via read-only connection & inspect schema_version
  try {
    verifySqliteIntegrityReadOnly(backupPath);
  } catch (err) {
    throw new RestoreError(
      'CORRUPT_BACKUP',
      `Backup failed PRAGMA integrity_check: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const warnings: string[] = [];
  const backupSchemaVersion = inspectBackupSchemaVersionReadOnly(backupPath);
  if (backupSchemaVersion !== null && backupSchemaVersion > CURRENT_SCHEMA_VERSION) {
    warnings.push(
      `Warning: Backup schema_version (${backupSchemaVersion}) is newer than this Neuralbrain binary supports (${CURRENT_SCHEMA_VERSION}). Upgrade Neuralbrain before starting the service.`
    );
  }

  // 4. Ensure target directory exists and check available disk space
  const targetDir = path.dirname(targetDbPath);
  fs.mkdirSync(targetDir, { recursive: true });

  const requiredBytes = computeRequiredBackupBytes(backupStat.size);
  const availableBytes = options.getAvailableBytesFn
    ? options.getAvailableBytesFn(targetDir)
    : getAvailableDiskBytesSync(targetDir);
  if (
    availableBytes !== null &&
    Number.isFinite(availableBytes) &&
    availableBytes < requiredBytes
  ) {
    throw new RestoreError(
      'INSUFFICIENT_DISK_SPACE',
      `Insufficient disk space in '${targetDir}': need at least ${requiredBytes} bytes, only ${availableBytes} bytes available`
    );
  }

  // 5. Copy backup to temp file in targetDir and re-verify integrity before touching live files
  const now = options.now ?? new Date();
  const tempCopyPath = allocateRestoreTempPath(targetDbPath, now);
  try {
    fs.copyFileSync(backupPath, tempCopyPath);
    try {
      fs.chmodSync(tempCopyPath, 0o600);
    } catch {
      // best-effort on filesystems without POSIX mode bits
    }

    try {
      verifySqliteIntegrityReadOnly(tempCopyPath);
    } catch (err) {
      throw new RestoreError(
        'TEMP_INTEGRITY_FAILED',
        `Copied restore temp file failed PRAGMA integrity_check: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    // 6. Move existing brain.db, brain.db-wal, and brain.db-shm together under timestamped .pre-restore-<ts>
    const existingCompanions = ['', '-wal', '-shm'].filter((suffix) =>
      fs.existsSync(`${targetDbPath}${suffix}`)
    );

    let preRestoreBasePath: string | null = null;
    const preservedFiles: string[] = [];
    const movedPairs: Array<{ from: string; to: string }> = [];

    if (existingCompanions.length > 0) {
      preRestoreBasePath = allocatePreRestoreBase(targetDbPath, now);
      try {
        for (const suffix of existingCompanions) {
          const from = `${targetDbPath}${suffix}`;
          const to = `${preRestoreBasePath}${suffix}`;
          fs.renameSync(from, to);
          movedPairs.push({ from, to });
          preservedFiles.push(to);
        }
      } catch (moveErr) {
        // Roll back any partial moves before aborting
        for (const pair of movedPairs.reverse()) {
          try {
            fs.renameSync(pair.to, pair.from);
          } catch {
            // best-effort rollback
          }
        }
        throw moveErr;
      }
    }

    // 7. Atomically rename verified temp copy into place
    try {
      fs.renameSync(tempCopyPath, targetDbPath);
      try {
        fs.chmodSync(targetDbPath, 0o600);
      } catch {
        // best-effort on filesystems without POSIX mode bits
      }
    } catch (renameErr) {
      // Roll back pre-restore files if final rename failed
      for (const pair of movedPairs.reverse()) {
        try {
          fs.renameSync(pair.to, pair.from);
        } catch {
          // best-effort rollback
        }
      }
      throw renameErr;
    }

    const nextSteps = [
      'Start the Brain service: neuralbrain start',
      'Rebuild the Qdrant vector index to match the restored SQLite store: POST /maintenance/reembed',
      'Auth & sessions note: restored api_keys replace previous live keys and invalidate existing dashboard browser sessions (key-version mismatch at auth.ts:70-76). Re-authenticate in the dashboard or update agent BRAIN_API_KEY if keys changed.',
    ];

    const result: RestoreResult = {
      backupPath,
      targetDbPath,
      preRestoreBasePath,
      preservedFiles,
      backupSchemaVersion,
      warnings,
      nextSteps,
    };

    if (!options.quiet) {
      printRestoreReport(result);
    }

    return result;
  } catch (err) {
    try {
      fs.rmSync(tempCopyPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

export function printRestoreReport(result: RestoreResult): void {
  console.log('');
  console.log('Neuralbrain offline restore complete.');
  console.log(`  Backup source : ${result.backupPath}`);
  console.log(`  Restored DB   : ${result.targetDbPath}`);
  if (result.preservedFiles.length > 0) {
    console.log('  Pre-restore safety files preserved:');
    for (const file of result.preservedFiles) {
      console.log(`    - ${file}`);
    }
  }
  for (const warning of result.warnings) {
    console.warn(`  [WARN] ${warning}`);
  }
  console.log('');
  console.log('Next steps:');
  result.nextSteps.forEach((step, idx) => {
    console.log(`  ${idx + 1}. ${step}`);
  });
  console.log('');
}

function printUsage(): void {
  console.log(`Usage: neuralbrain restore <backup-path> [--target <db-path>]

Safely restores a verified SQLite backup while the Brain service is stopped.

Options:
  --target <path>   Override target brain.db path (defaults to DATABASE_URL, BRAIN_DATA_DIR/brain.db, or ~/.neuralbrain/data/brain.db)
  -h, --help        Show this help message
`);
}

async function main(): Promise<void> {
  loadBrainEnv();
  const parsed = parseRestoreArgs(process.argv.slice(2));
  if (parsed.help) {
    printUsage();
    return;
  }
  if (!parsed.backupPath) {
    printUsage();
    process.exit(1);
  }
  await restoreDatabase({
    backupPath: parsed.backupPath,
    targetDbPath: parsed.targetDbPath,
  });
}

if (require.main === module) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[ERROR] ${msg}`);
    process.exit(1);
  });
}
