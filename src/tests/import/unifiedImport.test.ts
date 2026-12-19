import dns from 'dns';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { createApp } from '../../app';
import { getDb, resetDb } from '../../lib/db';
import { hashApiKey } from '../../middleware/auth';
import {
  normalizeAgentMemory,
  normalizeGenericRecords,
  normalizeMcpMemoryJson,
  parseFieldMapArg,
} from '../../import/adapters';
import { cmdImport } from '../../cli';
import { detectHostMemorySources, resolveAndValidateSourceUrl, validateSourceUrl } from '../../import/detect';
import { runImport } from '../../import/importService';
import * as noteStore from '../../memory/noteStore';
import { migrateAgentMemoryNotes } from '../../scripts/migrateAgentMemory';

describe('NB-6 Unified Memory Import (adapters, service, HTTP, legacy wrapper, CSRF)', () => {
  const originalEnv = { ...process.env };
  const testApiKey = 'test_import_key_123456';
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_REQUIRE_API_KEY = '1';
    process.env.BRAIN_EMBED = 'none';
    resetDb();
    const db = getDb();
    db.prepare(
      `INSERT INTO api_keys (id, name, key, created_at) VALUES ('k_imp', 'import-test', ?, datetime('now'))`
    ).run(hashApiKey(testApiKey));
    app = createApp();
  });

  afterEach(() => {
    resetDb();
    process.env = { ...originalEnv };
  });

  describe('Adapter normalization', () => {
    it('normalizes AgentMemory records preserving lesson type and dropping scoring fields (Rule 6)', () => {
      const res = normalizeAgentMemory({
        memories: [
          {
            id: 'am_1',
            type: 'lesson',
            title: 'Never bypass createNote',
            content: 'Always route writes through createNote.',
            project: 'neuralbrain',
            strength: 9.5,
            importance: 0.99,
            score: 88,
            confidence: 0.95,
            origin: { channel: 'claude-code' },
            concepts: ['architecture', 'sqlite'],
            files: ['src/memory/noteStore.ts'],
            createdAt: '2026-12-01T10:00:00Z',
          },
          {
            id: 'am_2',
            type: 'unknown_type',
            title: 'Unscoped note',
            content: 'No project provided.',
          },
          {
            id: 'am_bad',
            title: 'Empty content record',
            content: '   ',
          },
        ],
      });

      expect(res.total_read).toBe(3);
      expect(res.notes).toHaveLength(2);
      expect(res.malformed).toHaveLength(1);
      expect(res.malformed[0].reason).toBe('empty_content');

      expect(res.notes[0].type).toBe('lesson');
      expect(res.notes[0].scope).toBe('project');
      expect(res.notes[0].project_id).toBe('neuralbrain');
      expect(res.notes[0].author).toBe('claude-code');
      expect((res.notes[0] as any).strength).toBeUndefined();
      expect((res.notes[0] as any).importance).toBeUndefined();
      expect((res.notes[0] as any).score).toBeUndefined();
      expect((res.notes[0] as any).confidence).toBeUndefined();

      expect(res.notes[1].type).toBe('fact');
      expect(res.notes[1].scope).toBeUndefined();
      expect(res.notes[1].project_id).toBeUndefined();
    });

    it('normalizes MCP knowledge-graph memory.json (object and JSONL)', () => {
      const objRes = normalizeMcpMemoryJson({
        entities: [
          {
            name: 'Neuralbrain',
            entityType: 'project',
            observations: ['Uses SQLite WAL mode', 'Qdrant is vector index'],
          },
          {
            name: 'Qdrant',
            entityType: 'database',
            observations: ['Runs on port 6333'],
          },
        ],
        relations: [
          { from: 'Neuralbrain', to: 'Qdrant', relationType: 'indexes_in' },
        ],
      });

      expect(objRes.notes).toHaveLength(2);
      expect(objRes.entities).toHaveLength(2);
      expect(objRes.edges).toHaveLength(1);
      expect(objRes.malformed).toHaveLength(0);
      expect(objRes.notes[0].title).toBe('Neuralbrain');
      expect(objRes.notes[0].content).toContain('- Uses SQLite WAL mode');

      const jsonlRes = normalizeMcpMemoryJson(
        [
          JSON.stringify({
            type: 'entity',
            name: 'Node24',
            entityType: 'runtime',
            observations: ['Built-in node:sqlite'],
          }),
          'not valid json',
        ].join('\n')
      );
      expect(jsonlRes.notes).toHaveLength(1);
      expect(jsonlRes.entities).toHaveLength(1);
      expect(jsonlRes.malformed).toHaveLength(1);
      expect(jsonlRes.malformed[0].reason).toBe('unparseable');

      // Single-line JSONL MCP memory.json parses as a single object
      const singleLineMcp = normalizeMcpMemoryJson(
        JSON.stringify({
          type: 'entity',
          name: 'SoloEntity',
          entityType: 'person',
          observations: ['Only line in memory.json'],
        })
      );
      expect(singleLineMcp.malformed).toHaveLength(0);
      expect(singleLineMcp.notes).toHaveLength(1);
      expect(singleLineMcp.entities).toHaveLength(1);
      expect(singleLineMcp.notes[0].title).toBe('SoloEntity');
    });

    it('normalizes generic JSON / JSONL with --map field mapping', () => {
      const map = parseFieldMapArg('id=uuid,content=memory,project=meta.project,concepts=tags');
      const res = normalizeGenericRecords(
        [
          {
            uuid: 'm0_1',
            memory: 'Prefer explicit scope over inference.',
            meta: { project: 'acme/app' },
            tags: ['scope', 'rule4'],
            importance: 0.9,
          },
          {
            uuid: 'm0_empty',
            memory: '',
          },
        ],
        map
      );

      expect(res.notes).toHaveLength(1);
      expect(res.malformed).toHaveLength(1);
      expect(res.notes[0].source_id).toBe('m0_1');
      expect(res.notes[0].content).toBe('Prefer explicit scope over inference.');
      expect(res.notes[0].scope).toBe('project');
      expect(res.notes[0].project_id).toBe('acme/app');
      expect(res.notes[0].concepts).toEqual(['scope', 'rule4']);
      expect((res.notes[0] as any).importance).toBeUndefined();

      // Single-line JSONL generic object parses as a 1-record batch
      const singleLineGen = normalizeGenericRecords(
        JSON.stringify({ id: 'solo_1', text: 'Single-line generic JSONL record' })
      );
      expect(singleLineGen.malformed).toHaveLength(0);
      expect(singleLineGen.notes).toHaveLength(1);
      expect(singleLineGen.notes[0].source_id).toBe('solo_1');
    });
  });

  describe('Service-side write path, idempotency, legacy fallback, and dead letters', () => {
    it('dry_run defaults to true and writes zero rows', () => {
      const db = getDb();
      const res = runImport({
        source: 'agentmemory',
        raw: {
          memories: [
            {
              id: 'dry_1',
              type: 'lesson',
              title: 'Dry Run Lesson',
              content: 'Should not be persisted.',
            },
          ],
        },
      });

      expect(res.dry_run).toBe(true);
      expect(res.would_import).toBe(1);
      expect(res.imported).toBe(0);
      expect(res.unknown_scoped).toBe(1);

      const noteCount = (db.prepare('SELECT COUNT(*) as c FROM notes').get() as { c: number }).c;
      const provCount = (db.prepare('SELECT COUNT(*) as c FROM import_sources').get() as { c: number }).c;
      expect(noteCount).toBe(0);
      expect(provCount).toBe(0);
    });

    it('routes writes through createNote (redacts secrets, queues embed_queue) and is idempotent on double-run', () => {
      const db = getDb();
      const payload = {
        memories: [
          {
            id: 'imp_1',
            type: 'lesson',
            title: 'Lesson with token',
            content: 'Never commit sk-abcdefghijklmnopqrstuvwxyz123456',
            project: 'neuralbrain',
            strength: 7.0,
          },
          {
            id: 'imp_bad',
            title: 'Bad record',
            content: '',
          },
        ],
      };

      const first = runImport({
        source: 'agentmemory',
        dry_run: false,
        raw: payload,
      });

      expect(first.dry_run).toBe(false);
      expect(first.imported).toBe(1);
      expect(first.failed).toBe(1);
      expect(first.project_scoped).toBe(1);

      const notes = db.prepare('SELECT id, type, title, content, scope, project_id FROM notes').all() as any[];
      expect(notes).toHaveLength(1);
      expect(notes[0].type).toBe('lesson');
      expect(notes[0].scope).toBe('project');
      expect(notes[0].project_id).toBe('neuralbrain');
      expect(notes[0].content).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');

      const queueRow = db
        .prepare("SELECT status, record_type FROM embed_queue WHERE record_id = ?")
        .get(notes[0].id) as { status: string; record_type: string } | undefined;
      expect(queueRow).toEqual({ status: 'pending', record_type: 'note' });

      const dlRows = db
        .prepare("SELECT source, reason, producer FROM dead_letters WHERE source = 'import'")
        .all() as any[];
      expect(dlRows).toHaveLength(1);
      expect(dlRows[0].reason).toBe('empty_content');
      expect(dlRows[0].producer).toBe('agentmemory');

      // Double-run imports zero new rows
      const second = runImport({
        source: 'agentmemory',
        dry_run: false,
        raw: payload,
      });
      expect(second.imported).toBe(0);
      expect(second.skipped_duplicate).toBe(1);
      expect((db.prepare('SELECT COUNT(*) as c FROM notes').get() as { c: number }).c).toBe(1);
    });

    it('detects legacy migrateAgentMemory notes by raw id + matching title and records provenance without mutation', () => {
      const db = getDb();
      db.prepare(`
        INSERT INTO notes (id, scope, project_id, type, title, content, created_at, updated_at)
        VALUES ('legacy_am_42', 'project', 'demo-project', 'fact', 'Legacy Note', 'Original untouched content', 1700000000, 1700000000)
      `).run();

      const res = runImport({
        source: 'agentmemory',
        dry_run: false,
        raw: {
          memories: [
            {
              id: 'legacy_am_42',
              type: 'lesson',
              title: 'Legacy Note',
              content: 'Different content that must not overwrite legacy row',
              project: 'demo-project',
            },
          ],
        },
      });

      expect(res.imported).toBe(0);
      expect(res.skipped_legacy).toBe(1);
      expect(res.skipped_duplicate).toBe(0);

      const note = db.prepare('SELECT type, content, updated_at FROM notes WHERE id = ?').get('legacy_am_42') as any;
      expect(note.type).toBe('fact');
      expect(note.content).toBe('Original untouched content');
      expect(note.updated_at).toBe(1700000000);

      // Re-run hits import_sources fast path as skipped_duplicate
      const rerun = runImport({
        source: 'agentmemory',
        dry_run: false,
        raw: {
          memories: [
            {
              id: 'legacy_am_42',
              type: 'lesson',
              title: 'Legacy Note',
              content: 'Different content',
            },
          ],
        },
      });
      expect(rerun.imported).toBe(0);
      expect(rerun.skipped_duplicate).toBe(1);
    });

    it('rejects conflicting and invalid explicit scopes (Rule 4) and coerces numeric IDs', () => {
      const amRes = normalizeAgentMemory({
        memories: [
          {
            id: 'conflict_global',
            scope: 'global',
            project: 'acme',
            content: 'Global with project conflict',
          },
          {
            id: 'conflict_unknown',
            scope: 'unknown',
            project: 'acme',
            content: 'Unknown with project conflict',
          },
          {
            id: 'invalid_scope',
            scope: 'workspace',
            content: 'Invalid scope value',
          },
          {
            id: 'proj_no_id',
            scope: 'project',
            content: 'Project scope missing project_id',
          },
        ],
      });
      expect(amRes.notes).toHaveLength(0);
      expect(amRes.malformed).toHaveLength(4);
      expect(amRes.malformed.every((m) => m.reason === 'schema_invalid')).toBe(true);

      const genRes = normalizeGenericRecords([
        { id: 12345, text: 'Numeric ID export' },
      ]);
      expect(genRes.notes).toHaveLength(1);
      expect(genRes.notes[0].source_id).toBe('12345');
    });

    it('detects untitled legacy AgentMemory notes by raw id + matching content (Finding #2)', () => {
      const db = getDb();
      db.prepare(`
        INSERT INTO notes (id, scope, project_id, type, title, content, created_at, updated_at)
        VALUES ('legacy_untitled_1', 'unknown', NULL, 'fact', 'Untitled Note', 'Body of legacy untitled note', 1700000000, 1700000000)
      `).run();

      const res = runImport({
        source: 'agentmemory',
        dry_run: false,
        raw: {
          memories: [
            {
              id: 'legacy_untitled_1',
              content: 'Body of legacy untitled note',
            },
          ],
        },
      });

      expect(res.imported).toBe(0);
      expect(res.skipped_legacy).toBe(1);
      expect((db.prepare('SELECT COUNT(*) as c FROM notes').get() as { c: number }).c).toBe(1);
      const note = db.prepare('SELECT title, updated_at FROM notes WHERE id = ?').get('legacy_untitled_1') as any;
      expect(note.title).toBe('Untitled Note');
      expect(note.updated_at).toBe(1700000000);
    });

    it('matches dry_run validation parity, excludes failed records from scope counts, and avoids dead-lettering DB errors (Finding #3)', () => {
      const db = getDb();
      const badRecords = [
        {
          source_id: 'bad_type_1',
          type: 'not_a_real_type' as any,
          title: 'Bad type',
          content: 'Has invalid type',
          scope: 'project' as const,
          project_id: 'acme',
        },
        {
          source_id: 'bad_author_1',
          type: 'fact' as const,
          author_kind: 'robot' as any,
          title: 'Bad author kind',
          content: 'Has invalid author_kind',
          scope: 'global' as const,
        },
      ];

      const preview = runImport({
        source: 'generic',
        dry_run: true,
        records: badRecords,
      });
      expect(preview.would_import).toBe(0);
      expect(preview.failed).toBe(2);
      expect(preview.project_scoped).toBe(0);
      expect(preview.global_scoped).toBe(0);

      const applied = runImport({
        source: 'generic',
        dry_run: false,
        records: badRecords,
      });
      expect(applied.imported).toBe(0);
      expect(applied.failed).toBe(2);
      expect(applied.project_scoped).toBe(0);
      expect(applied.global_scoped).toBe(0);
      const dlCount = (db.prepare("SELECT COUNT(*) as c FROM dead_letters WHERE source = 'import'").get() as { c: number }).c;
      expect(dlCount).toBe(2);

      // Non-malformed operational errors must surface and NOT be dead-lettered
      const spy = jest.spyOn(noteStore, 'createNote').mockImplementationOnce(() => {
        const err = new Error('SQLITE_BUSY: database is locked');
        (err as any).code = 'SQLITE_BUSY';
        throw err;
      });
      try {
        expect(() =>
          runImport({
            source: 'generic',
            dry_run: false,
            records: [
              {
                source_id: 'busy_1',
                type: 'fact',
                title: 'Busy test',
                content: 'Should throw without dead-lettering',
              },
            ],
          })
        ).toThrow('SQLITE_BUSY');
        const dlAfter = (db.prepare("SELECT COUNT(*) as c FROM dead_letters WHERE source = 'import'").get() as { c: number }).c;
        expect(dlAfter).toBe(2);
      } finally {
        spy.mockRestore();
      }
    });

    it('imports MCP memory.json entities and entity_edges idempotently on double-run (Finding #1)', () => {
      const db = getDb();
      const mcpPayload = {
        entities: [
          { name: 'Gateway', entityType: 'service', observations: ['Handles TLS termination'] },
          { name: 'Auth', entityType: 'service', observations: ['Issues HMAC session cookies'] },
        ],
        relations: [{ from: 'Gateway', to: 'Auth', relationType: 'forwards_to' }],
      };

      const first = runImport({
        source: 'mcp-memory-json',
        dry_run: false,
        default_scope: 'project',
        default_project: 'acme/platform',
        raw: mcpPayload,
      });

      expect(first.imported).toBe(2);
      expect(first.entities_imported).toBe(2);
      expect(first.edges_imported).toBe(1);

      const entityCount = (db.prepare('SELECT COUNT(*) as c FROM entities').get() as { c: number }).c;
      const edgeCount = (db.prepare('SELECT COUNT(*) as c FROM entity_edges').get() as { c: number }).c;
      expect(entityCount).toBe(2);
      expect(edgeCount).toBe(1);

      const second = runImport({
        source: 'mcp-memory-json',
        dry_run: false,
        default_scope: 'project',
        default_project: 'acme/platform',
        raw: mcpPayload,
      });
      expect(second.imported).toBe(0);
      expect(second.skipped_duplicate).toBe(2);
      expect(second.entities_imported).toBe(0);
      expect(second.edges_imported).toBe(0);
      expect((db.prepare('SELECT COUNT(*) as c FROM entities').get() as { c: number }).c).toBe(2);
      expect((db.prepare('SELECT COUNT(*) as c FROM entity_edges').get() as { c: number }).c).toBe(1);
    });

    it('isolates supersedes to same source and same (scope, project_id) and handles non-string supersedes', () => {
      const db = getDb();
      // Curated note in project 'alpha'
      db.prepare(`
        INSERT INTO notes (id, scope, project_id, type, title, content, is_latest, created_at, updated_at)
        VALUES ('curated_alpha_1', 'project', 'alpha', 'architecture', 'Alpha Design', 'Do not retire me', 1, 1700000000, 1700000000)
      `).run();

      // 1. Generic import with raw supersedes pointing to curated_alpha_1 MUST NOT retire it
      const genRes = runImport({
        source: 'generic',
        dry_run: false,
        default_scope: 'project',
        default_project: 'alpha',
        records: [
          {
            source_id: 'g_sup_1',
            type: 'fact',
            title: 'Attempted generic supersede',
            content: 'Should not retire curated note',
            supersedes: 'curated_alpha_1',
          },
          {
            source_id: 'g_nonstring_sup',
            type: 'fact',
            title: 'Non-string supersedes',
            content: 'Should not throw TypeError',
            supersedes: 123 as any,
          },
        ],
      });
      expect(genRes.imported).toBe(2);
      expect((db.prepare('SELECT is_latest FROM notes WHERE id = ?').get('curated_alpha_1') as any).is_latest).toBe(1);

      // 2. Cross-project AgentMemory import MUST NOT retire curated_alpha_1
      runImport({
        source: 'agentmemory',
        dry_run: false,
        default_scope: 'project',
        default_project: 'beta',
        records: [
          {
            source_id: 'am_cross_1',
            type: 'fact',
            title: 'Cross-project supersede',
            content: 'In beta, must not retire alpha',
            supersedes: 'curated_alpha_1',
          },
        ],
      });
      expect((db.prepare('SELECT is_latest FROM notes WHERE id = ?').get('curated_alpha_1') as any).is_latest).toBe(1);

      // 3. Same-source (agentmemory) + same-scope/project DOES resolve
      runImport({
        source: 'agentmemory',
        dry_run: false,
        default_scope: 'project',
        default_project: 'alpha',
        records: [
          {
            source_id: 'am_same_1',
            type: 'architecture',
            title: 'Alpha Design v2',
            content: 'Supersedes alpha legacy note',
            supersedes: 'curated_alpha_1',
          },
        ],
      });
      expect((db.prepare('SELECT is_latest FROM notes WHERE id = ?').get('curated_alpha_1') as any).is_latest).toBe(0);
    });
  });

  describe('HTTP endpoints, legacy wrapper, host detection, and dashboard CSRF', () => {
    it('validates source before fetching source_url and blocks cloud metadata hosts (incl. IPv4-mapped IPv6, fe80::/10, and DNS)', async () => {
      expect(() => validateSourceUrl('http://169.254.169.254/latest/meta-data/')).toThrow(/Blocked/);
      expect(() => validateSourceUrl('http://metadata.google.internal/computeMetadata/v1/')).toThrow(/Blocked/);
      expect(() => validateSourceUrl('http://[::ffff:169.254.169.254]/latest/meta-data/')).toThrow(/Blocked/);
      expect(() => validateSourceUrl('http://[fe81::1]/')).toThrow(/Blocked/);
      expect(() => validateSourceUrl('http://127.0.0.1:3113/memories')).not.toThrow();

      // DNS resolution check blocks hostnames resolving to link-local/metadata IPs
      const lookupSpy = jest
        .spyOn(dns.promises, 'lookup')
        .mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }] as any);
      try {
        await expect(
          resolveAndValidateSourceUrl('http://evil-metadata.example/data.json')
        ).rejects.toThrow(/Blocked/);
      } finally {
        lookupSpy.mockRestore();
      }

      const badSource = await request(app)
        .post('/maintenance/import')
        .set('Authorization', `Bearer ${testApiKey}`)
        .send({
          source: 'invalid-source',
          source_url: 'http://169.254.169.254/latest/meta-data/',
        });
      expect(badSource.status).toBe(400);
      expect(badSource.body.error.code).toBe('SCHEMA_INVALID');
    });

    it('runs neuralbrain import preview | run end-to-end over HTTP with --api-url, --map, --scope, --project, and --batch-size (Finding #6)', async () => {
      const tmpFile = path.join(os.tmpdir(), `nb6-cli-${process.pid}-${Date.now()}.jsonl`);
      fs.writeFileSync(
        tmpFile,
        [
          JSON.stringify({ uid: 'c1', body: 'First CLI note', tags: ['cli'] }),
          JSON.stringify({ uid: 'c2', body: 'Second CLI note', tags: ['http'] }),
        ].join('\n'),
        'utf-8'
      );

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address() as { port: number };
      const apiUrl = `http://127.0.0.1:${addr.port}`;
      process.env.BRAIN_API_KEY = testApiKey;

      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        // preview (dry-run)
        await cmdImport([
          'preview',
          '--source', 'generic',
          '--file', tmpFile,
          '--api-url', apiUrl,
          '--map', 'id=uid,content=body,concepts=tags',
          '--scope', 'project',
          '--project', 'acme/cli-test',
          '--batch-size', '1',
          '--json',
        ]);
        const previewJson = JSON.parse(logSpy.mock.calls.at(-1)?.[0] ?? '{}');
        expect(previewJson.dry_run).toBe(true);
        expect(previewJson.would_import).toBe(2);
        expect(previewJson.imported).toBe(0);
        expect(previewJson.project_scoped).toBe(2);

        // run WITHOUT --yes stays dry-run
        await cmdImport([
          'run',
          '--source', 'generic',
          '--file', tmpFile,
          '--api-url', apiUrl,
          '--map', 'id=uid,content=body,concepts=tags',
          '--scope', 'project',
          '--project', 'acme/cli-test',
          '--batch-size', '1',
          '--json',
        ]);
        const dryRunJson = JSON.parse(logSpy.mock.calls.at(-1)?.[0] ?? '{}');
        expect(dryRunJson.dry_run).toBe(true);
        expect(dryRunJson.imported).toBe(0);

        // run WITH --yes applies in 2 chunks
        await cmdImport([
          'run',
          '--source', 'generic',
          '--file', tmpFile,
          '--api-url', apiUrl,
          '--map', 'id=uid,content=body,concepts=tags',
          '--scope', 'project',
          '--project', 'acme/cli-test',
          '--batch-size', '1',
          '--yes',
          '--json',
        ]);
        const appliedJson = JSON.parse(logSpy.mock.calls.at(-1)?.[0] ?? '{}');
        expect(appliedJson.dry_run).toBe(false);
        expect(appliedJson.imported).toBe(2);
        expect(appliedJson.project_scoped).toBe(2);
        expect((getDb().prepare('SELECT COUNT(*) as c FROM notes').get() as { c: number }).c).toBe(2);
      } finally {
        logSpy.mockRestore();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      }
    });
    it('POST /maintenance/import defaults to dry_run and writes on dry_run: false', async () => {
      const preview = await request(app)
        .post('/maintenance/import')
        .set('Authorization', `Bearer ${testApiKey}`)
        .send({
          source: 'generic',
          raw: [{ id: 'g1', text: 'Imported over HTTP' }],
        });

      expect(preview.status).toBe(200);
      expect(preview.body.dry_run).toBe(true);
      expect(preview.body.would_import).toBe(1);
      expect(preview.body.imported).toBe(0);

      const applied = await request(app)
        .post('/maintenance/import')
        .set('Authorization', `Bearer ${testApiKey}`)
        .send({
          source: 'generic',
          dry_run: false,
          default_scope: 'global',
          raw: [{ id: 'g1', text: 'Imported over HTTP' }],
        });

      expect(applied.status).toBe(200);
      expect(applied.body.dry_run).toBe(false);
      expect(applied.body.imported).toBe(1);
      expect(applied.body.global_scoped).toBe(1);
    });

    it('POST /dashboard/api/migrate enforces CSRF and aliases POST /maintenance/import', async () => {
      const csrfBlocked = await request(app)
        .post('/dashboard/api/migrate')
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('Origin', 'https://evil.example')
        .set('Host', 'localhost:3000')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send('source=agentmemory');
      expect(csrfBlocked.status).toBe(403);

      const preview = await request(app)
        .post('/dashboard/api/migrate')
        .set('Authorization', `Bearer ${testApiKey}`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({
          source: 'generic',
          raw: [{ id: 'd1', text: 'Dashboard import preview' }],
        });
      expect(preview.status).toBe(200);
      expect(preview.body.dry_run).toBe(true);
      expect(preview.body.would_import).toBe(1);
      expect(preview.body.totalRead).toBe(1);
    });

    it('migrateAgentMemoryNotes delegates over HTTP without direct DB writes', async () => {
      const tmpSnapshot = path.join(os.tmpdir(), `nb6-am-${process.pid}-${Date.now()}.json`);
      fs.writeFileSync(
        tmpSnapshot,
        JSON.stringify({
          memories: [
            { id: 'wrap_1', type: 'lesson', title: 'Wrapper test', content: 'Works over HTTP' },
          ],
        }),
        'utf-8'
      );

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address() as { port: number };
      const apiUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const dry = await migrateAgentMemoryNotes({
          snapshotPath: tmpSnapshot,
          snapshotOnly: true,
          apiUrl,
          apiKey: testApiKey,
          apply: false,
        });
        expect(dry.dry_run).toBe(true);
        expect(dry.would_import).toBe(1);
        expect(dry.imported).toBe(0);

        const applied = await migrateAgentMemoryNotes({
          snapshotPath: tmpSnapshot,
          snapshotOnly: true,
          apiUrl,
          apiKey: testApiKey,
          apply: true,
        });
        expect(applied.dry_run).toBe(false);
        expect(applied.imported).toBe(1);
        expect(applied.totalRead).toBe(1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (fs.existsSync(tmpSnapshot)) fs.unlinkSync(tmpSnapshot);
      }
    });

    it('detectHostMemorySources finds host files without touching the database', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb6-detect-'));
      const mcpPath = path.join(tmpDir, 'memory.json');
      fs.writeFileSync(
        mcpPath,
        JSON.stringify({ entities: [{ name: 'Test', entityType: 'demo', observations: ['hi'] }], relations: [] }),
        'utf-8'
      );
      try {
        const found = await detectHostMemorySources({
          cwd: tmpDir,
          homeDir: tmpDir,
          skipLiveProbe: true,
        });
        expect(found.some((s) => s.source === 'mcp-memory-json' && s.location === mcpPath)).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
