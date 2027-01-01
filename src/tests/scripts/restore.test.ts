import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadBrainEnv } from '../../lib/brainHome';
import { getDb, resetDb } from '../../lib/db';
import { openDatabase, pragma } from '../../lib/sqlite';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import { createNote } from '../../memory/noteStore';
import { createBackupSnapshot, resolveBackupsDir } from '../../memory/backupStore';
import {
  parseRestoreArgs,
  resolveRestoreTargetDbPath,
  restoreDatabase,
  RestoreError,
} from '../../scripts/restore';

describe('Offline CLI Restore (src/scripts/restore.ts)', () => {
  const originalEnv = { ...process.env };
  let tmpRoot: string;
  let dataDir: string;
  let targetDbPath: string;
  let backupFilePath: string;

  beforeEach(() => {
    process.env = { ...originalEnv };
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-restore-test-'));
    dataDir = path.join(tmpRoot, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    targetDbPath = path.join(dataDir, 'brain.db');

    // Seed an initial DB and take a verified backup snapshot
    process.env.DATABASE_URL = targetDbPath;
    process.env.BRAIN_EMBED = 'none';
    resetDb();

    createNote({
      scope: 'project',
      project_id: 'restore-proj',
      type: 'fact',
      title: 'Original Snapshot Note',
      content: 'Captured in clean backup',
    });
    verifyOrCreateStoreMeta();

    const snap = createBackupSnapshot();
    backupFilePath = path.join(resolveBackupsDir(), snap.name);

    // Close DB so tests operate offline
    resetDb();
  });

  afterEach(() => {
    resetDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    process.env = { ...originalEnv };
  });

  const stoppedOverrides = {
    isPidAliveFn: () => false,
    checkHealthFn: async () => null,
    checkDockerComposeRunningFn: () => [],
    mode: 'local-only' as const,
    quiet: true,
  };

  it('refuses to restore when host daemon PID is alive', async () => {
    const pidFile = path.join(tmpRoot, 'brain.pid');
    fs.writeFileSync(pidFile, '99999\n');

    await expect(
      restoreDatabase({
        backupPath: backupFilePath,
        targetDbPath,
        pidFilePath: pidFile,
        isPidAliveFn: (pid) => pid === 99999,
        checkHealthFn: async () => null,
        mode: 'local-only',
        quiet: true,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_RUNNING' });
  });

  it('refuses to restore when /health endpoint is answering', async () => {
    await expect(
      restoreDatabase({
        backupPath: backupFilePath,
        targetDbPath,
        pidFilePath: path.join(tmpRoot, 'nonexistent.pid'),
        isPidAliveFn: () => false,
        checkHealthFn: async () => ({ ok: true, status: 200 }),
        mode: 'local-only',
        quiet: true,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_RUNNING' });
  });

  it('refuses to restore when Docker Compose containers are running in docker or qdrant-docker mode', async () => {
    for (const mode of ['docker', 'qdrant-docker'] as const) {
      await expect(
        restoreDatabase({
          backupPath: backupFilePath,
          targetDbPath,
          pidFilePath: path.join(tmpRoot, 'nonexistent.pid'),
          isPidAliveFn: () => false,
          checkHealthFn: async () => null,
          mode,
          checkDockerComposeRunningFn: () => ['brain', 'qdrant'],
          quiet: true,
        })
      ).rejects.toMatchObject({ code: 'SERVICE_RUNNING' });
    }
  });

  it('rejects a corrupt backup file cleanly without modifying existing brain.db', async () => {
    const corruptPath = path.join(tmpRoot, 'corrupt.db');
    fs.writeFileSync(corruptPath, Buffer.from('not a valid sqlite database file at all'));
    const beforeBytes = fs.readFileSync(targetDbPath);

    await expect(
      restoreDatabase({
        backupPath: corruptPath,
        targetDbPath,
        pidFilePath: path.join(tmpRoot, 'nonexistent.pid'),
        ...stoppedOverrides,
      })
    ).rejects.toMatchObject({ code: 'CORRUPT_BACKUP' });

    expect(fs.readFileSync(targetDbPath)).toEqual(beforeBytes);
    const preRestoreFiles = fs.readdirSync(dataDir).filter((f) => f.includes('.pre-restore-'));
    expect(preRestoreFiles).toEqual([]);
  });

  it('preserves unclean WAL and SHM files together in timestamped .pre-restore-<ts> and leaves no stale WAL', async () => {
    // Open targetDbPath, disable autocheckpoint, write a new note so WAL holds uncommitted frames,
    // then copy raw files (simulating an unclean crash with live -wal / -shm files on disk).
    const crashDir = path.join(tmpRoot, 'crash-target');
    fs.mkdirSync(crashDir, { recursive: true });
    const liveDbPath = path.join(crashDir, 'brain.db');
    fs.copyFileSync(targetDbPath, liveDbPath);

    const db = openDatabase(liveDbPath);
    pragma(db, 'journal_mode = WAL');
    pragma(db, 'wal_autocheckpoint = 0');
    db.prepare(
      `INSERT INTO notes (id, scope, project_id, type, title, content, version, is_latest, created_at, updated_at)
       VALUES ('note_unclean_wal', 'project', 'restore-proj', 'fact', 'Unclean WAL Note', 'Only in WAL frame', 1, 1, unixepoch(), unixepoch())`
    ).run();

    // Snapshot raw db + wal + shm BEFORE closing (close would checkpoint the WAL)
    const stagedDir = path.join(tmpRoot, 'staged-unclean');
    fs.mkdirSync(stagedDir, { recursive: true });
    const stagedDbPath = path.join(stagedDir, 'brain.db');
    fs.copyFileSync(liveDbPath, stagedDbPath);
    expect(fs.existsSync(`${liveDbPath}-wal`)).toBe(true);
    fs.copyFileSync(`${liveDbPath}-wal`, `${stagedDbPath}-wal`);
    if (fs.existsSync(`${liveDbPath}-shm`)) {
      fs.copyFileSync(`${liveDbPath}-shm`, `${stagedDbPath}-shm`);
    } else {
      fs.writeFileSync(`${stagedDbPath}-shm`, Buffer.alloc(32));
    }
    db.close();

    const fixedNow = new Date('2026-12-18T05:00:00.123Z');
    const result = await restoreDatabase({
      backupPath: backupFilePath,
      targetDbPath: stagedDbPath,
      pidFilePath: path.join(tmpRoot, 'nonexistent.pid'),
      now: fixedNow,
      ...stoppedOverrides,
    });

    expect(result.preRestoreBasePath).toBe(
      `${stagedDbPath}.pre-restore-20261218-050000-123`
    );
    expect(result.preservedFiles).toEqual([
      `${stagedDbPath}.pre-restore-20261218-050000-123`,
      `${stagedDbPath}.pre-restore-20261218-050000-123-wal`,
      `${stagedDbPath}.pre-restore-20261218-050000-123-shm`,
    ]);

    // All three safety files exist together on disk
    for (const f of result.preservedFiles) {
      expect(fs.existsSync(f)).toBe(true);
    }

    // Stale -wal and -shm MUST NOT remain next to the newly restored brain.db
    expect(fs.existsSync(`${stagedDbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${stagedDbPath}-shm`)).toBe(false);

    // Restored DB has only the clean backup note (not the post-backup unclean WAL note)
    const restoredRo = openDatabase(stagedDbPath, { readOnly: true });
    try {
      const titles = (
        restoredRo.prepare('SELECT title FROM notes ORDER BY title ASC').all() as Array<{
          title: string;
        }>
      ).map((r) => r.title);
      expect(titles).toEqual(['Original Snapshot Note']);
    } finally {
      restoredRo.close();
    }

    // Opening the preserved .pre-restore-<ts> snapshot recovers the uncommitted WAL note!
    // (Use a copy in a temp dir since WAL recovery writes to -shm)
    const verifyRecoveryDir = path.join(tmpRoot, 'verify-recovery');
    fs.mkdirSync(verifyRecoveryDir, { recursive: true });
    const recBase = path.join(verifyRecoveryDir, 'recovered.db');
    fs.copyFileSync(result.preservedFiles[0], recBase);
    fs.copyFileSync(result.preservedFiles[1], `${recBase}-wal`);
    const recDb = openDatabase(recBase);
    try {
      const walRow = recDb
        .prepare("SELECT title FROM notes WHERE id = 'note_unclean_wal'")
        .get() as { title: string } | undefined;
      expect(walRow?.title).toBe('Unclean WAL Note');
    } finally {
      recDb.close();
    }

    // Next steps include start, reembed, and api_keys session invalidation note
    const stepsText = result.nextSteps.join('\n');
    expect(stepsText).toContain('neuralbrain start');
    expect(stepsText).toContain('POST /maintenance/reembed');
    expect(stepsText).toContain('api_keys');
    expect(stepsText).toContain('auth.ts:70-76');
  });

  it('does not clobber the first .pre-restore-* safety backup on a second restore', async () => {
    const fixedNow = new Date('2026-12-18T06:00:00.500Z');

    const first = await restoreDatabase({
      backupPath: backupFilePath,
      targetDbPath,
      pidFilePath: path.join(tmpRoot, 'nonexistent.pid'),
      now: fixedNow,
      ...stoppedOverrides,
    });

    const second = await restoreDatabase({
      backupPath: backupFilePath,
      targetDbPath,
      pidFilePath: path.join(tmpRoot, 'nonexistent.pid'),
      now: fixedNow,
      ...stoppedOverrides,
    });

    expect(first.preRestoreBasePath).not.toBe(second.preRestoreBasePath);
    expect(first.preRestoreBasePath).toContain('.pre-restore-20261218-060000-500');
    expect(second.preRestoreBasePath).toContain('.pre-restore-20261218-060000-500-1');
    expect(fs.existsSync(first.preRestoreBasePath!)).toBe(true);
    expect(fs.existsSync(second.preRestoreBasePath!)).toBe(true);
  });

  it('emits a clean warning when restoring a backup with a newer schema_version', async () => {
    const newerBackupPath = path.join(tmpRoot, 'newer-schema-backup.db');
    fs.copyFileSync(backupFilePath, newerBackupPath);

    const db = openDatabase(newerBackupPath);
    try {
      db.prepare('UPDATE store_meta SET schema_version = 99 WHERE id = 1').run();
    } finally {
      db.close();
    }

    const result = await restoreDatabase({
      backupPath: newerBackupPath,
      targetDbPath,
      pidFilePath: path.join(tmpRoot, 'nonexistent.pid'),
      ...stoppedOverrides,
    });

    expect(result.backupSchemaVersion).toBe(99);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('schema_version (99)');
    expect(result.warnings[0]).toContain('Upgrade Neuralbrain');
  });

  it('resolves target DB path from DATABASE_URL and BRAIN_DATA_DIR and parses CLI args', () => {
    delete process.env.DATABASE_URL;
    process.env.BRAIN_DATA_DIR = path.join(tmpRoot, 'custom-data');
    expect(resolveRestoreTargetDbPath()).toBe(path.join(tmpRoot, 'custom-data', 'brain.db'));

    process.env.DATABASE_URL = path.join(tmpRoot, 'override.db');
    expect(resolveRestoreTargetDbPath()).toBe(path.join(tmpRoot, 'override.db'));

    process.env.DATABASE_URL = ':memory:';
    expect(() => resolveRestoreTargetDbPath()).toThrow(RestoreError);

    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/other_app';
    expect(() => resolveRestoreTargetDbPath()).toThrow(RestoreError);

    process.env.DATABASE_URL = 'mysql://user:pass@localhost:3306/other_app';
    expect(() => resolveRestoreTargetDbPath()).toThrow(RestoreError);

    expect(parseRestoreArgs(['/tmp/snap.db', '--target', '/tmp/out.db'])).toEqual({
      backupPath: '/tmp/snap.db',
      targetDbPath: '/tmp/out.db',
      help: false,
    });
    expect(parseRestoreArgs(['--help'])).toEqual({ help: true });

    // Exercise getDb cleanup sanity
    expect(typeof getDb).toBe('function');
  });

  it('rejects a symlink pointing at the live target brain.db', async () => {
    const symlinkPath = path.join(tmpRoot, 'live-link.db');
    fs.symlinkSync(targetDbPath, symlinkPath);

    await expect(
      restoreDatabase({
        backupPath: symlinkPath,
        targetDbPath,
        pidFilePath: path.join(tmpRoot, 'nonexistent.pid'),
        ...stoppedOverrides,
      })
    ).rejects.toMatchObject({ code: 'INVALID_BACKUP' });
  });

  it('loadBrainEnv({ includeCwd: false }) ignores an unrelated project .env', () => {
    const fakeCwd = path.join(tmpRoot, 'other-project');
    const fakeHome = path.join(tmpRoot, 'fake-home');
    const fakeBrainHome = path.join(fakeHome, '.neuralbrain');
    fs.mkdirSync(fakeCwd, { recursive: true });
    fs.mkdirSync(fakeBrainHome, { recursive: true });
    fs.writeFileSync(path.join(fakeCwd, '.env'), 'DATABASE_URL=/other/project/app.db\n');
    fs.writeFileSync(path.join(fakeBrainHome, '.env'), 'DATABASE_URL=/home/brain/data/brain.db\n');

    delete process.env.DATABASE_URL;
    const loaded = loadBrainEnv({ cwd: fakeCwd, homeDir: fakeHome, includeCwd: false });

    expect(loaded).toEqual([path.join(fakeBrainHome, '.env')]);
    expect(process.env.DATABASE_URL).toBe('/home/brain/data/brain.db');
  });
});
