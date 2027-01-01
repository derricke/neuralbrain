import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { getDb, resetDb } from '../../lib/db';
import { logger } from '../../lib/logger';
import { openDatabase } from '../../lib/sqlite';
import { createApp } from '../../app';
import {
  getDashboardSessionToken,
  hashApiKey,
  resetDashboardSessionTokenForTesting,
} from '../../middleware/auth';
import { resetRateLimitStore } from '../../middleware/rateLimiter';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import { createNote } from '../../memory/noteStore';
import { createAction } from '../../memory/actionStore';
import { linkEntities, upsertEntity } from '../../memory/graphStore';
import { BACKUP_FILENAME_REGEX, resolveBackupsDir } from '../../memory/backupStore';

describe('Maintenance Backup & Export HTTP Routes', () => {
  const originalEnv = { ...process.env };
  let tmpDir: string;
  let dbPath: string;
  let app: any;
  const rawApiKey = 'nb_backup_route_test_key_0123456789abcdef';

  beforeEach(() => {
    process.env = { ...originalEnv };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-backup-http-'));
    dbPath = path.join(tmpDir, 'brain.db');
    process.env.DATABASE_URL = dbPath;
    process.env.BRAIN_REQUIRE_API_KEY = '1';
    process.env.BRAIN_EMBED = 'none';
    delete process.env.BRAIN_BACKUP_KEEP;

    resetDb();
    resetRateLimitStore();
    resetDashboardSessionTokenForTesting();

    const db = getDb();
    db.prepare(`INSERT INTO api_keys (id, name, key, created_at) VALUES (?, ?, ?, datetime('now'))`).run(
      'key-backup-test',
      'operator-key',
      hashApiKey(rawApiKey)
    );
    verifyOrCreateStoreMeta();
    app = createApp();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.env = { ...originalEnv };
  });

  it('POST /maintenance/backup, GET /maintenance/backups, and GET /maintenance/backups/:name work with Bearer key and emit audit logs', async () => {
    const infoSpy = jest.spyOn(logger, 'info');

    const note = createNote({
      scope: 'project',
      project_id: 'ops',
      type: 'fact',
      title: 'HTTP backup verification note',
      content: 'Must be inside downloaded SQLite snapshot',
    });

    const createRes = await request(app)
      .post('/maintenance/backup')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('X-Requested-With', 'XMLHttpRequest');

    expect(createRes.status).toBe(201);
    expect(createRes.headers['cache-control']).toBe('no-store');
    expect(createRes.body.name).toMatch(BACKUP_FILENAME_REGEX);
    expect(createRes.body.size_bytes).toBeGreaterThan(0);

    const backupName = createRes.body.name as string;
    const backupsDir = resolveBackupsDir();
    const backupFilePath = path.join(backupsDir, backupName);
    expect(fs.existsSync(backupFilePath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(backupsDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(backupFilePath).mode & 0o777).toBe(0o600);
    }

    // Verify explicit backup_created audit log
    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKeyId: 'key-backup-test',
        apiKeyName: 'operator-key',
        file: backupName,
      }),
      'backup_created'
    );

    // List backups
    const listRes = await request(app)
      .get('/maintenance/backups')
      .set('Authorization', `Bearer ${rawApiKey}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.backups).toHaveLength(1);
    expect(listRes.body.backups[0].name).toBe(backupName);

    // Download backup as binary attachment
    const dlRes = await request(app)
      .get(`/maintenance/backups/${encodeURIComponent(backupName)}`)
      .set('Authorization', `Bearer ${rawApiKey}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });

    expect(dlRes.status).toBe(200);
    expect(dlRes.headers['content-disposition']).toBe(`attachment; filename="${backupName}"`);
    expect(dlRes.headers['x-content-type-options']).toBe('nosniff');
    expect(dlRes.headers['cache-control']).toBe('no-store');
    expect(Buffer.isBuffer(dlRes.body)).toBe(true);

    // Verify explicit backup_downloaded audit log
    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKeyId: 'key-backup-test',
        apiKeyName: 'operator-key',
        file: backupName,
      }),
      'backup_downloaded'
    );

    // Write downloaded bytes to a temp file and verify SQLite contents
    const dlFile = path.join(tmpDir, 'downloaded.db');
    fs.writeFileSync(dlFile, dlRes.body);
    const ro = openDatabase(dlFile, { readOnly: true });
    try {
      const found = ro.prepare('SELECT id, title FROM notes WHERE id = ?').get(note.id) as
        | { id: string; title: string }
        | undefined;
      expect(found).toEqual({ id: note.id, title: 'HTTP backup verification note' });
    } finally {
      ro.close();
    }
  });

  it('allows signed brain_session cookie for backup creation, listing, download, and export', async () => {
    const loginRes = await request(app)
      .post('/dashboard/api/session')
      .set('X-Requested-With', 'XMLHttpRequest')
      .send({ key: rawApiKey });
    expect(loginRes.status).toBe(200);
    const rawSetCookies = loginRes.headers['set-cookie'];
    const setCookies = Array.isArray(rawSetCookies)
      ? rawSetCookies
      : typeof rawSetCookies === 'string'
        ? [rawSetCookies]
        : [];
    const sessionCookie = setCookies.find((c) => c.startsWith('brain_session=') && !c.includes('Max-Age=0'))!;
    expect(sessionCookie).toBeTruthy();

    const createRes = await request(app)
      .post('/maintenance/backup')
      .set('Cookie', sessionCookie)
      .set('X-Requested-With', 'XMLHttpRequest');
    expect(createRes.status).toBe(201);

    const listRes = await request(app).get('/maintenance/backups').set('Cookie', sessionCookie);
    expect(listRes.status).toBe(200);
    expect(listRes.body.backups).toHaveLength(1);

    const dlRes = await request(app)
      .get(`/maintenance/backups/${createRes.body.name}`)
      .set('Cookie', sessionCookie);
    expect(dlRes.status).toBe(200);

    const exportRes = await request(app)
      .get('/maintenance/export?format=json')
      .set('Cookie', sessionCookie);
    expect(exportRes.status).toBe(200);
    expect(exportRes.body.format).toBe('neuralbrain-export-v1');
  });

  it('enforces X-Requested-With header on POST /maintenance/backup', async () => {
    const res = await request(app)
      .post('/maintenance/backup')
      .set('Authorization', `Bearer ${rawApiKey}`);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF_REJECTED');
  });

  it('refuses with 403 when BRAIN_REQUIRE_API_KEY=0 leaves req.apiKeyId unset', async () => {
    process.env.BRAIN_REQUIRE_API_KEY = '0';

    const r1 = await request(app)
      .post('/maintenance/backup')
      .set('X-Requested-With', 'XMLHttpRequest');
    expect(r1.status).toBe(403);
    expect(r1.body.error.code).toBe('FORBIDDEN');

    const r2 = await request(app).get('/maintenance/backups');
    expect(r2.status).toBe(403);

    const r3 = await request(app).get('/maintenance/backups/brain-20261218-041500.db');
    expect(r3.status).toBe(403);

    const r4 = await request(app).get('/maintenance/export?format=json');
    expect(r4.status).toBe(403);
  });

  it('refuses with 403 for unkeyed dashboard-session synthetic identity when no API keys exist', async () => {
    // Delete all API keys so apiKeyAuth accepts the synthetic dashboard-session token
    getDb().prepare('DELETE FROM api_keys').run();
    const dashToken = getDashboardSessionToken();

    const r1 = await request(app)
      .post('/maintenance/backup')
      .set('Authorization', `Bearer ${dashToken}`)
      .set('X-Requested-With', 'XMLHttpRequest');
    expect(r1.status).toBe(403);
    expect(r1.body.error.code).toBe('FORBIDDEN');

    const r2 = await request(app)
      .get('/maintenance/backups')
      .set('Authorization', `Bearer ${dashToken}`)
      .set('X-Requested-With', 'XMLHttpRequest');
    expect(r2.status).toBe(403);

    const r3 = await request(app)
      .get('/maintenance/export?format=json')
      .set('Authorization', `Bearer ${dashToken}`)
      .set('X-Requested-With', 'XMLHttpRequest');
    expect(r3.status).toBe(403);
  });

  it('returns 409 BACKUP_IN_PROGRESS on concurrent POST /maintenance/backup requests', async () => {
    const realStatfs = fs.promises.statfs.bind(fs.promises);
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let callCount = 0;

    jest.spyOn(fs.promises, 'statfs').mockImplementation(async (targetPath: any) => {
      callCount += 1;
      if (callCount === 1) {
        firstEntered();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return realStatfs(targetPath);
    });

    // Calling `.then()` starts the supertest request immediately so it enters the backup lock
    const req1Promise = request(app)
      .post('/maintenance/backup')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('X-Requested-With', 'XMLHttpRequest')
      .then((res) => res);

    await firstEnteredPromise;

    const res2 = await request(app)
      .post('/maintenance/backup')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('X-Requested-With', 'XMLHttpRequest');

    expect(res2.status).toBe(409);
    expect(res2.body.error.code).toBe('BACKUP_IN_PROGRESS');

    releaseFirst();
    const res1 = await req1Promise;
    expect(res1.status).toBe(201);
  });

  it('rejects path traversal and malformed :name on GET /maintenance/backups/:name', async () => {
    const badNames = [
      '%2e%2e',
      '%2e%2e%2fbrain.db',
      '..%2Fbrain.db',
      'brain.db',
      'brain-20261218-041500.db.tmp',
      'brain-20261218-041500-abc.db',
    ];

    for (const bad of badNames) {
      const res = await request(app)
        .get(`/maintenance/backups/${bad}`)
        .set('Authorization', `Bearer ${rawApiKey}`);
      expect([400, 404]).toContain(res.status);
      if (res.status === 400) {
        expect(res.body.error.code).toBe('INVALID_BACKUP_NAME');
      }
    }

    // Valid format that does not exist returns 404
    const missing = await request(app)
      .get('/maintenance/backups/brain-20260101-000000.db')
      .set('Authorization', `Bearer ${rawApiKey}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
  });

  it('returns 400 on backup endpoints when DATABASE_URL is :memory:', async () => {
    process.env.DATABASE_URL = ':memory:';
    resetDb();
    const db = getDb();
    db.prepare(`INSERT INTO api_keys (id, name, key, created_at) VALUES (?, ?, ?, datetime('now'))`).run(
      randomUUID(),
      'mem-key',
      hashApiKey(rawApiKey)
    );

    const res = await request(app)
      .post('/maintenance/backup')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('X-Requested-With', 'XMLHttpRequest');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MEMORY_DB_UNSUPPORTED');
  });

  it('GET /maintenance/export serves complete JSON & Markdown exports with strict filtering', async () => {
    const db = getDb();
    const blob = Buffer.from([9, 8, 7, 6]);

    // Seed 205 notes in target project + sibling + global
    for (let i = 0; i < 205; i++) {
      const n = createNote({
        scope: 'project',
        project_id: 'acme/app',
        type: 'fact',
        title: `App Note ${i}`,
        content: `Body ${i}`,
        concepts: ['export-check'],
        files: ['src/app.ts'],
      });
      if (i === 0) {
        db.prepare('UPDATE notes SET embedding = ? WHERE id = ?').run(blob, n.id);
      }
    }
    createNote({
      scope: 'project',
      project_id: 'acme/sibling',
      type: 'fact',
      title: 'Sibling Secret',
      content: 'Must not leak',
    });
    createNote({
      scope: 'global',
      type: 'fact',
      title: 'Global Note',
      content: 'Must not leak into project export',
    });
    createAction({ scope: 'project', project_id: 'acme/app', title: 'Ship NB-15' });
    const e1 = upsertEntity({ scope: 'project', project_id: 'acme/app', entity_type: 'tool', name: 'E1' });
    const e2 = upsertEntity({ scope: 'project', project_id: 'acme/app', entity_type: 'tool', name: 'E2' });
    const eSib = upsertEntity({ scope: 'project', project_id: 'acme/sibling', entity_type: 'tool', name: 'ESib' });
    linkEntities({ source_id: e1.id, target_id: e2.id, relation: 'owns' });
    linkEntities({ source_id: e1.id, target_id: eSib.id, relation: 'depends_on' });

    const jsonRes = await request(app)
      .get('/maintenance/export?format=json&project=acme/app')
      .set('Authorization', `Bearer ${rawApiKey}`);

    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers['content-type']).toContain('application/json');
    expect(jsonRes.headers['content-disposition']).toContain('neuralbrain-export-acme_app-');
    expect(jsonRes.body.notes).toHaveLength(205);
    expect(jsonRes.body.note_concepts).toHaveLength(205);
    expect(jsonRes.body.note_files).toHaveLength(205);
    expect(jsonRes.body.actions).toHaveLength(1);
    expect(jsonRes.body.entities).toHaveLength(2);
    expect(jsonRes.body.entity_edges).toHaveLength(1);
    expect(JSON.stringify(jsonRes.body)).not.toContain('Sibling Secret');
    expect(JSON.stringify(jsonRes.body)).not.toContain('Global Note');
    expect(JSON.stringify(jsonRes.body)).not.toContain(rawApiKey);
    expect(JSON.stringify(jsonRes.body)).not.toContain('operator-key');
    expect('embedding' in jsonRes.body.notes[0]).toBe(false);

    const mdRes = await request(app)
      .get('/maintenance/export?format=markdown&project=acme/app')
      .set('Authorization', `Bearer ${rawApiKey}`);
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers['content-type']).toContain('text/markdown');
    expect(mdRes.text).toContain('# Neuralbrain Export (Project `acme/app`)');
    expect(mdRes.text).toContain('App Note 204');
    expect(mdRes.text).not.toContain('Sibling Secret');

    const badFormat = await request(app)
      .get('/maintenance/export?format=xml')
      .set('Authorization', `Bearer ${rawApiKey}`);
    expect(badFormat.status).toBe(400);
    expect(badFormat.body.error.code).toBe('SCHEMA_INVALID');
  });

  it('System & AI dashboard shell exposes backup/export controls and offline restore guide without a live restore button', async () => {
    const htmlRes = await request(app).get('/dashboard');
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.text).toContain('id="backupExportCard"');
    expect(htmlRes.text).toContain('id="btnCreateBackup"');
    expect(htmlRes.text).toContain('id="btnExportJson"');
    expect(htmlRes.text).toContain('id="btnExportMarkdown"');
    expect(htmlRes.text).toContain('id="backupsListContainer"');
    expect(htmlRes.text).toContain('id="offlineRestoreGuide"');
    expect(htmlRes.text).toContain('neuralbrain restore');
    expect(htmlRes.text).not.toContain('id="btnRestoreBackup"');
  });

  it('returns clean JSON error headers without Content-Disposition on pre-open backup stream failure', async () => {
    const createRes = await request(app)
      .post('/maintenance/backup')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('X-Requested-With', 'XMLHttpRequest');
    expect(createRes.status).toBe(201);
    const backupName = createRes.body.name as string;

    const infoSpy = jest.spyOn(logger, 'info');

    // Simulate EACCES error emitted before 'open'
    jest.spyOn(fs, 'createReadStream').mockImplementationOnce(() => {
      const fakeStream = new PassThrough() as unknown as fs.ReadStream;
      process.nextTick(() => {
        const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
        fakeStream.emit('error', err);
      });
      return fakeStream;
    });

    const errRes = await request(app)
      .get(`/maintenance/backups/${encodeURIComponent(backupName)}`)
      .set('Authorization', `Bearer ${rawApiKey}`);

    expect(errRes.status).toBe(500);
    expect(errRes.headers['content-type']).toContain('application/json');
    expect(errRes.headers['content-disposition']).toBeUndefined();
    expect(errRes.body.error.code).toBe('INTERNAL_SERVER_ERROR');
    expect(infoSpy).not.toHaveBeenCalledWith(expect.anything(), 'backup_downloaded');

    // Simulate ENOENT race between lstatSync and stream open -> clean 404 JSON
    jest.spyOn(fs, 'createReadStream').mockImplementationOnce(() => {
      const fakeStream = new PassThrough() as unknown as fs.ReadStream;
      process.nextTick(() => {
        const err = Object.assign(new Error('no such file'), { code: 'ENOENT' });
        fakeStream.emit('error', err);
      });
      return fakeStream;
    });

    const notFoundRes = await request(app)
      .get(`/maintenance/backups/${encodeURIComponent(backupName)}`)
      .set('Authorization', `Bearer ${rawApiKey}`);

    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.headers['content-type']).toContain('application/json');
    expect(notFoundRes.headers['content-disposition']).toBeUndefined();
    expect(notFoundRes.body.error.code).toBe('NOT_FOUND');
  });

  it('destroys the backup ReadStream cleanly when the client aborts mid-download', async () => {
    const createRes = await request(app)
      .post('/maintenance/backup')
      .set('Authorization', `Bearer ${rawApiKey}`)
      .set('X-Requested-With', 'XMLHttpRequest');
    expect(createRes.status).toBe(201);
    const backupName = createRes.body.name as string;

    let capturedStream: PassThrough | null = null;
    let streamClosedResolve!: () => void;
    const streamClosed = new Promise<void>((resolve) => {
      streamClosedResolve = resolve;
    });

    jest.spyOn(fs, 'createReadStream').mockImplementationOnce(() => {
      const fakeStream = new PassThrough();
      capturedStream = fakeStream;
      fakeStream.once('close', () => streamClosedResolve());
      process.nextTick(() => {
        fakeStream.emit('open', 42);
        // Write only a partial chunk so the stream stays open waiting for more data
        fakeStream.write(Buffer.from('SQLite format 3\0'));
      });
      return fakeStream as unknown as fs.ReadStream;
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = server.address() as { port: number };
      await new Promise<void>((resolve, reject) => {
        const clientReq = http.request(
          {
            hostname: '127.0.0.1',
            port: addr.port,
            path: `/maintenance/backups/${encodeURIComponent(backupName)}`,
            method: 'GET',
            headers: { Authorization: `Bearer ${rawApiKey}` },
          },
          (clientRes) => {
            expect(clientRes.statusCode).toBe(200);
            expect(clientRes.headers['content-disposition']).toBe(
              `attachment; filename="${backupName}"`
            );
            // Abort immediately after receiving first chunk / headers
            clientRes.once('data', () => {
              clientReq.destroy();
              resolve();
            });
          }
        );
        clientReq.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code !== 'ECONNRESET') reject(err);
        });
        clientReq.end();
      });

      await streamClosed;
      expect(capturedStream).not.toBeNull();
      expect(capturedStream!.destroyed).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
