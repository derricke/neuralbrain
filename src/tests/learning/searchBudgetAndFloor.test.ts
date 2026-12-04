import http from 'http';
import type { AddressInfo } from 'net';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import request from 'supertest';
import { createApp } from '../../app';
import { getDb, resetDb } from '../../lib/db';
import { serializeEmbedding, setCustomEmbedder } from '../../learning/embedding';
import { estimateSearchItemTokens, hybridSearch } from '../../learning/search';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import type { SearchResultItem } from '../../learning/types';
import { createBrainMcpHandlers, createBrainMcpServer } from '../../mcp/server';
import { createNote } from '../../memory/noteStore';
import { captureObservations } from '../../memory/observationStore';
import { createDirectBrainMcpHandlers } from '../../routes/mcp';

describe('Relevance Score Floor & Token-Budgeted Retrieval', () => {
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

  it('estimateSearchItemTokens computes Math.max(1, ceil(chars / 4)) across all 6 model types', () => {
    const obsSnippetItem: SearchResultItem = {
      id: 'obs-1',
      record_type: 'observation',
      score: 1,
      snippet: 'a'.repeat(41),
      record: { input: 'x'.repeat(10), output: 'y'.repeat(10), condensed_text: 'z'.repeat(8) },
    };
    // 41 (snippet) + 21 (input + '\n' + output) + 8 (condensed_text) = 70 chars -> ceil(70 / 4) = 18
    expect(estimateSearchItemTokens(obsSnippetItem)).toBe(18);

    const obsIoFallbackItem: SearchResultItem = {
      id: 'obs-2',
      record_type: 'observation',
      score: 1,
      record: { input: 'a'.repeat(20), output: 'b'.repeat(20) },
    };
    // 20 + '\n' (1) + 20 = 41 chars -> ceil(41 / 4) = 11
    expect(estimateSearchItemTokens(obsIoFallbackItem)).toBe(11);

    const obsRawLargeItem: SearchResultItem = {
      id: 'obs-3',
      record_type: 'observation',
      score: 1,
      snippet: 'short',
      record: { input: 'a'.repeat(400), output: null },
    };
    // 5 ('short') + 400 = 405 chars -> ceil(405 / 4) = 102
    expect(estimateSearchItemTokens(obsRawLargeItem)).toBe(102);

    const noteItem: SearchResultItem = {
      id: 'note-1',
      record_type: 'note',
      score: 1,
      record: { title: 'abcd', content: 'efghijkl' },
    };
    // 4 + 1 + 8 = 13 chars -> 4 tokens
    expect(estimateSearchItemTokens(noteItem)).toBe(4);

    const trajItem: SearchResultItem = {
      id: 'traj-1',
      record_type: 'trajectory',
      score: 1,
      record: { description: '12345678', result: '9012' },
    };
    // 8 + 1 + 4 = 13 chars -> 4 tokens
    expect(estimateSearchItemTokens(trajItem)).toBe(4);

    const summaryItem: SearchResultItem = {
      id: 'sum-1',
      record_type: 'summary',
      score: 1,
      record: {},
      claims: [
        { id: 'c1', text: 'first claim!', ordinal: 0 },
        { id: 'c2', text: 'second claim', ordinal: 1 },
      ],
    };
    // 12 + 1 + 12 = 25 chars -> 7 tokens
    expect(estimateSearchItemTokens(summaryItem)).toBe(7);

    const summaryWithSourcesItem: SearchResultItem = {
      ...summaryItem,
      sources: [
        {
          record_id: 'obs-src-1',
          record_type: 'observation',
          title: 'read_file: a.ts',
          preview: 'read a.ts',
        },
      ],
    };
    // 25 (claims) + 15 (title) + 9 (preview) + 9 (record_id) = 58 chars -> ceil(58 / 4) = 15
    expect(estimateSearchItemTokens(summaryWithSourcesItem)).toBe(15);

    const entityItem: SearchResultItem = {
      id: 'ent-1',
      record_type: 'entity',
      score: 1,
      record: { entity_type: 'tool', name: 'SQLite', description: 'Embedded SQL DB' },
    };
    // 4 + 1 + 6 + 1 + 15 = 27 chars -> 7 tokens
    expect(estimateSearchItemTokens(entityItem)).toBe(7);

    const actionItem: SearchResultItem = {
      id: 'act-1',
      record_type: 'action',
      score: 1,
      record: { title: 'Fix', description: 'Check lock', blocked_reason: 'Waiting' },
    };
    // 3 + 1 + 10 + 1 + 7 = 22 chars -> 6 tokens
    expect(estimateSearchItemTokens(actionItem)).toBe(6);

    const emptyItem: SearchResultItem = {
      id: 'note-empty',
      record_type: 'note',
      score: 1,
      record: {},
    };
    expect(estimateSearchItemTokens(emptyItem)).toBe(1);
  });

  it('prunes below min_score, abstains when nothing qualifies, and preserves min_results only when candidates exist', async () => {
    const strong = createNote({
      scope: 'project',
      projectId: 'nb-floor',
      type: 'fact',
      title: 'Quantum router primary endpoint',
      content: 'Quantum router primary endpoint quantum router quantum router setup guide.',
    });
    const weak = createNote({
      scope: 'project',
      projectId: 'nb-floor',
      type: 'fact',
      title: 'Unrelated deployment memo',
      content: 'Includes one minor mention of router settings in staging.',
    });

    const baseline = await hybridSearch({
      q: 'quantum router primary endpoint',
      project_id: 'nb-floor',
      record_types: ['note'],
    });
    expect(baseline.mode).toBe('bm25');
    expect(baseline.results.map((r) => r.id)).toEqual([strong.id, weak.id]);
    const topScore = baseline.results[0].score;
    const lowScore = baseline.results[1].score;
    expect(topScore).toBeGreaterThan(lowScore);

    // 1. min_score between lowScore and topScore prunes weak
    const pruned = await hybridSearch({
      q: 'quantum router primary endpoint',
      project_id: 'nb-floor',
      record_types: ['note'],
      min_score: (topScore + lowScore) / 2,
    });
    expect(pruned.results.map((r) => r.id)).toEqual([strong.id]);

    // 2. min_score above topScore triggers clean abstention (results: [])
    const abstained = await hybridSearch({
      q: 'quantum router primary endpoint',
      project_id: 'nb-floor',
      record_types: ['note'],
      min_score: topScore + 1,
    });
    expect(abstained.results).toEqual([]);

    // 3. min_results overrides floor when candidates exist
    const withMinResults = await hybridSearch({
      q: 'quantum router primary endpoint',
      project_id: 'nb-floor',
      record_types: ['note'],
      min_score: topScore + 1,
      min_results: 2,
    });
    expect(withMinResults.results.map((r) => r.id)).toEqual([strong.id, weak.id]);

    // 4. min_results > limit clamps cleanly to limit
    const clampedMinResults = await hybridSearch({
      q: 'quantum router primary endpoint',
      project_id: 'nb-floor',
      record_types: ['note'],
      min_score: topScore + 1,
      min_results: 10,
      limit: 1,
    });
    expect(clampedMinResults.results.map((r) => r.id)).toEqual([strong.id]);

    // 5. When zero candidates match at all, min_results still returns []
    const zeroMatch = await hybridSearch({
      q: 'nonexistentxyztoken12345',
      project_id: 'nb-floor',
      record_types: ['note'],
      min_score: 0.5,
      min_results: 3,
      max_tokens: 500,
    });
    expect(zeroMatch.results).toEqual([]);
    expect(zeroMatch.tokens_used).toBe(0);
    expect(zeroMatch.truncated_by_budget).toBe(false);
  });

  it('applies score_cliff_ratio relative to top1_score and combines max(min_score, top1 * ratio) before max_kind_share', async () => {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();
    setCustomEmbedder(async () => [1, 0, 0, 0]);

    const top = createNote({
      scope: 'project',
      projectId: 'nb-cliff',
      type: 'architecture',
      title: 'Cache invalidation policy',
      content: 'Cache invalidation policy uses monotonic epoch counters.',
    });
    const mid = createNote({
      scope: 'project',
      projectId: 'nb-cliff',
      type: 'architecture',
      title: 'Cache invalidation checklist',
      content: 'Verify cache invalidation behavior during deploy.',
    });
    const tail = createNote({
      scope: 'project',
      projectId: 'nb-cliff',
      type: 'fact',
      title: 'Weekly standup summary',
      content: 'Discussed cache naming briefly.',
    });

    const db = getDb();
    db.prepare('UPDATE notes SET embedding = ? WHERE id = ?').run(serializeEmbedding([1, 0, 0, 0]), top.id);
    db.prepare('UPDATE notes SET embedding = ? WHERE id = ?').run(serializeEmbedding([0.9, 0.4, 0, 0]), mid.id);
    db.prepare('UPDATE notes SET embedding = ? WHERE id = ?').run(serializeEmbedding([0, 1, 0, 0]), tail.id);

    const baseline = await hybridSearch({
      q: 'cache invalidation policy',
      project_id: 'nb-cliff',
      record_types: ['note'],
    });
    expect(baseline.mode).toBe('hybrid');
    expect(baseline.results.length).toBe(3);
    const s0 = baseline.results[0].score;
    const s1 = baseline.results[1].score;
    const s2 = baseline.results[2].score;
    expect(s0).toBeGreaterThan(s1);
    expect(s1).toBeGreaterThan(s2);

    // Choose a cliff ratio halfway between s2/s0 and s1/s0 -> keeps [top, mid], drops tail
    const ratio = (s2 / s0 + s1 / s0) / 2;
    const cliffed = await hybridSearch({
      q: 'cache invalidation policy',
      project_id: 'nb-cliff',
      record_types: ['note'],
      score_cliff_ratio: ratio,
    });
    expect(cliffed.results.map((r) => r.id)).toEqual([top.id, mid.id]);

    // When min_score > top1 * ratio, min_score dominates
    const combined = await hybridSearch({
      q: 'cache invalidation policy',
      project_id: 'nb-cliff',
      record_types: ['note'],
      score_cliff_ratio: ratio,
      min_score: (s0 + s1) / 2,
    });
    expect(combined.results.map((r) => r.id)).toEqual([top.id]);

    // Verify floor pruning runs BEFORE max_kind_share backfill on observations
    process.env.BRAIN_EMBED = 'none';
    resetDb();
    captureObservations([
      {
        id: 'obs-r1',
        scope: 'project',
        project_id: 'nb-obs-floor',
        kind: 'response',
        input: 'pgbouncer config',
        output: 'pgbouncer pool_mode transaction pgbouncer max_client_conn 200 pgbouncer',
      },
      {
        id: 'obs-r2',
        scope: 'project',
        project_id: 'nb-obs-floor',
        kind: 'response',
        input: 'pgbouncer tuning',
        output: 'pgbouncer pool_mode transaction pgbouncer default_pool_size 25',
      },
      {
        id: 'obs-p1-weak',
        scope: 'project',
        project_id: 'nb-obs-floor',
        kind: 'prompt',
        input: 'unrelated memo mentioning pgbouncer once',
      },
    ]);

    const obsBase = await hybridSearch({
      q: 'pgbouncer pool_mode transaction',
      project_id: 'nb-obs-floor',
      record_types: ['observation'],
      max_kind_share: { response: 0.5 },
      limit: 4,
    });
    const weakPrompt = obsBase.results.find((r) => r.id === 'obs-p1-weak');
    const r2 = obsBase.results.find((r) => r.id === 'obs-r2');
    expect(weakPrompt).toBeDefined();
    expect(r2).toBeDefined();
    const floorAboveWeak = (r2!.score + weakPrompt!.score) / 2;

    const obsFloored = await hybridSearch({
      q: 'pgbouncer pool_mode transaction',
      project_id: 'nb-obs-floor',
      record_types: ['observation'],
      min_score: floorAboveWeak,
      max_kind_share: { response: 0.5 },
      limit: 4,
    });
    // weakPrompt was pruned by min_score before max_kind_share backfill; only the two responses remain
    expect(obsFloored.results.map((r) => r.id)).not.toContain('obs-p1-weak');
    expect(obsFloored.results.length).toBe(2);
  });

  it('greedily packs results under max_tokens, skips oversized items to fit smaller ones, and reports early returns', async () => {
    // Empty recordTypes early return with max_tokens
    const emptyTypesRes = await hybridSearch({
      q: 'anything',
      record_types: [],
      max_tokens: 250,
    });
    expect(emptyTypesRes.results).toEqual([]);
    expect(emptyTypesRes.tokens_used).toBe(0);
    expect(emptyTypesRes.truncated_by_budget).toBe(false);

    // Without max_tokens, tokens_used / truncated_by_budget are omitted
    const noBudgetSetup = createNote({
      scope: 'project',
      projectId: 'nb-budget',
      type: 'fact',
      title: 'Apollo gateway',
      content: 'Apollo gateway handles auth.',
    });
    const noBudgetRes = await hybridSearch({
      q: 'Apollo gateway',
      project_id: 'nb-budget',
      record_types: ['note'],
    });
    expect(noBudgetRes.results.map((r) => r.id)).toContain(noBudgetSetup.id);
    expect(noBudgetRes.tokens_used).toBeUndefined();
    expect(noBudgetRes.truncated_by_budget).toBeUndefined();

    resetDb();

    // Rank 1 (small): ~22 tokens; Rank 2 (oversized): ~300 tokens; Rank 3 (small): ~22 tokens
    const n1 = createNote({
      scope: 'project',
      projectId: 'nb-pack',
      type: 'fact',
      title: 'Kestrel TLS setup',
      content: 'Kestrel TLS setup guide with kestrel TLS cert details.',
    });
    const n2Large = createNote({
      scope: 'project',
      projectId: 'nb-pack',
      type: 'fact',
      title: 'Kestrel TLS verbose appendix',
      content: `Kestrel TLS verbose appendix ${'filler detail word '.repeat(75)}`,
    });
    const n3Small = createNote({
      scope: 'project',
      projectId: 'nb-pack',
      type: 'fact',
      title: 'Kestrel tip',
      content: 'Enable kestrel reload.',
    });

    const unbudgeted = await hybridSearch({
      q: 'Kestrel TLS setup',
      project_id: 'nb-pack',
      record_types: ['note'],
    });
    expect(unbudgeted.results.length).toBe(3);
    const t1 = estimateSearchItemTokens(unbudgeted.results.find((r) => r.id === n1.id)!);
    const t2 = estimateSearchItemTokens(unbudgeted.results.find((r) => r.id === n2Large.id)!);
    const t3 = estimateSearchItemTokens(unbudgeted.results.find((r) => r.id === n3Small.id)!);
    expect(t2).toBeGreaterThan(250);

    // Pick budget that fits n1 + n3Small, but NOT n1 + n2Large
    // Ensure n2Large ranks higher than n3Small in unbudgeted order
    const idx2 = unbudgeted.results.findIndex((r) => r.id === n2Large.id);
    const idx3 = unbudgeted.results.findIndex((r) => r.id === n3Small.id);
    expect(idx2).toBeLessThan(idx3);

    const budget = t1 + t3 + 2;
    expect(t1 + t2).toBeGreaterThan(budget);

    const packed = await hybridSearch({
      q: 'Kestrel TLS setup',
      project_id: 'nb-pack',
      record_types: ['note'],
      max_tokens: budget,
    });
    expect(packed.results.map((r) => r.id)).toEqual([n1.id, n3Small.id]);
    expect(packed.tokens_used).toBe(t1 + t3);
    expect(packed.tokens_used).toBeLessThanOrEqual(budget);
    expect(packed.truncated_by_budget).toBe(true);

    // Budget generous enough for all 3 -> truncated_by_budget: false
    const allFitBudget = t1 + t2 + t3 + 10;
    const allFit = await hybridSearch({
      q: 'Kestrel TLS setup',
      project_id: 'nb-pack',
      record_types: ['note'],
      max_tokens: allFitBudget,
    });
    expect(allFit.results.length).toBe(3);
    expect(allFit.tokens_used).toBe(t1 + t2 + t3);
    expect(allFit.truncated_by_budget).toBe(false);

    // Tight budget smaller than every item -> empty results, tokens_used: 0 <= 1, truncated_by_budget: true
    const tight = await hybridSearch({
      q: 'Kestrel TLS setup',
      project_id: 'nb-pack',
      record_types: ['note'],
      max_tokens: 1,
    });
    expect(tight.results).toEqual([]);
    expect(tight.tokens_used).toBe(0);
    expect(tight.tokens_used).toBeLessThanOrEqual(1);
    expect(tight.truncated_by_budget).toBe(true);
  });

  it('sanitizes non-finite and wrong-type numeric params on direct hybridSearch() calls', async () => {
    const note = createNote({
      scope: 'project',
      projectId: 'nb-sanitize',
      type: 'fact',
      title: 'Sanitization test',
      content: 'Direct hybridSearch ignores NaN, Infinity, booleans, objects, strings, and negative ranges.',
    });

    const res = await hybridSearch({
      q: 'Sanitization test',
      project_id: 'nb-sanitize',
      record_types: ['note'],
      min_score: Number.NaN,
      score_cliff_ratio: Number.POSITIVE_INFINITY,
      min_results: '3' as unknown as number,
      max_tokens: false as unknown as number,
    });
    expect(res.results.map((r) => r.id)).toEqual([note.id]);
    expect(res.tokens_used).toBeUndefined();
    expect(res.truncated_by_budget).toBeUndefined();

    const outOfRangeDirect = await hybridSearch({
      q: 'Sanitization test',
      project_id: 'nb-sanitize',
      record_types: ['note'],
      min_score: -5,
      score_cliff_ratio: 0,
      min_results: { bad: 1 } as unknown as number,
      max_tokens: 0,
    });
    expect(outOfRangeDirect.results.map((r) => r.id)).toEqual([note.id]);
    expect(outOfRangeDirect.tokens_used).toBeUndefined();

    const clampedBudgetDirect = await hybridSearch({
      q: 'Sanitization test',
      project_id: 'nb-sanitize',
      record_types: ['note'],
      max_tokens: 5_000_000,
    });
    expect(clampedBudgetDirect.results.map((r) => r.id)).toEqual([note.id]);
    expect(clampedBudgetDirect.tokens_used).toBeGreaterThan(0);
    expect(clampedBudgetDirect.truncated_by_budget).toBe(false);
  });

  it('POST /search validates min_score, score_cliff_ratio, min_results, and max_tokens with 400 SCHEMA_INVALID', async () => {
    const note = createNote({
      scope: 'project',
      projectId: 'nb-rest-val',
      type: 'fact',
      title: 'Validation note',
      content: 'Testing REST schema validation for search budget and floor parameters.',
    });

    const apiKey = 'test-budget-rest-key';
    getDb()
      .prepare('INSERT INTO api_keys (id, name, key) VALUES (?, ?, ?)')
      .run('key-budget-rest', 'budget-rest', apiKey);
    const app = createApp();

    const invalidPayloads: Array<Record<string, unknown>> = [
      { min_score: -0.01 },
      { min_score: '0.5' },
      { min_score: true },
      { min_score: null },
      { min_score: [0.1] },
      { min_score: {} },
      { score_cliff_ratio: 0 },
      { score_cliff_ratio: -0.5 },
      { score_cliff_ratio: 1.01 },
      { score_cliff_ratio: '0.5' },
      { score_cliff_ratio: null },
      { min_results: -1 },
      { min_results: 1.5 },
      { min_results: '2' },
      { min_results: false },
      { min_results: null },
      { max_tokens: 0 },
      { max_tokens: -10 },
      { max_tokens: 12.5 },
      { max_tokens: 1_000_001 },
      { max_tokens: '100' },
      { max_tokens: null },
      { max_tokens: {} },
      { include_full_record: 'true' },
      { include_full_record: 'false' },
      { include_full_record: 1 },
      { include_full_record: null },
      { include_full_record: {} },
    ];

    for (const extra of invalidPayloads) {
      const badRes = await request(app)
        .post('/search')
        .set('Authorization', `Bearer ${apiKey}`)
        .send({
          q: 'Validation note',
          project_id: 'nb-rest-val',
          record_types: ['note'],
          ...extra,
        });
      expect(badRes.status).toBe(400);
      expect(badRes.body.error?.code).toBe('SCHEMA_INVALID');
      expect(typeof badRes.body.error?.trace_id).toBe('string');
    }

    // Valid boundary values succeed with 200
    const okRes = await request(app)
      .post('/search')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({
        q: 'Validation note',
        project_id: 'nb-rest-val',
        record_types: ['note'],
        min_score: 0,
        score_cliff_ratio: 1,
        min_results: 0,
        max_tokens: 1_000_000,
      });
    expect(okRes.status).toBe(200);
    expect(okRes.body.results.map((r: any) => r.id)).toEqual([note.id]);
    expect(okRes.body.tokens_used).toBeGreaterThan(0);
    expect(okRes.body.truncated_by_budget).toBe(false);
  });

  it('maintains 100% stdio MCP, HTTP /mcp, and direct handler parity for all 4 params', async () => {
    const n1 = createNote({
      scope: 'project',
      projectId: 'nb-mcp-budget',
      type: 'fact',
      title: 'Redis sentinel failover',
      content: 'Redis sentinel failover configuration for primary replica promotion.',
    });
    const n2 = createNote({
      scope: 'project',
      projectId: 'nb-mcp-budget',
      type: 'fact',
      title: 'Redis sentinel failover verbose dump',
      content: `Redis sentinel failover ${'verbose telemetry block '.repeat(60)}`,
    });
    const n3Weak = createNote({
      scope: 'project',
      projectId: 'nb-mcp-budget',
      type: 'fact',
      title: 'Unrelated network log',
      content: 'Minor sentinel heartbeat note.',
    });

    const apiKey = 'test-mcp-budget-key';
    getDb()
      .prepare('INSERT INTO api_keys (id, name, key) VALUES (?, ?, ?)')
      .run('key-mcp-budget', 'mcp-budget', apiKey);
    const app = createApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    const port = (server.address() as AddressInfo).port;
    const apiBaseUrl = `http://127.0.0.1:${port}`;

    // Connect stdio InMemoryTransport MCP client
    const stdioMcp = createBrainMcpServer({
      apiBaseUrl,
      apiKey,
      defaultProjectId: 'nb-mcp-budget',
    });
    const [stdioClientTx, stdioServerTx] = InMemoryTransport.createLinkedPair();
    await stdioMcp.connect(stdioServerTx);
    const stdioClient = new Client({ name: 'stdio-budget-test', version: '1.0.0' });
    await stdioClient.connect(stdioClientTx);

    // Connect Streamable HTTP /mcp client
    const httpTransport = new StreamableHTTPClientTransport(new URL(`${apiBaseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
    });
    const httpClient = new Client({ name: 'http-budget-test', version: '1.0.0' });
    await httpClient.connect(httpTransport);

    try {
      const restHandlers = createBrainMcpHandlers({
        apiBaseUrl,
        apiKey,
        defaultProjectId: 'nb-mcp-budget',
      });
      const directHandlers = createDirectBrainMcpHandlers('nb-mcp-budget');

      const searchArgs = {
        q: 'Redis sentinel failover',
        project_id: 'nb-mcp-budget',
        record_types: ['note'],
        min_score: 0.01,
        score_cliff_ratio: 0.25,
        min_results: 1,
        max_tokens: 40,
        limit: 5,
      };

      const stdioRes = await stdioClient.callTool({ name: 'brain_search', arguments: searchArgs });
      const httpRes = await httpClient.callTool({ name: 'brain_search', arguments: searchArgs });
      const restHandlerRes = await restHandlers.brainSearch(searchArgs);
      const directHandlerRes = await directHandlers.brainSearch(searchArgs);

      expect(stdioRes.isError).toBeFalsy();
      expect(httpRes.isError).toBeFalsy();
      expect((restHandlerRes as any).isError).toBeUndefined();
      expect((directHandlerRes as any).isError).toBeUndefined();

      const stdioParsed = JSON.parse((stdioRes as any).content[0].text);
      const httpParsed = JSON.parse((httpRes as any).content[0].text);
      const restParsed = JSON.parse(restHandlerRes.content[0].text);
      const directParsed = JSON.parse(directHandlerRes.content[0].text);

      const omitTimings = ({ timings_ms: _timings, ...rest }: Record<string, any>) => rest;

      expect(stdioParsed.timings_ms).toBeDefined();
      expect(httpParsed.timings_ms).toBeDefined();
      expect(restParsed.timings_ms).toBeDefined();
      expect(directParsed.timings_ms).toBeDefined();

      expect(stdioParsed.results.map((r: any) => r.id)).toEqual([n1.id]);
      expect(omitTimings(stdioParsed)).toEqual(omitTimings(httpParsed));
      expect(omitTimings(stdioParsed)).toEqual(omitTimings(restParsed));
      expect(omitTimings(stdioParsed)).toEqual(omitTimings(directParsed));
      expect(stdioParsed.results.map((r: any) => r.id)).not.toContain(n2.id);
      expect(stdioParsed.results.map((r: any) => r.id)).not.toContain(n3Weak.id);
      expect(stdioParsed.tokens_used).toBeLessThanOrEqual(40);
      expect(stdioParsed.truncated_by_budget).toBe(true);

      // Verify min_results + min_score parity over stdio and HTTP /mcp
      const floorArgs = {
        q: 'Redis sentinel failover',
        project_id: 'nb-mcp-budget',
        record_types: ['note'],
        min_score: 50,
        min_results: 1,
        max_tokens: 100,
      };
      const floorStdio = JSON.parse(
        ((await stdioClient.callTool({ name: 'brain_search', arguments: floorArgs })) as any).content[0].text
      );
      const floorHttp = JSON.parse(
        ((await httpClient.callTool({ name: 'brain_search', arguments: floorArgs })) as any).content[0].text
      );
      expect(floorStdio.results.map((r: any) => r.id)).toEqual([n1.id]);
      expect(floorStdio.timings_ms).toBeDefined();
      expect(floorHttp.timings_ms).toBeDefined();
      expect(omitTimings(floorStdio)).toEqual(omitTimings(floorHttp));

      // Zod validation rejects out-of-range inputs identically over stdio and HTTP /mcp
      for (const badArgs of [
        { q: 'Redis', min_score: -0.1 },
        { q: 'Redis', score_cliff_ratio: 0 },
        { q: 'Redis', score_cliff_ratio: 1.2 },
        { q: 'Redis', min_results: -1 },
        { q: 'Redis', min_results: 1.5 },
        { q: 'Redis', max_tokens: 0 },
        { q: 'Redis', max_tokens: 1_000_001 },
        { q: 'Redis', include_full_record: 'yes' },
      ]) {
        const badStdio = await stdioClient.callTool({ name: 'brain_search', arguments: badArgs });
        const badHttp = await httpClient.callTool({ name: 'brain_search', arguments: badArgs });
        expect(badStdio.isError).toBe(true);
        expect(badHttp.isError).toBe(true);
      }

      // Observation compact default vs include_full_record parity across stdio MCP, HTTP /mcp, and direct handlers
      getDb()
        .prepare(
          `INSERT INTO observations (id, scope, project_id, kind, tool_name, input, output, condensed_text, resolved_dates_json, created_at)
           VALUES (?, 'project', 'nb-mcp-budget', 'tool_call', 'Bash', ?, ?, 'summary sentinel obs', '[{"phrase":"today"}]', ?)`
        )
        .run(
          'obs-mcp-dedup-1',
          'check parity sentinel_obs_token',
          'parity output sentinel_obs_token',
          Date.now()
        );

      const obsCompactArgs = {
        q: 'sentinel_obs_token',
        project_id: 'nb-mcp-budget',
        record_types: ['observation'],
      };
      const obsCompactStdio = JSON.parse(
        ((await stdioClient.callTool({ name: 'brain_search', arguments: obsCompactArgs })) as any).content[0].text
      );
      const obsCompactHttp = JSON.parse(
        ((await httpClient.callTool({ name: 'brain_search', arguments: obsCompactArgs })) as any).content[0].text
      );
      const obsCompactRest = JSON.parse((await restHandlers.brainSearch(obsCompactArgs)).content[0].text);
      const obsCompactDirect = JSON.parse((await directHandlers.brainSearch(obsCompactArgs)).content[0].text);

      expect(obsCompactStdio.results).toHaveLength(1);
      expect(omitTimings(obsCompactStdio)).toEqual(omitTimings(obsCompactHttp));
      expect(omitTimings(obsCompactStdio)).toEqual(omitTimings(obsCompactRest));
      expect(omitTimings(obsCompactStdio)).toEqual(omitTimings(obsCompactDirect));
      expect(obsCompactStdio.results[0].snippet).toContain('sentinel_obs_token');
      expect('input' in obsCompactStdio.results[0].record).toBe(false);
      expect('output' in obsCompactStdio.results[0].record).toBe(false);
      expect('condensed_text' in obsCompactStdio.results[0].record).toBe(false);
      expect('resolved_dates_json' in obsCompactStdio.results[0].record).toBe(false);

      const obsFullArgs = { ...obsCompactArgs, include_full_record: true };
      const obsFullStdio = JSON.parse(
        ((await stdioClient.callTool({ name: 'brain_search', arguments: obsFullArgs })) as any).content[0].text
      );
      const obsFullHttp = JSON.parse(
        ((await httpClient.callTool({ name: 'brain_search', arguments: obsFullArgs })) as any).content[0].text
      );
      const obsFullRest = JSON.parse((await restHandlers.brainSearch(obsFullArgs)).content[0].text);
      const obsFullDirect = JSON.parse((await directHandlers.brainSearch(obsFullArgs)).content[0].text);

      expect(omitTimings(obsFullStdio)).toEqual(omitTimings(obsFullHttp));
      expect(omitTimings(obsFullStdio)).toEqual(omitTimings(obsFullRest));
      expect(omitTimings(obsFullStdio)).toEqual(omitTimings(obsFullDirect));
      expect(obsFullStdio.results[0].record.input).toContain('sentinel_obs_token');
      expect(obsFullStdio.results[0].record.output).toContain('sentinel_obs_token');
      expect(obsFullStdio.results[0].record.condensed_text).toBe('summary sentinel obs');
      expect(obsFullStdio.results[0].record.resolved_dates_json).toBe('[{"phrase":"today"}]');
    } finally {
      await httpTransport.close();
      await stdioClient.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('packs summary results before attachPaginatedSummarySources and enriches surviving summaries', async () => {
    const db = getDb();
    db.prepare(`
      INSERT INTO observations (id, scope, project_id, kind, tool_name, file_path, input, failed)
      VALUES ('obs_sum_src_1', 'project', 'nb-sum-pack', 'tool_call', 'read_file', 'src/a.ts', 'read src/a.ts', 0)
    `).run();
    db.prepare(`
      INSERT INTO summaries (id, scope, project_id, kind, outcome, producer_tier, prompt_version, verified, is_latest)
      VALUES ('sum_small', 'project', 'nb-sum-pack', 'session', 'success', 'agent', 'extract-v1', 1, 1)
    `).run();
    db.prepare(`
      INSERT INTO summary_claims (id, summary_id, text, ordinal)
      VALUES ('clm_small', 'sum_small', 'Beacon pool fix applied.', 0)
    `).run();
    db.prepare(`
      INSERT INTO summary_sources (summary_id, claim_id, record_id, record_type)
      VALUES ('sum_small', 'clm_small', 'obs_sum_src_1', 'observation')
    `).run();

    db.prepare(`
      INSERT INTO summaries (id, scope, project_id, kind, outcome, producer_tier, prompt_version, verified, is_latest)
      VALUES ('sum_huge', 'project', 'nb-sum-pack', 'session', 'success', 'agent', 'extract-v1', 1, 1)
    `).run();
    db.prepare(`
      INSERT INTO summary_claims (id, summary_id, text, ordinal)
      VALUES ('clm_huge', 'sum_huge', ?, 0)
    `).run(`Beacon pool ${'verbose claim context '.repeat(40)}`);

    // sum_small claim is 24 chars + attached source (title 19 + preview 13 + record_id 13 = 45) => 69 chars = 18 tokens.
    // Source attachment runs before max_tokens packing so attached sources count toward tokens_used.
    const overSourceBudgetRes = await hybridSearch({
      q: 'Beacon pool',
      project_id: 'nb-sum-pack',
      record_types: ['summary'],
      include_sources: true,
      max_tokens: 15,
    });
    expect(overSourceBudgetRes.results).toEqual([]);
    expect(overSourceBudgetRes.tokens_used).toBe(0);
    expect(overSourceBudgetRes.truncated_by_budget).toBe(true);

    const fittingRes = await hybridSearch({
      q: 'Beacon pool',
      project_id: 'nb-sum-pack',
      record_types: ['summary'],
      include_sources: true,
      max_tokens: 25,
    });
    expect(fittingRes.results.map((r) => r.id)).toEqual(['sum_small']);
    expect(fittingRes.results[0].sources).toHaveLength(1);
    expect(fittingRes.results[0].sources?.[0].record_id).toBe('obs_sum_src_1');
    expect(fittingRes.tokens_used).toBe(18);
    expect(fittingRes.truncated_by_budget).toBe(true);

    // Without include_sources, only claim text (24 chars = 6 tokens) counts so max_tokens: 15 fits sum_small.
    const noSourcesRes = await hybridSearch({
      q: 'Beacon pool',
      project_id: 'nb-sum-pack',
      record_types: ['summary'],
      include_sources: false,
      max_tokens: 15,
    });
    expect(noSourcesRes.results.map((r) => r.id)).toEqual(['sum_small']);
    expect(noSourcesRes.tokens_used).toBe(6);

    // Observation token estimation sums snippet + input/output + condensed_text when present
    db.prepare(
      `INSERT INTO observations (id, scope, project_id, kind, tool_name, input, output, condensed_text, created_at)
       VALUES ('obs_tok_sum', 'project', 'nb-obs-pack', 'tool_call', 'Bash', ?, ?, ?, ?)`
    ).run(
      'run beacon_pack_canary migration',
      'beacon_pack_canary succeeded cleanly',
      'condensed beacon_pack_canary output',
      Date.now()
    );
    const compactObsRes = await hybridSearch({
      q: 'beacon_pack_canary',
      project_id: 'nb-obs-pack',
      record_types: ['observation'],
      max_tokens: 500,
    });
    const fullObsRes = await hybridSearch({
      q: 'beacon_pack_canary',
      project_id: 'nb-obs-pack',
      record_types: ['observation'],
      include_full_record: true,
      max_tokens: 500,
    });
    expect(fullObsRes.tokens_used!).toBeGreaterThan(compactObsRes.tokens_used!);
    const expectedCompactTok = Math.max(
      1,
      Math.ceil((compactObsRes.results[0].snippet?.length ?? 0) / 4)
    );
    expect(compactObsRes.tokens_used).toBe(expectedCompactTok);
  });
});
