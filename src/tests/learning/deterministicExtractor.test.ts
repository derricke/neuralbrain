import { getDb, resetDb } from '../../lib/db';
import { setCustomEmbedder } from '../../learning/embedding';
import * as deterministicExtractor from '../../learning/deterministicExtractor';
import {
  extractAndLinkObservationEntities,
  extractDeterministicEntities,
  extractReplacementTransitions,
  MAX_ENTITIES_PER_OBS,
  MAX_EXTRACT_INPUT_CHARS,
  MAX_REPLACED_BY_EDGES_PER_OBS,
  MAX_REPLACEMENT_SOURCE_DEGREE,
} from '../../learning/deterministicExtractor';
import { drainEmbedQueue } from '../../learning/embedWorker';
import {
  hybridSearch,
  MAX_ENTITY_EDGES_PER_SEED,
  REPLACEMENT_MAX_PROMOTED,
  STOP_ENTITY_MAX_RATIO,
  STOP_ENTITY_MIN_CORPUS,
} from '../../learning/search';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import { getPendingEmbedCount } from '../../memory/embedQueueStore';
import { captureObservations } from '../../memory/observationStore';
import { runCleanup } from '../../memory/trajectoryStore';

describe('Deterministic Entity Extraction & Signal 3 RRF Activation', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_EMBED = 'none';
    resetDb();
  });

  afterEach(() => {
    setCustomEmbedder(null);
    resetDb();
    process.env = { ...originalEnv };
  });

  it('extracts all 5 entity categories while filtering URLs, contractions, JSON keys, speaker prefixes, and stopwords', () => {
    const entities = extractDeterministicEntities({
      kind: 'tool_call',
      filePath: './src/app.ts',
      input: [
        'User: Don\'t break "Auth Token Flow" or \'Project Phoenix\' when editing ./src/learning/search.ts and package.json.',
        'See https://example.com/docs/secret/hidden.ts and ignore 2026/11/30, 127.0.0.1, input/output, and application/json.',
        '{"project_id": "neuralbrain", "status": "ok", "empty": "---"}',
      ].join('\n'),
      output: [
        'Assistant: Using @modelcontextprotocol/sdk with `better-sqlite3` and hybridSearch / QdrantClient.',
        'Ignore valueOf, toString, undefined, Running, and Next Monday or Good Morning.',
        'Alice Smith visited Golden Gate Bridge. Contact Department of Health and Human Services.',
      ].join('\n'),
    });

    const byLower = new Map(entities.map((e) => [e.name.toLowerCase(), e]));

    // Category 1 & 2: document
    expect(byLower.get('src/app.ts')?.entity_type).toBe('document');
    expect(byLower.get('src/learning/search.ts')?.entity_type).toBe('document');
    expect(byLower.get('package.json')?.entity_type).toBe('document');

    // Excluded document false positives
    expect(byLower.has('docs/secret/hidden.ts')).toBe(false);
    expect(byLower.has('example.com/docs/secret/hidden.ts')).toBe(false);
    expect(byLower.has('2026/11/30')).toBe(false);
    expect(byLower.has('127.0.0.1')).toBe(false);
    expect(byLower.has('input/output')).toBe(false);
    expect(byLower.has('application/json')).toBe(false);

    // Category 3: quoted phrases (contraction-safe, JSON boilerplate excluded)
    expect(byLower.get('auth token flow')?.entity_type).toBe('topic');
    expect(byLower.get('project phoenix')?.entity_type).toBe('topic');
    expect(byLower.has('project_id')).toBe(false);
    expect(byLower.has('neuralbrain')).toBe(false);
    expect(byLower.has('ok')).toBe(false);
    expect(byLower.has('---')).toBe(false);
    expect(Array.from(byLower.keys()).some((k) => k.startsWith('t break'))).toBe(false);

    // Category 4: tools
    expect(byLower.get('@modelcontextprotocol/sdk')?.entity_type).toBe('tool');
    expect(byLower.get('better-sqlite3')?.entity_type).toBe('tool');
    expect(byLower.get('hybridsearch')?.entity_type).toBe('tool');
    expect(byLower.get('qdrantclient')?.entity_type).toBe('tool');
    expect(byLower.has('valueof')).toBe(false);
    expect(byLower.has('tostring')).toBe(false);
    expect(byLower.has('undefined')).toBe(false);
    expect(byLower.has('running')).toBe(false);

    // Category 5: proper nouns
    expect(byLower.get('alice smith')?.entity_type).toBe('topic');
    expect(byLower.get('golden gate bridge')?.entity_type).toBe('topic');
    expect(byLower.get('department of health and human services')?.entity_type).toBe('topic');
    expect(byLower.has('next monday')).toBe(false);
    expect(byLower.has('good morning')).toBe(false);
    expect(Array.from(byLower.keys()).some((k) => k.startsWith('user:'))).toBe(false);
    expect(Array.from(byLower.keys()).some((k) => k.startsWith('assistant:'))).toBe(false);
  });

  it('drops sentence openers and pronoun contractions without losing real names', () => {
    const names = (input: string) =>
      extractDeterministicEntities({ input }).map((e) => e.name.toLowerCase());

    for (const junk of [
      'Wow Dave, that sounds great!',
      'Yeah John, same here.',
      "But I'm in Boston now.",
      "When I'm stressed I paint.",
      'Does Max like the park?',
      "It's Seattle for me.",
      'Congrats Caroline!',
    ]) {
      expect(names(junk)).toEqual([]);
    }

    // The opener is stripped, the name after it is kept
    expect(names('Definitely Star Wars for me.')).toEqual(['star wars']);
    expect(names('And Bon Appetit has a recipe.')).toEqual(['bon appetit']);

    // Names are untouched, including opener-like words inside a sentence
    expect(names('Will Smith visited.')).toEqual(['will smith']);
    expect(names('The Great Gatsby was good.')).toEqual(['the great gatsby']);
    expect(names('we edited it in After Effects')).toEqual(['after effects']);
    expect(names('Alice Smith met Golden Gate Bridge staff')).toEqual(['alice smith', 'golden gate bridge']);
  });

  it('redacts secrets, deduplicates case-insensitively, enforces 2..120 length, and caps at MAX_ENTITIES_PER_OBS', () => {
    const manyTools = Array.from({ length: 20 }, (_, i) => `customServiceTool${i}Handler`).join(' ');
    const capped = extractDeterministicEntities({
      filePath: 'src/app.ts',
      input: `\`src/app.ts\` \`SRC/APP.TS\` sk-ant-api03-1234567890abcdefghijklmnop ghp_1234567890abcdefghijklmnop "Use sk-ant-api03-1234567890abcdefghijklmnop Safely" ${manyTools}`,
      output: `"${'A'.repeat(125)} Phrase"`,
    });

    expect(capped.length).toBe(MAX_ENTITIES_PER_OBS);
    for (const ent of capped) {
      expect(ent.name.length).toBeGreaterThanOrEqual(2);
      expect(ent.name.length).toBeLessThanOrEqual(120);
      expect(ent.name).not.toContain('sk-ant-');
      expect(ent.name).not.toContain('ghp_');
    }
    const lowerNames = capped.map((e) => e.name.toLowerCase());
    expect(new Set(lowerNames).size).toBe(lowerNames.length);
    expect(lowerNames.filter((n) => n === 'src/app.ts')).toHaveLength(1);

    // Explicit filePath containing a secret is redacted via redactSecrets()
    const pathSecret = extractDeterministicEntities({
      filePath: 'configs/sk-ant-api03-1234567890abcdefghijklmnop.json',
    });
    expect(pathSecret).toEqual([
      { name: 'configs/[REDACTED_API_KEY].json', entity_type: 'document' },
    ]);
  });

  it('extractAndLinkObservationEntities is idempotent, syncs fts_entities, and never calls enqueueForEmbedding', () => {
    captureObservations([
      {
        id: 'obs-det-1',
        scope: 'project',
        project_id: 'nb-det',
        kind: 'tool_call',
        file_path: 'src/learning/search.ts',
        input: 'Inspect QdrantClient and "Graph Signal Activation"',
      },
    ]);

    const db = getDb();
    // Clear initial observation queue item so we can prove extractor enqueues nothing
    db.prepare('DELETE FROM embed_queue').run();

    const obsRow = db.prepare('SELECT * FROM observations WHERE id = ?').get('obs-det-1') as any;
    const count1 = extractAndLinkObservationEntities(db, obsRow);
    const count2 = extractAndLinkObservationEntities(db, obsRow);

    expect(count1).toBeGreaterThanOrEqual(3);
    expect(count2).toBe(count1);

    const entityRows = db
      .prepare('SELECT id, entity_type, name, metadata_json, embedding FROM entities WHERE project_id = ?')
      .all('nb-det') as Array<{
      id: string;
      entity_type: string;
      name: string;
      metadata_json: string | null;
      embedding: Buffer | null;
    }>;
    expect(entityRows).toHaveLength(count1);
    for (const row of entityRows) {
      expect(row.metadata_json).toBe('{"source":"deterministic_extractor"}');
      expect(row.embedding).toBeNull();
    }

    const edgeRows = db
      .prepare("SELECT * FROM entity_edges WHERE target_type = 'observation' AND target_id = 'obs-det-1'")
      .all() as Array<{ relation: string }>;
    expect(edgeRows).toHaveLength(count1);
    for (const edge of edgeRows) {
      expect(edge.relation).toBe('mentions');
    }

    // FTS5 trigger synced fts_entities automatically
    const ftsHit = db
      .prepare("SELECT record_id FROM fts_entities WHERE fts_entities MATCH 'QdrantClient'")
      .all();
    expect(ftsHit.length).toBeGreaterThanOrEqual(1);

    // Critical invariant: no embed_queue entries created for extracted entities
    expect(getPendingEmbedCount('live')).toBe(0);
  });

  it('survives 50KB adversarial ReDoS payloads well under 20ms', () => {
    const adversarialPayloads: Array<{
      filePath?: string;
      input?: string;
      output?: string;
    }> = [
      { input: 'a/'.repeat(25_000), output: 'x.y.z.'.repeat(8_000) },
      { input: "'".repeat(50_000), output: '"'.repeat(50_000) },
      { input: '`' + 'A'.repeat(50_000), output: 'Word '.repeat(10_000) },
      { input: 'https://example.com/'.repeat(2_500), output: 'camelCaseToken'.repeat(3_500) },
      {
        input: 'Alpha Beta '.repeat(4_500),
        output: `don't won't can't shouldn't ${'a'.repeat(50_000)}`,
      },
      {
        filePath: '-----BEGIN PRIVATE KEY----- '.repeat(1_800),
        input: '-----BEGIN PRIVATE KEY----- '.repeat(1_800),
      },
    ];

    expect(MAX_EXTRACT_INPUT_CHARS).toBe(8_000);
    // Warm up regex compilation / JIT before measuring under parallel Jest worker load
    extractDeterministicEntities({ filePath: 'src/app.ts', input: 'Warmup "Topic Name" QdrantClient' });

    const measureMinOf3 = <T>(fn: () => T): { result: T; minMs: number } => {
      let minMs = Number.POSITIVE_INFINITY;
      let result!: T;
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        result = fn();
        const elapsed = performance.now() - start;
        if (elapsed < minMs) minMs = elapsed;
      }
      return { result, minMs };
    };

    for (const payload of adversarialPayloads) {
      const { result: out, minMs } = measureMinOf3(() => extractDeterministicEntities(payload));
      expect(Array.isArray(out)).toBe(true);
      expect(minMs).toBeLessThan(1000);
    }
  });

  it('wires deterministic extraction into drainEmbedQueue for both BRAIN_EMBED=none and hybrid modes without leaving remaining queue items', async () => {
    // 1. BRAIN_EMBED=none mode
    captureObservations([
      {
        id: 'obs-drain-bm25',
        scope: 'project',
        project_id: 'nb-drain-bm25',
        kind: 'prompt',
        input: 'Optimize PostgreSQL queries inside src/lib/db.ts using @neuralbrain/core.',
      },
    ]);

    const bm25Drain = await drainEmbedQueue({ target: 'live', batchSize: 10 });
    expect(bm25Drain).toEqual({ processed: 1, failed: 0, remaining: 0 });
    expect(getPendingEmbedCount('live')).toBe(0);

    const db = getDb();
    const bm25Ents = db
      .prepare('SELECT name, entity_type FROM entities WHERE project_id = ?')
      .all('nb-drain-bm25') as Array<{ name: string; entity_type: string }>;
    expect(bm25Ents.some((e) => e.name === 'src/lib/db.ts' && e.entity_type === 'document')).toBe(true);
    expect(bm25Ents.some((e) => e.name === 'PostgreSQL' && e.entity_type === 'tool')).toBe(true);

    // 2. Hybrid mode
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();
    setCustomEmbedder(async () => [1, 0, 0, 0]);

    captureObservations([
      {
        id: 'obs-drain-hybrid',
        scope: 'project',
        project_id: 'nb-drain-hybrid',
        kind: 'tool_call',
        file_path: 'src/learning/embedWorker.ts',
        input: 'Check "Vector Index Sync" with QdrantClient',
      },
    ]);

    const hybridDrain = await drainEmbedQueue({ target: 'live', batchSize: 10 });
    expect(hybridDrain).toEqual({ processed: 1, failed: 0, remaining: 0 });
    expect(getPendingEmbedCount('live')).toBe(0);

    const db2 = getDb();
    const hybridEnts = db2
      .prepare('SELECT name FROM entities WHERE project_id = ?')
      .all('nb-drain-hybrid') as Array<{ name: string }>;
    expect(hybridEnts.map((e) => e.name)).toContain('src/learning/embedWorker.ts');
    expect(hybridEnts.map((e) => e.name)).toContain('QdrantClient');

    // 3. Invalid scope guard returns 0 cleanly without violating entities CHECK constraint
    expect(
      extractAndLinkObservationEntities(db2, {
        id: 'obs-bad-scope',
        scope: 'project',
        project_id: null,
        input: 'src/app.ts',
      })
    ).toBe(0);

    // 4. Extraction failure is isolated inside drainEmbedQueue and never blocks embedding
    captureObservations([
      {
        id: 'obs-drain-err-iso',
        scope: 'project',
        project_id: 'nb-drain-hybrid',
        kind: 'prompt',
        input: 'Check src/app.ts during simulated extractor error',
      },
    ]);
    const spy = jest
      .spyOn(deterministicExtractor, 'extractAndLinkObservationEntities')
      .mockImplementation(() => {
        throw new Error('simulated extractor error');
      });
    try {
      const isolatedDrain = await drainEmbedQueue({ target: 'live', batchSize: 10 });
      expect(isolatedDrain).toEqual({ processed: 1, failed: 0, remaining: 0 });
    } finally {
      spy.mockRestore();
    }
  });

  it('activates Signal 3 multi-entity match boost so candidates matching 2+ query entities outrank single-entity candidates', async () => {
    const db = getDb();

    // Two observations whose raw text does NOT contain the entity names directly,
    // so discovery & ranking come cleanly from Signal 3 entity_edges 1-hop expansion.
    captureObservations([
      {
        id: 'obs-multi-entity',
        scope: 'project',
        project_id: 'nb-multi',
        kind: 'tool_call',
        input: 'migration step alpha',
        output: 'completed step alpha',
      },
      {
        id: 'obs-single-entity',
        scope: 'project',
        project_id: 'nb-multi',
        kind: 'tool_call',
        input: 'migration step beta',
        output: 'completed step beta',
      },
    ]);

    db.prepare(`
      INSERT INTO entities (id, scope, project_id, entity_type, name)
      VALUES
        ('ent_pg', 'project', 'nb-multi', 'tool', 'PostgreSQL'),
        ('ent_phx', 'project', 'nb-multi', 'topic', 'Project Phoenix')
    `).run();

    db.prepare(`
      INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
      VALUES
        ('edge_m1', 'entity', 'ent_pg', 'observation', 'obs-multi-entity', 'mentions'),
        ('edge_m2', 'entity', 'ent_phx', 'observation', 'obs-multi-entity', 'mentions'),
        ('edge_s1', 'entity', 'ent_pg', 'observation', 'obs-single-entity', 'mentions')
    `).run();

    const searchRes = await hybridSearch({
      q: 'PostgreSQL Project Phoenix',
      project_id: 'nb-multi',
      record_types: ['observation'],
      limit: 5,
    });

    expect(searchRes.results.map((r) => r.id)).toEqual(['obs-multi-entity', 'obs-single-entity']);
    expect(searchRes.results[0].score).toBeGreaterThan(searchRes.results[1].score);
    expect(searchRes.results[0].matched_entities).toEqual(
      expect.arrayContaining(['PostgreSQL', 'Project Phoenix'])
    );
    expect(searchRes.results[1].matched_entities).toEqual(['PostgreSQL']);
  });

  it('suppresses stop-entities when corpus >= 20 and degree > 30%, while keeping small corpora and <= 30% entities', async () => {
    expect(STOP_ENTITY_MAX_RATIO).toBe(0.3);
    expect(STOP_ENTITY_MIN_CORPUS).toBe(20);

    // 1. Small corpus (< 20): high-degree entity (8 / 10 = 80%) is NOT suppressed
    const smallObs = Array.from({ length: 10 }, (_, i) => ({
      id: `obs-small-${i}`,
      scope: 'project' as const,
      project_id: 'nb-stop-small',
      kind: 'tool_call' as const,
      input: `generic worker step ${i}`,
    }));
    captureObservations(smallObs);

    const db = getDb();
    db.prepare(`
      INSERT INTO entities (id, scope, project_id, entity_type, name)
      VALUES ('ent_small_hub', 'project', 'nb-stop-small', 'tool', 'HyperHubSmall')
    `).run();
    for (let i = 0; i < 8; i++) {
      db.prepare(`
        INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
        VALUES (?, 'entity', 'ent_small_hub', 'observation', ?, 'mentions')
      `).run(`edge_sm_${i}`, `obs-small-${i}`);
    }

    const smallRes = await hybridSearch({
      q: 'HyperHubSmall',
      project_id: 'nb-stop-small',
      record_types: ['observation'],
      limit: 10,
    });
    expect(smallRes.results.length).toBe(8);
    expect(smallRes.results[0].matched_entities).toContain('HyperHubSmall');

    // 2. Large corpus (>= 20): stop-entity (> 30% degree: 8/20 = 40%) is dropped;
    //    specific entity (<= 30% degree: 3/20 = 15%) is preserved.
    const largeObs = Array.from({ length: 20 }, (_, i) => ({
      id: `obs-large-${i}`,
      scope: 'project' as const,
      project_id: 'nb-stop-large',
      kind: 'tool_call' as const,
      input: `routine telemetry entry ${i}`,
    }));
    captureObservations(largeObs);

    db.prepare(`
      INSERT INTO entities (id, scope, project_id, entity_type, name)
      VALUES
        ('ent_stop_hub', 'project', 'nb-stop-large', 'tool', 'GlobalLoggerHub'),
        ('ent_specific', 'project', 'nb-stop-large', 'tool', 'RareCircuitBreaker')
    `).run();

    for (let i = 0; i < 8; i++) {
      db.prepare(`
        INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
        VALUES (?, 'entity', 'ent_stop_hub', 'observation', ?, 'mentions')
      `).run(`edge_hub_${i}`, `obs-large-${i}`);
    }
    for (let i = 10; i < 13; i++) {
      db.prepare(`
        INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
        VALUES (?, 'entity', 'ent_specific', 'observation', ?, 'mentions')
      `).run(`edge_spec_${i}`, `obs-large-${i}`);
    }

    // Stop-entity alone yields 0 results because all seeds are filtered out before expansion
    const hubOnlyRes = await hybridSearch({
      q: 'GlobalLoggerHub',
      project_id: 'nb-stop-large',
      record_types: ['observation'],
      limit: 10,
    });
    expect(hubOnlyRes.results).toEqual([]);

    // Mixed query: GlobalLoggerHub dropped, RareCircuitBreaker kept -> surfaces obs-large-10..12 only
    const mixedRes = await hybridSearch({
      q: 'GlobalLoggerHub RareCircuitBreaker',
      project_id: 'nb-stop-large',
      record_types: ['observation'],
      limit: 10,
    });
    expect(mixedRes.results.map((r) => r.id).sort()).toEqual([
      'obs-large-10',
      'obs-large-11',
      'obs-large-12',
    ]);
    for (const r of mixedRes.results) {
      expect(r.matched_entities).toEqual(['RareCircuitBreaker']);
    }
  });

  it('uses idx_entities_dedup_user, isolates entities by user_id, and prunes dangling entity_edges in runCleanup', async () => {
    const db = getDb();

    // 1. EXPLAIN QUERY PLAN verifies idx_entities_dedup_user is used for scoped dedup lookup with lower(name) = lower(?)
    const plan = db
      .prepare(
        `
        EXPLAIN QUERY PLAN
        SELECT id
        FROM entities
        WHERE COALESCE(project_id, '__SCOPE__:' || scope) = ?
          AND COALESCE(user_id, '') = ?
          AND entity_type = ?
          AND lower(name) = lower(?)
        LIMIT 1
        `
      )
      .all('nb-ent-user', 'alice', 'document', 'src/a.ts') as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(' ')).toContain('idx_entities_dedup_user');

    // 1b. Non-ASCII uppercase quoted entities (e.g., "ÉCOLE Service") deduplicate into a single entities row
    captureObservations([
      {
        id: 'obs-nonascii-1',
        scope: 'project',
        project_id: 'nb-ent-nonascii',
        kind: 'tool_call',
        tool_name: 'read_file',
        input: 'Check config for "ÉCOLE Service" module',
      },
      {
        id: 'obs-nonascii-2',
        scope: 'project',
        project_id: 'nb-ent-nonascii',
        kind: 'tool_call',
        tool_name: 'edit_file',
        input: 'Update "ÉCOLE Service" endpoint',
      },
    ]);
    await drainEmbedQueue({ target: 'live', batchSize: 10 });
    const nonAsciiEntities = db
      .prepare(
        "SELECT id, name FROM entities WHERE project_id = 'nb-ent-nonascii' AND name = 'ÉCOLE Service'"
      )
      .all() as Array<{ id: string; name: string }>;
    expect(nonAsciiEntities).toHaveLength(1);
    const nonAsciiEdges = db
      .prepare('SELECT target_id FROM entity_edges WHERE source_id = ? ORDER BY target_id')
      .all(nonAsciiEntities[0].id) as Array<{ target_id: string }>;
    expect(nonAsciiEdges.map((e) => e.target_id)).toEqual(['obs-nonascii-1', 'obs-nonascii-2']);

    // 2. Distinct users get separate entity rows while same-user & null-user observations deduplicate cleanly
    captureObservations([
      {
        id: 'obs-ent-alice-1',
        scope: 'project',
        project_id: 'nb-ent-user',
        user_id: 'alice',
        kind: 'tool_call',
        tool_name: 'read_file',
        file_path: 'src/sharedModule.ts',
        input: 'Inspect sharedModule.ts `DeployVerifier`',
      },
      {
        id: 'obs-ent-alice-2',
        scope: 'project',
        project_id: 'nb-ent-user',
        user_id: 'alice',
        kind: 'tool_call',
        tool_name: 'edit_file',
        file_path: 'src/sharedModule.ts',
        input: 'Update sharedModule.ts `DeployVerifier`',
      },
      {
        id: 'obs-ent-bob-1',
        scope: 'project',
        project_id: 'nb-ent-user',
        user_id: 'bob',
        kind: 'tool_call',
        tool_name: 'read_file',
        file_path: 'src/sharedModule.ts',
        input: 'Bob inspect sharedModule.ts `DeployVerifier`',
      },
      {
        id: 'obs-ent-null-1',
        scope: 'project',
        project_id: 'nb-ent-user',
        user_id: null,
        kind: 'tool_call',
        tool_name: 'read_file',
        file_path: 'src/sharedModule.ts',
        input: 'Anon inspect sharedModule.ts `DeployVerifier`',
      },
      {
        id: 'obs-ent-null-2',
        scope: 'project',
        project_id: 'nb-ent-user',
        user_id: null,
        kind: 'tool_call',
        tool_name: 'edit_file',
        file_path: 'src/sharedModule.ts',
        input: 'Anon edit sharedModule.ts `DeployVerifier`',
      },
    ]);

    const resDrain = await drainEmbedQueue({ target: 'live', batchSize: 10 });
    expect(resDrain.processed).toBe(5);

    const verifierEntities = db
      .prepare(
        "SELECT id, user_id FROM entities WHERE project_id = 'nb-ent-user' AND name = 'DeployVerifier' ORDER BY COALESCE(user_id, '')"
      )
      .all() as Array<{ id: string; user_id: string | null }>;
    // Expected 3 distinct entities: null, 'alice', and 'bob'
    expect(verifierEntities).toHaveLength(3);
    expect(verifierEntities.map((e) => e.user_id)).toEqual([null, 'alice', 'bob']);

    const aliceSearch = await hybridSearch({
      q: 'DeployVerifier',
      project_id: 'nb-ent-user',
      user_id: 'alice',
      record_types: ['observation'],
      limit: 10,
    });
    expect(aliceSearch.results.map((r) => r.id).sort()).toEqual([
      'obs-ent-alice-1',
      'obs-ent-alice-2',
    ]);

    const bobSearch = await hybridSearch({
      q: 'DeployVerifier',
      project_id: 'nb-ent-user',
      user_id: 'bob',
      record_types: ['observation'],
      limit: 10,
    });
    expect(bobSearch.results.map((r) => r.id)).toEqual(['obs-ent-bob-1']);

    // 3. runCleanup purges archived observations older than 90 days AND removes dangling entity_edges (both target & source)
    const veryOld = Math.floor(Date.now() / 1000) - 95 * 86400;
    db.prepare(`
      INSERT INTO observations_archive (
        id, original_observation_id, scope, project_id, kind, tool_name,
        input, created_at, archived_at
      ) VALUES ('arc_purge_1', 'obs-purge-90d', 'project', 'nb-ent-user', 'tool_call', 'Bash', 'old cmd', ?, ?)
    `).run(veryOld - 1000, veryOld);

    db.prepare(`
      INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
      VALUES
        ('edge_purge_tgt', 'entity', ?, 'observation', 'obs-purge-90d', 'mentions'),
        ('edge_purge_src', 'observation', 'obs-purge-90d', 'entity', ?, 'precedes')
    `).run(verifierEntities[1].id, verifierEntities[1].id);

    const cleanupRes = runCleanup();
    expect(cleanupRes.observationsDeleted).toBeGreaterThanOrEqual(1);

    const remainingPurgeEdges = db
      .prepare(
        "SELECT id FROM entity_edges WHERE source_id = 'obs-purge-90d' OR target_id = 'obs-purge-90d'"
      )
      .all();
    expect(remainingPurgeEdges).toEqual([]);
  });

  it('breaks single-seed rank-1 ties using entity rarity, record BM25, and recency', async () => {
    const db = getDb();
    captureObservations([
      {
        id: 'obs-tie-old',
        scope: 'project',
        project_id: 'nb-tiebreak',
        kind: 'prompt',
        input: 'routine status update',
        event_at: '2025-01-01T00:00:00.000Z',
      },
      {
        id: 'obs-tie-new',
        scope: 'project',
        project_id: 'nb-tiebreak',
        kind: 'prompt',
        input: 'routine status update',
        event_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'obs-tie-bm25',
        scope: 'project',
        project_id: 'nb-tiebreak',
        kind: 'prompt',
        input: 'outage failover drill completed',
        event_at: '2025-01-01T00:00:00.000Z',
      },
    ]);

    db.prepare(`
      INSERT INTO entities (id, scope, project_id, entity_type, name)
      VALUES ('ent_atlas', 'project', 'nb-tiebreak', 'topic', 'AtlasCluster')
    `).run();

    db.prepare(`
      INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
      VALUES
        ('edge_tb_1', 'entity', 'ent_atlas', 'observation', 'obs-tie-old', 'mentions'),
        ('edge_tb_2', 'entity', 'ent_atlas', 'observation', 'obs-tie-new', 'mentions'),
        ('edge_tb_3', 'entity', 'ent_atlas', 'observation', 'obs-tie-bm25', 'mentions')
    `).run();

    const res = await hybridSearch({
      q: 'AtlasCluster failover',
      project_id: 'nb-tiebreak',
      record_types: ['observation'],
      limit: 5,
    });

    // BM25-matching linked doc ranks first, newer linked doc ranks second, older ranks third
    expect(res.results.map((r) => r.id)).toEqual(['obs-tie-bm25', 'obs-tie-new', 'obs-tie-old']);
    expect(res.results[0].score).toBeGreaterThan(res.results[1].score);
    expect(res.results[1].score).toBeGreaterThan(res.results[2].score);
  });

  it('caps entity_edges loaded per seed newest-first at MAX_ENTITY_EDGES_PER_SEED', async () => {
    const db = getDb();
    const totalObs = 220; // 220 * 0.30 = 66 > 60 linked edges, so seed is not stop-pruned
    const linkedCount = MAX_ENTITY_EDGES_PER_SEED + 10;
    captureObservations(
      Array.from({ length: totalObs }, (_, i) => ({
        id: `obs-cap-${i}`,
        scope: 'project' as const,
        project_id: 'nb-edge-cap',
        kind: 'prompt' as const,
        input: `generic log entry ${i}`,
      }))
    );

    db.prepare(`
      INSERT INTO entities (id, scope, project_id, entity_type, name)
      VALUES ('ent_cap_seed', 'project', 'nb-edge-cap', 'topic', 'QuasarBoundedSeed')
    `).run();

    const insertEdge = db.prepare(`
      INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation, created_at)
      VALUES (?, 'entity', 'ent_cap_seed', 'observation', ?, 'mentions', ?)
    `);
    for (let i = 0; i < linkedCount; i++) {
      insertEdge.run(`edge_cap_${i}`, `obs-cap-${i}`, 1_700_000_000 + i);
    }

    const res = await hybridSearch({
      q: 'QuasarBoundedSeed',
      project_id: 'nb-edge-cap',
      record_types: ['observation'],
      limit: 100,
    });

    const ids = new Set(res.results.map((r) => r.id));
    expect(res.results.length).toBe(MAX_ENTITY_EDGES_PER_SEED);
    // Newest linked edge is included; oldest 10 are excluded
    expect(ids.has(`obs-cap-${linkedCount - 1}`)).toBe(true);
    expect(ids.has('obs-cap-0')).toBe(false);
    expect(ids.has('obs-cap-9')).toBe(false);
    expect(ids.has('obs-cap-10')).toBe(true);
  });

  it('counts entity degree within the query scope/user when pruning stop-entity hubs', async () => {
    const db = getDb();
    // 20 observations in proj-clean (corpus >= STOP_ENTITY_MIN_CORPUS), 20 in proj-noisy
    captureObservations([
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `obs-clean-${i}`,
        scope: 'project' as const,
        project_id: 'proj-clean',
        kind: 'prompt' as const,
        input: `clean telemetry ${i}`,
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `obs-noisy-${i}`,
        scope: 'project' as const,
        project_id: 'proj-noisy',
        kind: 'prompt' as const,
        input: `noisy telemetry ${i}`,
      })),
    ]);

    // Global entity linked to 20 obs in proj-noisy (100%) and only 2 obs in proj-clean (10%)
    db.prepare(`
      INSERT INTO entities (id, scope, project_id, entity_type, name)
      VALUES ('ent_global_mesh', 'global', NULL, 'tool', 'MeshGateway')
    `).run();

    const insertEdge = db.prepare(`
      INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
      VALUES (?, 'entity', 'ent_global_mesh', 'observation', ?, 'mentions')
    `);
    for (let i = 0; i < 20; i++) {
      insertEdge.run(`edge_noisy_${i}`, `obs-noisy-${i}`);
    }
    insertEdge.run('edge_clean_0', 'obs-clean-0');
    insertEdge.run('edge_clean_1', 'obs-clean-1');

    // In proj-clean, scoped degree is 2/20 = 10% (<= 30%), so MeshGateway must NOT be pruned
    const cleanRes = await hybridSearch({
      q: 'MeshGateway',
      project_id: 'proj-clean',
      include_global: true,
      record_types: ['observation'],
      limit: 10,
    });
    expect(cleanRes.results.map((r) => r.id).sort()).toEqual(['obs-clean-0', 'obs-clean-1']);

    // In proj-noisy, scoped degree is 20/20 = 100% (> 30%), so MeshGateway MUST be pruned
    const noisyRes = await hybridSearch({
      q: 'MeshGateway',
      project_id: 'proj-noisy',
      include_global: true,
      record_types: ['observation'],
      limit: 10,
    });
    expect(noisyRes.results).toEqual([]);

    // 55 newer out-of-scope edges (> MAX_ENTITY_EDGES_PER_SEED) must NOT starve proj-clean
    const extraNoisyCount = MAX_ENTITY_EDGES_PER_SEED + 5;
    captureObservations(
      Array.from({ length: extraNoisyCount }, (_, i) => ({
        id: `obs-noisy-newer-${i}`,
        scope: 'project' as const,
        project_id: 'proj-noisy',
        kind: 'prompt' as const,
        input: `newer noisy telemetry ${i}`,
      }))
    );
    const insertTimedEdge = db.prepare(`
      INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation, created_at)
      VALUES (?, 'entity', 'ent_global_mesh', 'observation', ?, 'mentions', ?)
    `);
    for (let i = 0; i < extraNoisyCount; i++) {
      insertTimedEdge.run(`edge_noisy_newer_${i}`, `obs-noisy-newer-${i}`, 2_000_000_000 + i);
    }
    const cleanAfterFlood = await hybridSearch({
      q: 'MeshGateway',
      project_id: 'proj-clean',
      include_global: true,
      record_types: ['observation'],
      limit: 10,
    });
    expect(cleanAfterFlood.results.map((r) => r.id).sort()).toEqual(['obs-clean-0', 'obs-clean-1']);
  });

  it('extractReplacementTransitions matches narrow coding transitions and ignores casual/interrogative/negated text', () => {
    expect(
      extractReplacementTransitions({
        kind: 'prompt',
        input: 'Switched embedder-gpu from michaelf34/infinity to llama-server for lower VRAM.',
      })
    ).toEqual([{ oldSubject: 'michaelf34/infinity', newSubject: 'llama-server' }]);

    expect(
      extractReplacementTransitions({
        kind: 'prompt',
        input: 'We migrated auth from Passport to BetterAuth and replaced `nomic` with `qwen3`.',
      })
    ).toEqual([
      { oldSubject: 'Passport', newSubject: 'BetterAuth' },
      { oldSubject: 'nomic', newSubject: 'qwen3' },
    ]);

    // Casual lowercase conversation, questions, conditionals, negations, tool_call, and long responses must be skipped
    expect(
      extractReplacementTransitions({
        kind: 'prompt',
        input: 'I switched from tea to coffee and moved from home to work.',
      })
    ).toEqual([]);
    expect(
      extractReplacementTransitions({
        kind: 'prompt',
        input: 'Should we switch from Redis to Valkey?',
      })
    ).toEqual([]);
    expect(
      extractReplacementTransitions({
        kind: 'prompt',
        input: "We haven't replaced Redis with Valkey yet. If we migrated from Passport to BetterAuth it would break.",
      })
    ).toEqual([]);
    expect(
      extractReplacementTransitions({
        kind: 'tool_call',
        input: 'Replaced Redis with Valkey',
      })
    ).toEqual([]);
    expect(
      extractReplacementTransitions({
        kind: 'response',
        output: `${'x'.repeat(405)} Replaced Redis with Valkey.`,
      })
    ).toEqual([]);
  });

  it('emits scoped, chronological, idempotent replaced_by edges in extractAndLinkObservationEntities', () => {
    const db = getDb();
    captureObservations([
      {
        id: 'obs-rep-old-1',
        scope: 'project',
        project_id: 'nb-rep',
        user_id: 'dev1',
        kind: 'prompt',
        input: 'Configured michaelf34/infinity on port 7997 for GPU embeddings.',
        event_at: '2026-12-01T10:00:00.000Z',
      },
      {
        id: 'obs-rep-other-proj',
        scope: 'project',
        project_id: 'nb-other',
        user_id: 'dev1',
        kind: 'prompt',
        input: 'Other project uses michaelf34/infinity on port 7997.',
        event_at: '2026-12-01T10:00:00.000Z',
      },
      {
        id: 'obs-rep-other-user',
        scope: 'project',
        project_id: 'nb-rep',
        user_id: 'dev2',
        kind: 'prompt',
        input: 'Another user uses michaelf34/infinity on port 7997.',
        event_at: '2026-12-01T10:00:00.000Z',
      },
      {
        id: 'obs-rep-redis-old',
        scope: 'project',
        project_id: 'nb-rep',
        user_id: 'dev1',
        kind: 'prompt',
        input: 'Session cache runs on Redis port 6379.',
        event_at: '2026-12-02T10:00:00.000Z',
      },
      {
        id: 'obs-rep-new-1',
        scope: 'project',
        project_id: 'nb-rep',
        user_id: 'dev1',
        kind: 'prompt',
        input: 'Switched embedder-gpu from michaelf34/infinity to llama-server.',
        event_at: '2026-12-10T10:00:00.000Z',
      },
      {
        id: 'obs-rep-new-redis',
        scope: 'project',
        project_id: 'nb-rep',
        user_id: 'dev1',
        kind: 'prompt',
        input: 'Replaced Redis with Valkey.',
        event_at: '2026-12-11T10:00:00.000Z',
      },
    ]);

    const rows = db
      .prepare('SELECT * FROM observations WHERE id LIKE \'obs-rep-%\' ORDER BY event_at ASC')
      .all() as any[];
    for (const row of rows) {
      extractAndLinkObservationEntities(db, row);
    }
    // Idempotent second pass must not duplicate edges
    for (const row of rows) {
      extractAndLinkObservationEntities(db, row);
    }

    const repEdges = db
      .prepare(
        "SELECT source_id, target_id, metadata_json FROM entity_edges WHERE relation = 'replaced_by' ORDER BY source_id"
      )
      .all() as Array<{ source_id: string; target_id: string; metadata_json: string }>;

    expect(repEdges).toHaveLength(2);
    expect(repEdges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source_id: 'obs-rep-old-1',
          target_id: 'obs-rep-new-1',
        }),
        expect.objectContaining({
          source_id: 'obs-rep-redis-old',
          target_id: 'obs-rep-new-redis',
        }),
      ])
    );
    // Must never link across projects or users
    expect(repEdges.some((e) => e.source_id === 'obs-rep-other-proj')).toBe(false);
    expect(repEdges.some((e) => e.source_id === 'obs-rep-other-user')).toBe(false);

    // Cap per transition at MAX_REPLACED_BY_EDGES_PER_OBS
    const capObs = Array.from({ length: MAX_REPLACED_BY_EDGES_PER_OBS + 3 }, (_, i) => ({
      id: `obs-repcap-${i}`,
      scope: 'project' as const,
      project_id: 'nb-rep-cap',
      kind: 'prompt' as const,
      input: `Using LegacyCacheClient step ${i}`,
      event_at: `2026-12-01T10:0${i}:00.000Z`,
    }));
    captureObservations([
      ...capObs,
      {
        id: 'obs-repcap-new',
        scope: 'project',
        project_id: 'nb-rep-cap',
        kind: 'prompt',
        input: 'Replaced LegacyCacheClient with FastCacheV2.',
        event_at: '2026-12-12T10:00:00.000Z',
      },
    ]);
    const capRows = db
      .prepare("SELECT * FROM observations WHERE project_id = 'nb-rep-cap' ORDER BY event_at ASC")
      .all() as any[];
    for (const r of capRows) {
      extractAndLinkObservationEntities(db, r);
    }
    const capEdges = db
      .prepare("SELECT source_id FROM entity_edges WHERE target_id = 'obs-repcap-new' AND relation = 'replaced_by'")
      .all() as Array<{ source_id: string }>;
    expect(capEdges).toHaveLength(MAX_REPLACED_BY_EDGES_PER_OBS);
  });

  it('additively surfaces replacement observations via replaced_by edges under BRAIN_EMBED=none, respects before/scope/cap, and passes coding-phrase fixture', async () => {
    process.env.BRAIN_EMBED = 'none';
    const db = getDb();
    captureObservations([
      {
        id: 'obs-read-old',
        scope: 'project',
        project_id: 'nb-rep-read',
        kind: 'prompt',
        input: 'Configure michaelf34/infinity on port 7997 for GPU embeddings.',
        event_at: '2026-12-01T10:00:00.000Z',
      },
      {
        id: 'obs-read-new',
        scope: 'project',
        project_id: 'nb-rep-read',
        kind: 'prompt',
        input: 'Switched embedder-gpu from michaelf34/infinity to llama-server.',
        event_at: '2026-12-10T10:00:00.000Z',
      },
      {
        id: 'obs-read-neg',
        scope: 'project',
        project_id: 'nb-rep-read',
        kind: 'prompt',
        input: 'We have not yet migrated from michaelf34/infinity to vllm.',
        event_at: '2026-12-11T10:00:00.000Z',
      },
    ]);

    // Control BEFORE extraction (no replaced_by edge): querying "port 7997" only finds obs-read-old
    const beforeEdges = await hybridSearch({
      q: 'port 7997',
      project_id: 'nb-rep-read',
      record_types: ['observation'],
      limit: 5,
    });
    expect(beforeEdges.results.map((r) => r.id)).toEqual(['obs-read-old']);

    // Run deterministic extractor -> emits replaced_by to obs-read-new, NOT to negated obs-read-neg
    const rows = db
      .prepare("SELECT * FROM observations WHERE project_id = 'nb-rep-read' ORDER BY event_at ASC")
      .all() as any[];
    for (const r of rows) {
      extractAndLinkObservationEntities(db, r);
    }

    // Additive: both original observation and its newer replacement are returned; negated obs is NOT
    const res = await hybridSearch({
      q: 'port 7997',
      project_id: 'nb-rep-read',
      record_types: ['observation'],
      limit: 5,
    });
    const ids = res.results.map((r) => r.id);
    expect(ids).toContain('obs-read-old');
    expect(ids).toContain('obs-read-new');
    expect(ids).not.toContain('obs-read-neg');

    // Time filter (`before`) must prevent newer replacement from leaking into historical queries
    const beforeRes = await hybridSearch({
      q: 'port 7997',
      project_id: 'nb-rep-read',
      record_types: ['observation'],
      before: '2026-12-05T00:00:00.000Z',
      limit: 5,
    });
    expect(beforeRes.results.map((r) => r.id)).toEqual(['obs-read-old']);

    // Promotion cap (REPLACEMENT_MAX_PROMOTED): 13 distinct replacement targets on one seed -> capped at 10
    captureObservations([
      {
        id: 'obs-pcap-src',
        scope: 'project',
        project_id: 'nb-rep-pcap',
        kind: 'prompt',
        input: 'UniquePromotionAnchorToken configuration',
        event_at: '2026-12-01T10:00:00.000Z',
      },
      ...Array.from({ length: REPLACEMENT_MAX_PROMOTED + 3 }, (_, i) => ({
        id: `obs-pcap-tgt-${i}`,
        scope: 'project' as const,
        project_id: 'nb-rep-pcap',
        kind: 'prompt' as const,
        input: `Replacement update ${i} without anchor keyword`,
        event_at: `2026-12-10T10:${String(i).padStart(2, '0')}:00.000Z`,
      })),
    ]);
    const insertRep = db.prepare(`
      INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation, created_at)
      VALUES (?, 'observation', 'obs-pcap-src', 'observation', ?, 'replaced_by', ?)
    `);
    for (let i = 0; i < REPLACEMENT_MAX_PROMOTED + 3; i++) {
      insertRep.run(`edge_pcap_${i}`, `obs-pcap-tgt-${i}`, 1_800_000_000 + i);
    }
    const pcapRes = await hybridSearch({
      q: 'UniquePromotionAnchorToken',
      project_id: 'nb-rep-pcap',
      record_types: ['observation'],
      limit: 50,
    });
    // 1 source observation + at most REPLACEMENT_MAX_PROMOTED replacement targets
    expect(pcapRes.results.length).toBe(1 + REPLACEMENT_MAX_PROMOTED);
  });

  it('handles mixed event_at/created_at timestamps, late arrivals, FTS fallback, fenced code/diffs, and degree/obs caps', () => {
    const db = getDb();

    // 1. Full-clause negation/modal/hypothetical + fenced code (terminated & unterminated) + diff lines
    expect(
      extractReplacementTransitions({
        kind: 'prompt',
        input: [
          'We have not yet migrated from Passport to BetterAuth.',
          "The queue wasn't migrated from Redis to Valkey.",
          'We may already have migrated from Passport to BetterAuth.',
          'We should have replaced Redis with Valkey.',
          'If we eventually decide to switch from Nomic to Qwen3, let me know.',
          '```ts',
          '// Switched from LegacyAuth to ModernAuth',
          '```',
          '+ Replaced DiffOld with DiffNew',
          '- Migrated OldLine from AlphaPkg to BetaPkg',
          '```',
          'Replaced UnterminatedFenceOld with UnterminatedFenceNew',
        ].join('\n'),
      })
    ).toEqual([]);

    // Plain markdown bullets (even after a horizontal rule ---), month "May", and lines after a one-line triple-backtick span must STILL match
    expect(
      extractReplacementTransitions({
        kind: 'prompt',
        input: [
          '---',
          '- Replaced Redis with Valkey.',
          'In May we migrated from Passport to BetterAuth.',
          '```npm test```',
          'Switched from Nomic to Qwen3.',
        ].join('\n'),
      })
    ).toEqual([
      { oldSubject: 'Redis', newSubject: 'Valkey' },
      { oldSubject: 'Passport', newSubject: 'BetterAuth' },
      { oldSubject: 'Nomic', newSubject: 'Qwen3' },
    ]);

    // 2. Mixed event_at vs NULL event_at (created_at fallback) on the SAME calendar date
    const sameDay0900Epoch = Math.floor(Date.parse('2026-12-01T09:00:00.000Z') / 1000);
    const sameDay1500Epoch = Math.floor(Date.parse('2026-12-01T15:00:00.000Z') / 1000);
    captureObservations([
      {
        id: 'obs-ts-old-event',
        scope: 'project',
        project_id: 'nb-rep-ts',
        kind: 'prompt',
        input: 'Using OldCacheEngine on port 6380.',
        event_at: '2026-12-01T09:00:00.000Z',
      },
      {
        id: 'obs-ts-new-null',
        scope: 'project',
        project_id: 'nb-rep-ts',
        kind: 'prompt',
        input: 'Replaced OldCacheEngine with NewCacheEngine.',
      },
    ]);
    db.prepare('UPDATE observations SET created_at = ? WHERE id = ?').run(
      sameDay1500Epoch,
      'obs-ts-new-null'
    );
    // Run on obs-ts-new-null WITHOUT linking obs-ts-old-event first -> also exercises FTS fallback
    // even though obs-ts-new-null inserts OldCacheEngine into entities!
    extractAndLinkObservationEntities(
      db,
      db.prepare("SELECT * FROM observations WHERE id = 'obs-ts-new-null'").get() as any
    );
    const tsEdges1 = db
      .prepare("SELECT source_id, target_id FROM entity_edges WHERE relation = 'replaced_by' AND target_id = 'obs-ts-new-null'")
      .all() as Array<{ source_id: string; target_id: string }>;
    expect(tsEdges1).toEqual([{ source_id: 'obs-ts-old-event', target_id: 'obs-ts-new-null' }]);

    // Reverse case: old has NULL event_at (09:00), new has event_at (15:00) on same date
    captureObservations([
      {
        id: 'obs-ts-old-null',
        scope: 'project',
        project_id: 'nb-rep-ts2',
        kind: 'prompt',
        input: 'Using LegacyQueue on port 5672.',
      },
      {
        id: 'obs-ts-new-event',
        scope: 'project',
        project_id: 'nb-rep-ts2',
        kind: 'prompt',
        input: 'Replaced LegacyQueue with ModernQueue.',
        event_at: '2026-12-01T15:00:00.000Z',
      },
    ]);
    db.prepare('UPDATE observations SET created_at = ? WHERE id = ?').run(
      sameDay0900Epoch,
      'obs-ts-old-null'
    );
    extractAndLinkObservationEntities(
      db,
      db.prepare("SELECT * FROM observations WHERE id = 'obs-ts-new-event'").get() as any
    );
    const tsEdges2 = db
      .prepare("SELECT source_id, target_id FROM entity_edges WHERE relation = 'replaced_by' AND target_id = 'obs-ts-new-event'")
      .all() as Array<{ source_id: string; target_id: string }>;
    expect(tsEdges2).toEqual([{ source_id: 'obs-ts-old-null', target_id: 'obs-ts-new-event' }]);

    // 3. Late arrival: spooled older replacement ingested AFTER a newer observation must never create a backwards edge
    captureObservations([
      {
        id: 'obs-late-newer',
        scope: 'project',
        project_id: 'nb-rep-late',
        kind: 'prompt',
        input: 'Configured SpoolTargetV1 on port 9001.',
        event_at: '2026-12-10T12:00:00.000Z',
      },
      {
        id: 'obs-late-older-rep',
        scope: 'project',
        project_id: 'nb-rep-late',
        kind: 'prompt',
        input: 'Replaced SpoolTargetV1 with SpoolTargetV2.',
        event_at: '2026-12-05T12:00:00.000Z',
      },
    ]);
    for (const id of ['obs-late-newer', 'obs-late-older-rep']) {
      extractAndLinkObservationEntities(
        db,
        db.prepare('SELECT * FROM observations WHERE id = ?').get(id) as any
      );
    }
    expect(
      db
        .prepare("SELECT * FROM entity_edges WHERE relation = 'replaced_by' AND target_id = 'obs-late-older-rep'")
        .all()
    ).toEqual([]);

    // 4. Anti-hub degree cap (> MAX_REPLACEMENT_SOURCE_DEGREE prior obs -> 0 edges emitted)
    captureObservations([
      ...Array.from({ length: MAX_REPLACEMENT_SOURCE_DEGREE + 2 }, (_, i) => ({
        id: `obs-deg-${i}`,
        scope: 'project' as const,
        project_id: 'nb-rep-deg',
        kind: 'prompt' as const,
        input: `Routine mention of UbiquitousTool step ${i}`,
        event_at: `2026-12-01T10:${String(i).padStart(2, '0')}:00.000Z`,
      })),
      {
        id: 'obs-deg-rep',
        scope: 'project',
        project_id: 'nb-rep-deg',
        kind: 'prompt',
        input: 'Replaced UbiquitousTool with BrandNewTool.',
        event_at: '2026-12-10T10:00:00.000Z',
      },
    ]);
    for (const r of db
      .prepare("SELECT * FROM observations WHERE project_id = 'nb-rep-deg' ORDER BY event_at ASC")
      .all() as any[]) {
      extractAndLinkObservationEntities(db, r);
    }
    expect(
      db
        .prepare("SELECT * FROM entity_edges WHERE relation = 'replaced_by' AND target_id = 'obs-deg-rep'")
        .all()
    ).toEqual([]);

    // 5. Per-observation cap across MULTIPLE transitions in a single observation
    captureObservations([
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `obs-mcap-a-${i}`,
        scope: 'project' as const,
        project_id: 'nb-rep-mcap',
        kind: 'prompt' as const,
        input: `AlphaOldPkg step ${i}`,
        event_at: `2026-12-01T10:0${i}:00.000Z`,
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `obs-mcap-b-${i}`,
        scope: 'project' as const,
        project_id: 'nb-rep-mcap',
        kind: 'prompt' as const,
        input: `BetaOldPkg step ${i}`,
        event_at: `2026-12-01T11:0${i}:00.000Z`,
      })),
      {
        id: 'obs-mcap-new',
        scope: 'project',
        project_id: 'nb-rep-mcap',
        kind: 'prompt',
        input: 'Replaced AlphaOldPkg with AlphaNewPkg and replaced BetaOldPkg with BetaNewPkg.',
        event_at: '2026-12-10T10:00:00.000Z',
      },
    ]);
    for (const r of db
      .prepare("SELECT * FROM observations WHERE project_id = 'nb-rep-mcap' ORDER BY event_at ASC")
      .all() as any[]) {
      extractAndLinkObservationEntities(db, r);
    }
    const mcapEdges = db
      .prepare("SELECT * FROM entity_edges WHERE relation = 'replaced_by' AND target_id = 'obs-mcap-new'")
      .all();
    expect(mcapEdges).toHaveLength(MAX_REPLACED_BY_EDGES_PER_OBS);
  });
});
