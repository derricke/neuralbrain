import request from 'supertest';
import { createApp } from '../../app';
import { getDb, resetDb } from '../../lib/db';
import { hashApiKey } from '../../middleware/auth';
import { rederiveObservations } from '../../memory/rederiveStore';

function insertLegacyObservation(params: {
  id: string;
  scope?: 'project' | 'global' | 'unknown';
  projectId?: string | null;
  sessionId?: string | null;
  kind?: 'tool_call' | 'prompt' | 'response';
  toolName?: string | null;
  filePath?: string | null;
  input?: string | null;
  output?: string | null;
  eventAt?: string | null;
  createdAt?: number;
  pairId?: string | null;
  turnIndex?: number | null;
}) {
  const db = getDb();
  const scope = params.scope ?? 'project';
  const projectId = scope === 'project' ? (params.projectId ?? 'test-proj') : null;
  db.prepare(
    `INSERT INTO observations (
      id, scope, project_id, session_id, kind, tool_name, file_path,
      input, output, condensed_text, resolved_dates_json, signal_tags,
      pair_id, turn_index, duration_ms, failed, event_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 0, 0, ?, ?)`
  ).run(
    params.id,
    scope,
    projectId,
    params.sessionId ?? null,
    params.kind ?? 'prompt',
    params.toolName ?? null,
    params.filePath ?? null,
    params.input ?? null,
    params.output ?? null,
    params.pairId ?? null,
    params.turnIndex ?? null,
    params.eventAt ?? null,
    params.createdAt ?? 1746093600
  );
}

function insertLegacyArchivedObservation(params: {
  id: string;
  originalObservationId: string;
  scope?: 'project' | 'global' | 'unknown';
  projectId?: string | null;
  sessionId?: string | null;
  kind?: 'tool_call' | 'prompt' | 'response';
  toolName?: string | null;
  filePath?: string | null;
  input?: string | null;
  output?: string | null;
  eventAt?: string | null;
  createdAt?: number;
}) {
  const db = getDb();
  const scope = params.scope ?? 'project';
  const projectId = scope === 'project' ? (params.projectId ?? 'test-proj') : null;
  db.prepare(
    `INSERT INTO observations_archive (
      id, original_observation_id, scope, project_id, session_id, kind, tool_name, file_path,
      input, output, condensed_text, resolved_dates_json, signal_tags,
      pair_id, turn_index, duration_ms, failed, event_at, created_at, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 0, 0, ?, ?, ?)`
  ).run(
    params.id,
    params.originalObservationId,
    scope,
    projectId,
    params.sessionId ?? null,
    params.kind ?? 'prompt',
    params.toolName ?? null,
    params.filePath ?? null,
    params.input ?? null,
    params.output ?? null,
    params.eventAt ?? null,
    params.createdAt ?? 1746093600,
    1748685600
  );
}

describe('Rederive Derived Observation Fields (rederiveObservations + POST /maintenance/rederive)', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = ':memory:';
    delete process.env.BRAIN_API_KEY;
    resetDb();
    getDb();
  });

  afterEach(() => {
    resetDb();
  });

  test('populates condensed_text, resolved_dates_json, signal_tags, pair_id, and turn_index while keeping raw input/output verbatim', () => {
    const rawPromptInput =
      'I prefer PostgreSQL over MySQL, and yesterday I migrated src/lib/db.ts to strict WAL mode.';
    const rawResponseOutput =
      'Great choice! The migration in src/lib/db.ts looks solid and WAL mode is enabled.';

    insertLegacyObservation({
      id: 'obs_turn_2',
      sessionId: 'sess_alpha',
      kind: 'response',
      input: null,
      output: rawResponseOutput,
      eventAt: '2025-05-02T10:05:00.000Z',
      createdAt: 1746180300,
    });
    // Intentionally insert prompt with a lexicographically higher id but earlier timestamp
    insertLegacyObservation({
      id: 'obs_turn_9',
      sessionId: 'sess_alpha',
      kind: 'prompt',
      filePath: 'src/lib/db.ts',
      input: rawPromptInput,
      output: null,
      eventAt: '2025-05-02T10:00:00.000Z',
      createdAt: 1746180000,
    });

    const res = rederiveObservations();
    expect(res.processed_live).toBe(2);
    expect(res.updated_live).toBe(2);
    expect(res.processed_archive).toBe(0);
    expect(res.updated_archive).toBe(0);
    expect(res.pairs_assigned).toBe(1);
    expect(res.entities_relinked).toBeGreaterThan(0);
    expect(res.stale_edges_removed).toBe(0);
    expect(res.next_cursor).toBeNull();
    expect(res.done).toBe(true);
    expect(res.dry_run).toBe(false);

    const db = getDb();
    const promptRow = db.prepare('SELECT * FROM observations WHERE id = ?').get('obs_turn_9') as any;
    const responseRow = db.prepare('SELECT * FROM observations WHERE id = ?').get('obs_turn_2') as any;

    // Raw input/output strictly untouched (Rules 2 & 6)
    expect(promptRow.input).toBe(rawPromptInput);
    expect(promptRow.output).toBeNull();
    expect(responseRow.input).toBeNull();
    expect(responseRow.output).toBe(rawResponseOutput);

    // Derived columns populated
    expect(promptRow.condensed_text).toBeTruthy();
    expect(promptRow.condensed_text).toContain('[2025-05-01]');
    expect(promptRow.resolved_dates_json).toBeTruthy();
    const resolved = JSON.parse(promptRow.resolved_dates_json);
    expect(resolved.some((r: any) => r.resolved_date === '2025-05-01')).toBe(true);

    expect(promptRow.signal_tags).toBeTruthy();
    const tags = JSON.parse(promptRow.signal_tags);
    expect(tags).toContain('preference');

    // Consecutive turn_index and deterministic pair_id
    expect(promptRow.turn_index).toBe(0);
    expect(responseRow.turn_index).toBe(1);
    expect(promptRow.pair_id).toBe('pair_sess_alpha_0');
    expect(responseRow.pair_id).toBe('pair_sess_alpha_0');

    // FTS trigger synced condensed_text
    const ftsRow = db
      .prepare('SELECT condensed_text FROM fts_observations WHERE record_id = ?')
      .get('obs_turn_9') as { condensed_text: string };
    expect(ftsRow.condensed_text).toBe(promptRow.condensed_text);
  });

  test('rederives observations_archive stored columns without running entity extraction on archived rows', () => {
    insertLegacyArchivedObservation({
      id: 'arc_1',
      originalObservationId: 'obs_old_1',
      sessionId: 'sess_arc',
      kind: 'prompt',
      filePath: 'src/archived/service.ts',
      input: 'I always use TypeScript and visited Golden Gate Park yesterday.',
      output: null,
      eventAt: '2025-04-10T12:00:00.000Z',
      createdAt: 1744286400,
    });
    insertLegacyArchivedObservation({
      id: 'arc_2',
      originalObservationId: 'obs_old_2',
      sessionId: 'sess_arc',
      kind: 'response',
      input: null,
      output: 'Sounds great, Golden Gate Park is lovely in April.',
      eventAt: '2025-04-10T12:01:00.000Z',
      createdAt: 1744286460,
    });

    // When includeArchive: false, archive is skipped
    const skipRes = rederiveObservations({ includeArchive: false });
    expect(skipRes.processed_archive).toBe(0);
    expect(skipRes.updated_archive).toBe(0);
    expect(skipRes.done).toBe(true);

    // Default includes archive
    const res = rederiveObservations();
    expect(res.processed_live).toBe(0);
    expect(res.processed_archive).toBe(2);
    expect(res.updated_archive).toBe(2);
    expect(res.pairs_assigned).toBe(1);
    expect(res.entities_relinked).toBe(0);
    expect(res.done).toBe(true);

    const db = getDb();
    const arc1 = db.prepare('SELECT * FROM observations_archive WHERE id = ?').get('arc_1') as any;
    const arc2 = db.prepare('SELECT * FROM observations_archive WHERE id = ?').get('arc_2') as any;

    expect(arc1.condensed_text).toContain('[2025-04-09]');
    expect(arc1.resolved_dates_json).toBeTruthy();
    expect(JSON.parse(arc1.signal_tags)).toContain('preference');
    expect(arc1.turn_index).toBe(0);
    expect(arc2.turn_index).toBe(1);
    expect(arc1.pair_id).toBe('pair_sess_arc_0');
    expect(arc2.pair_id).toBe('pair_sess_arc_0');

    // No entities or entity_edges created for archived rows
    const entCount = db.prepare('SELECT COUNT(*) AS c FROM entities').get() as { c: number };
    const edgeCount = db.prepare('SELECT COUNT(*) AS c FROM entity_edges').get() as { c: number };
    expect(entCount.c).toBe(0);
    expect(edgeCount.c).toBe(0);
  });

  test('removes stale/junk mentions edges on live observations and replaces with clean entities without deleting unrelated note/manual edges', () => {
    const db = getDb();

    insertLegacyObservation({
      id: 'obs_clean_ent',
      sessionId: 'sess_ent',
      kind: 'prompt',
      filePath: 'src/learning/search.ts',
      input: 'Wow Dave, we met at Golden Gate Bridge and updated src/learning/search.ts!',
      output: null,
      eventAt: '2025-05-10T09:00:00.000Z',
    });

    // Seed pre-f298376 junk auto-extracted entity "Wow Dave" linked to obs_clean_ent
    db.prepare(
      `INSERT INTO entities (id, scope, project_id, entity_type, name, metadata_json)
       VALUES ('ent_junk_wow', 'project', 'test-proj', 'topic', 'Wow Dave', '{"source":"deterministic_extractor"}')`
    ).run();
    db.prepare(
      `INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
       VALUES ('edge_junk_wow', 'entity', 'ent_junk_wow', 'observation', 'obs_clean_ent', 'mentions')`
    ).run();

    // Seed manual/curated entity linked to a note AND with a non-mentions relation to obs_clean_ent
    db.prepare(
      `INSERT INTO entities (id, scope, project_id, entity_type, name, metadata_json)
       VALUES ('ent_manual_curated', 'project', 'test-proj', 'service', 'AuthService', '{"source":"manual"}')`
    ).run();
    db.prepare(
      `INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
       VALUES ('edge_manual_note', 'entity', 'ent_manual_curated', 'note', 'note_123', 'mentions')`
    ).run();
    db.prepare(
      `INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
       VALUES ('edge_manual_obs_rel', 'entity', 'ent_manual_curated', 'observation', 'obs_clean_ent', 'related_to')`
    ).run();

    const res = rederiveObservations();
    expect(res.stale_edges_removed).toBe(1);
    expect(res.entities_relinked).toBeGreaterThanOrEqual(2);

    // Junk edge and orphaned auto-extracted junk entity are gone
    const junkEdge = db.prepare('SELECT id FROM entity_edges WHERE id = ?').get('edge_junk_wow');
    const junkEnt = db.prepare('SELECT id FROM entities WHERE id = ?').get('ent_junk_wow');
    expect(junkEdge).toBeUndefined();
    expect(junkEnt).toBeUndefined();

    // Clean entities linked to obs_clean_ent
    const linkedNames = (
      db
        .prepare(
          `SELECT e.name
           FROM entity_edges ee
           JOIN entities e ON e.id = ee.source_id
           WHERE ee.target_type = 'observation'
             AND ee.target_id = 'obs_clean_ent'
             AND ee.relation = 'mentions'`
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);

    expect(linkedNames).toContain('src/learning/search.ts');
    expect(linkedNames).toContain('Golden Gate Bridge');
    expect(linkedNames).not.toContain('Wow Dave');

    // Manual/curated entity and unrelated note/relation edges are 100% preserved
    expect(db.prepare('SELECT id FROM entities WHERE id = ?').get('ent_manual_curated')).toBeDefined();
    expect(db.prepare('SELECT id FROM entity_edges WHERE id = ?').get('edge_manual_note')).toBeDefined();
    expect(db.prepare('SELECT id FROM entity_edges WHERE id = ?').get('edge_manual_obs_rel')).toBeDefined();
  });

  test('preserves hand-created brain_graph link mentions edges (non-extractor entity OR edge with metadata)', () => {
    const db = getDb();

    insertLegacyObservation({
      id: 'obs_manual_mentions',
      sessionId: 'sess_manual_mentions',
      kind: 'prompt',
      input: 'Updated Redis cluster configuration.',
      eventAt: '2025-05-12T10:00:00.000Z',
    });

    // 1. Hand-created 'mentions' edge from a non-extractor entity (metadata_json != deterministic_extractor)
    db.prepare(
      `INSERT INTO entities (id, scope, project_id, entity_type, name, metadata_json)
       VALUES ('ent_curated_non_ext', 'project', 'test-proj', 'service', 'BillingGateway', '{"source":"manual"}')`
    ).run();
    db.prepare(
      `INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation, metadata_json)
       VALUES ('edge_curated_non_ext', 'entity', 'ent_curated_non_ext', 'observation', 'obs_manual_mentions', 'mentions', NULL)`
    ).run();

    // 2. Hand-created 'mentions' edge on an extractor-created entity that carries explicit edge metadata
    db.prepare(
      `INSERT INTO entities (id, scope, project_id, entity_type, name, metadata_json)
       VALUES ('ent_ext_with_edge_meta', 'project', 'test-proj', 'topic', 'LegacyTag', '{"source":"deterministic_extractor"}')`
    ).run();
    db.prepare(
      `INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation, metadata_json)
       VALUES ('edge_ext_with_meta', 'entity', 'ent_ext_with_edge_meta', 'observation', 'obs_manual_mentions', 'mentions', '{"linked_by":"user"}')`
    ).run();

    // 3. Stale auto-extracted 'mentions' edge (extractor entity + NULL edge metadata) -> MUST be removed
    db.prepare(
      `INSERT INTO entities (id, scope, project_id, entity_type, name, metadata_json)
       VALUES ('ent_stale_auto', 'project', 'test-proj', 'topic', 'StaleJunk', '{"source":"deterministic_extractor"}')`
    ).run();
    db.prepare(
      `INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation, metadata_json)
       VALUES ('edge_stale_auto', 'entity', 'ent_stale_auto', 'observation', 'obs_manual_mentions', 'mentions', NULL)`
    ).run();

    const res = rederiveObservations();
    expect(res.stale_edges_removed).toBe(1);

    // Stale auto edge & orphan entity removed
    expect(db.prepare('SELECT id FROM entity_edges WHERE id = ?').get('edge_stale_auto')).toBeUndefined();
    expect(db.prepare('SELECT id FROM entities WHERE id = ?').get('ent_stale_auto')).toBeUndefined();

    // Both hand-created 'mentions' edges survive rederive untouched
    expect(db.prepare('SELECT id FROM entity_edges WHERE id = ?').get('edge_curated_non_ext')).toBeDefined();
    expect(db.prepare('SELECT id FROM entity_edges WHERE id = ?').get('edge_ext_with_meta')).toBeDefined();
  });

  test('reconciles stale deterministic replaced_by edges while preserving manual replaced_by edges and rebuilding valid ones', () => {
    const db = getDb();
    insertLegacyObservation({
      id: 'obs_rep_src',
      kind: 'prompt',
      input: 'Using LegacyBroker on port 5672.',
      eventAt: '2026-12-01T10:00:00.000Z',
    });
    insertLegacyObservation({
      id: 'obs_rep_stale_tgt',
      kind: 'prompt',
      input: 'We have not yet migrated from LegacyBroker to ModernBroker.',
      eventAt: '2026-12-05T10:00:00.000Z',
    });
    insertLegacyObservation({
      id: 'obs_rep_valid_tgt',
      kind: 'prompt',
      input: 'Replaced LegacyBroker with ModernBroker.',
      eventAt: '2026-12-06T10:00:00.000Z',
    });

    insertLegacyObservation({
      id: 'obs_rep_manual_tgt',
      kind: 'prompt',
      input: 'Manual architecture note.',
      eventAt: '2026-12-07T10:00:00.000Z',
    });

    // Stale auto-extracted replaced_by edge + backwards auto-extracted edge + manual replaced_by edge
    db.prepare(
      `INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation, metadata_json)
       VALUES
         ('edge_rep_stale_auto', 'observation', 'obs_rep_src', 'observation', 'obs_rep_stale_tgt', 'replaced_by', '{"source":"deterministic_extractor","old":"LegacyBroker","new":"ModernBroker"}'),
         ('edge_rep_backwards', 'observation', 'obs_rep_manual_tgt', 'observation', 'obs_rep_valid_tgt', 'replaced_by', '{"source":"deterministic_extractor","old":"LegacyBroker","new":"ModernBroker"}'),
         ('edge_rep_manual', 'observation', 'obs_rep_src', 'observation', 'obs_rep_manual_tgt', 'replaced_by', '{"source":"manual"}')`
    ).run();

    const res = rederiveObservations();
    expect(res.stale_edges_removed).toBeGreaterThanOrEqual(2);

    // Stale & backwards auto edges removed, manual edge preserved, valid replaced_by edge built
    expect(db.prepare('SELECT id FROM entity_edges WHERE id = ?').get('edge_rep_stale_auto')).toBeUndefined();
    expect(db.prepare('SELECT id FROM entity_edges WHERE id = ?').get('edge_rep_backwards')).toBeUndefined();
    expect(db.prepare('SELECT id FROM entity_edges WHERE id = ?').get('edge_rep_manual')).toBeDefined();
    expect(
      db
        .prepare(
          "SELECT source_id, target_id FROM entity_edges WHERE relation = 'replaced_by' AND target_id = 'obs_rep_valid_tgt'"
        )
        .all()
    ).toEqual(
      expect.arrayContaining([{ source_id: 'obs_rep_src', target_id: 'obs_rep_valid_tgt' }])
    );
  });

  test('preserves insertion (rowid) order on same-second batches without event_at and never overwrites client-supplied turn_index or pair_id', () => {
    const db = getDb();
    const sameSecond = 1746180000;

    // (a) Same-second rows with NULL event_at and intentionally inverted UUID-like IDs:
    // insertion order is prompt -> response -> tool_call, while lexicographic ID order is z -> m -> a.
    insertLegacyObservation({
      id: 'obs_zzz_first',
      sessionId: 'sess_rowid_order',
      kind: 'prompt',
      input: 'First turn prompt in same-second batch.',
      eventAt: null,
      createdAt: sameSecond,
    });
    insertLegacyObservation({
      id: 'obs_mmm_second',
      sessionId: 'sess_rowid_order',
      kind: 'response',
      output: 'Second turn response in same-second batch.',
      eventAt: null,
      createdAt: sameSecond,
    });
    insertLegacyObservation({
      id: 'obs_aaa_third',
      sessionId: 'sess_rowid_order',
      kind: 'tool_call',
      toolName: 'bash',
      input: 'echo ok',
      eventAt: null,
      createdAt: sameSecond,
    });

    // (b) Session with client-supplied turn_index & pair_id, plus one new row with NULL turn_index
    insertLegacyObservation({
      id: 'obs_client_p',
      sessionId: 'sess_client_preserve',
      kind: 'prompt',
      input: 'Client-numbered prompt.',
      pairId: 'client-pair-42',
      turnIndex: 10,
      eventAt: '2025-05-02T10:00:00.000Z',
    });
    insertLegacyObservation({
      id: 'obs_client_r',
      sessionId: 'sess_client_preserve',
      kind: 'response',
      output: 'Client-numbered response.',
      pairId: 'client-pair-42',
      turnIndex: 11,
      eventAt: '2025-05-02T10:01:00.000Z',
    });
    insertLegacyObservation({
      id: 'obs_client_solo_tool',
      sessionId: 'sess_client_preserve',
      kind: 'tool_call',
      toolName: 'read_file',
      input: 'config.json',
      pairId: 'client-custom-tag',
      turnIndex: 12,
      eventAt: '2025-05-02T10:02:00.000Z',
    });
    insertLegacyObservation({
      id: 'obs_client_unnumbered',
      sessionId: 'sess_client_preserve',
      kind: 'prompt',
      input: 'Follow-up without turn_index.',
      pairId: null,
      turnIndex: null,
      eventAt: '2025-05-02T10:03:00.000Z',
    });

    rederiveObservations();

    // Verify (a): rowid order preserved (NOT shuffled by UUID)
    const rowidRows = db
      .prepare('SELECT id, turn_index, pair_id FROM observations WHERE session_id = ? ORDER BY turn_index ASC')
      .all('sess_rowid_order') as Array<{ id: string; turn_index: number; pair_id: string | null }>;
    expect(rowidRows).toEqual([
      { id: 'obs_zzz_first', turn_index: 0, pair_id: 'pair_sess_rowid_order_0' },
      { id: 'obs_mmm_second', turn_index: 1, pair_id: 'pair_sess_rowid_order_0' },
      { id: 'obs_aaa_third', turn_index: 2, pair_id: null },
    ]);

    // Verify (b): client turn_index and pair_id are never overwritten or nulled; new row continues at MAX+1 = 13
    const clientRows = db
      .prepare('SELECT id, turn_index, pair_id FROM observations WHERE session_id = ? ORDER BY turn_index ASC')
      .all('sess_client_preserve') as Array<{ id: string; turn_index: number; pair_id: string | null }>;
    expect(clientRows).toEqual([
      { id: 'obs_client_p', turn_index: 10, pair_id: 'client-pair-42' },
      { id: 'obs_client_r', turn_index: 11, pair_id: 'client-pair-42' },
      { id: 'obs_client_solo_tool', turn_index: 12, pair_id: 'client-custom-tag' },
      { id: 'obs_client_unnumbered', turn_index: 13, pair_id: null },
    ]);
  });

  test('keeps pair_id and turn_index strictly null when session_id is null (Rule 4)', () => {
    insertLegacyObservation({
      id: 'obs_nosess_1',
      sessionId: null,
      kind: 'prompt',
      input: 'Standalone observation without a session.',
      pairId: 'pair_corrupt_0',
      turnIndex: 5,
    });
    insertLegacyObservation({
      id: 'obs_nosess_2',
      sessionId: null,
      kind: 'response',
      output: 'Another standalone observation without a session.',
    });

    const res = rederiveObservations();
    expect(res.processed_live).toBe(2);
    expect(res.pairs_assigned).toBe(0);

    const db = getDb();
    const r1 = db.prepare('SELECT pair_id, turn_index FROM observations WHERE id = ?').get('obs_nosess_1') as any;
    const r2 = db.prepare('SELECT pair_id, turn_index FROM observations WHERE id = ?').get('obs_nosess_2') as any;

    expect(r1.pair_id).toBeNull();
    expect(r1.turn_index).toBeNull();
    expect(r2.pair_id).toBeNull();
    expect(r2.turn_index).toBeNull();
  });

  test('supports dry_run (zero mutations), batch cursor pagination across live + archive, and idempotency', () => {
    insertLegacyObservation({
      id: 'obs_p1',
      sessionId: 'sess_page',
      kind: 'prompt',
      input: 'I prefer dark mode in Visual Studio Code.',
      eventAt: '2025-05-01T10:00:00.000Z',
    });
    insertLegacyObservation({
      id: 'obs_p2',
      sessionId: 'sess_page',
      kind: 'response',
      output: 'Dark mode configured for Visual Studio Code.',
      eventAt: '2025-05-01T10:01:00.000Z',
    });
    insertLegacyObservation({
      id: 'obs_p3',
      sessionId: 'sess_page',
      kind: 'tool_call',
      toolName: 'edit_file',
      filePath: 'settings.json',
      input: 'update theme',
      output: 'ok',
      eventAt: '2025-05-01T10:02:00.000Z',
    });
    insertLegacyArchivedObservation({
      id: 'arc_p1',
      originalObservationId: 'obs_arc_p1',
      sessionId: 'sess_arc_page',
      kind: 'prompt',
      input: 'I switched to Bun yesterday.',
      eventAt: '2025-03-01T08:00:00.000Z',
    });
    insertLegacyArchivedObservation({
      id: 'arc_p2',
      originalObservationId: 'obs_arc_p2',
      sessionId: 'sess_arc_page',
      kind: 'response',
      output: 'Bun is fast.',
      eventAt: '2025-03-01T08:01:00.000Z',
    });

    const db = getDb();

    // 1. dry_run reports changes but performs zero DB mutations
    const dry = rederiveObservations({ dryRun: true, batchSize: 10 });
    expect(dry.dry_run).toBe(true);
    expect(dry.processed_live).toBe(3);
    expect(dry.updated_live).toBe(3);
    expect(dry.processed_archive).toBe(2);
    expect(dry.updated_archive).toBe(2);
    expect(dry.done).toBe(true);

    const afterDryLive = db
      .prepare('SELECT COUNT(*) AS c FROM observations WHERE condensed_text IS NOT NULL')
      .get() as { c: number };
    const afterDryArc = db
      .prepare('SELECT COUNT(*) AS c FROM observations_archive WHERE condensed_text IS NOT NULL')
      .get() as { c: number };
    const afterDryEdges = db.prepare('SELECT COUNT(*) AS c FROM entity_edges').get() as { c: number };
    expect(afterDryLive.c).toBe(0);
    expect(afterDryArc.c).toBe(0);
    expect(afterDryEdges.c).toBe(0);

    // 2. Paginate with batchSize = 2 until done: true
    let cursor: string | null = null;
    let totalLive = 0;
    let totalArc = 0;
    let pages = 0;
    let done = false;

    while (!done) {
      const page = rederiveObservations({ batchSize: 2, cursor });
      pages++;
      totalLive += page.processed_live;
      totalArc += page.processed_archive;
      done = page.done;
      cursor = page.next_cursor;
      expect(page.processed_live + page.processed_archive).toBeLessThanOrEqual(2);
      if (!done) {
        expect(cursor).toBeTruthy();
      } else {
        expect(cursor).toBeNull();
      }
      if (pages > 10) throw new Error('Pagination did not terminate');
    }

    expect(pages).toBe(3); // 2 + 2 + 1 = 5 rows
    expect(totalLive).toBe(3);
    expect(totalArc).toBe(2);

    // Verify turn_index and pair_id are exact across batch boundaries
    const liveRows = db
      .prepare('SELECT id, turn_index, pair_id FROM observations ORDER BY id ASC')
      .all() as Array<{ id: string; turn_index: number; pair_id: string | null }>;
    expect(liveRows).toEqual([
      { id: 'obs_p1', turn_index: 0, pair_id: 'pair_sess_page_0' },
      { id: 'obs_p2', turn_index: 1, pair_id: 'pair_sess_page_0' },
      { id: 'obs_p3', turn_index: 2, pair_id: null },
    ]);

    const arcRows = db
      .prepare('SELECT id, turn_index, pair_id FROM observations_archive ORDER BY id ASC')
      .all() as Array<{ id: string; turn_index: number; pair_id: string | null }>;
    expect(arcRows).toEqual([
      { id: 'arc_p1', turn_index: 0, pair_id: 'pair_sess_arc_page_0' },
      { id: 'arc_p2', turn_index: 1, pair_id: 'pair_sess_arc_page_0' },
    ]);

    // 3. Idempotency: second full pass produces 0 mutations and identical DB state
    const snapshotBefore = {
      live: db.prepare('SELECT * FROM observations ORDER BY id ASC').all(),
      archive: db.prepare('SELECT * FROM observations_archive ORDER BY id ASC').all(),
      edges: db.prepare('SELECT * FROM entity_edges ORDER BY id ASC').all(),
    };

    const secondPass = rederiveObservations({ batchSize: 100 });
    expect(secondPass.processed_live).toBe(3);
    expect(secondPass.updated_live).toBe(0);
    expect(secondPass.processed_archive).toBe(2);
    expect(secondPass.updated_archive).toBe(0);
    expect(secondPass.pairs_assigned).toBe(0);
    expect(secondPass.entities_relinked).toBe(0);
    expect(secondPass.stale_edges_removed).toBe(0);
    expect(secondPass.done).toBe(true);

    const snapshotAfter = {
      live: db.prepare('SELECT * FROM observations ORDER BY id ASC').all(),
      archive: db.prepare('SELECT * FROM observations_archive ORDER BY id ASC').all(),
      edges: db.prepare('SELECT * FROM entity_edges ORDER BY id ASC').all(),
    };
    expect(snapshotAfter).toEqual(snapshotBefore);
  });

  test('persists whole-session turn_index and pair_id atomically across pages with out-of-order IDs', () => {
    const db = getDb();
    const sameSecond = 1746200000;
    const insertionOrder: Array<{ id: string; kind: 'prompt' | 'response' | 'tool_call' }> = [
      { id: 'obs_5', kind: 'prompt' },
      { id: 'obs_2', kind: 'response' },
      { id: 'obs_7', kind: 'prompt' },
      { id: 'obs_0', kind: 'response' },
      { id: 'obs_6', kind: 'tool_call' },
      { id: 'obs_1', kind: 'prompt' },
      { id: 'obs_4', kind: 'response' },
      { id: 'obs_3', kind: 'tool_call' },
    ];

    for (let i = 0; i < insertionOrder.length; i++) {
      const item = insertionOrder[i];
      insertLegacyObservation({
        id: item.id,
        sessionId: 'sess_out_of_order',
        kind: item.kind,
        toolName: item.kind === 'tool_call' ? 'bash' : null,
        input: item.kind === 'response' ? null : `Turn ${i} input for ${item.id}`,
        output: item.kind === 'prompt' ? null : `Turn ${i} output for ${item.id}`,
        eventAt: null,
        createdAt: sameSecond,
      });
    }

    let cursor: string | null = null;
    let pages = 0;
    let done = false;
    while (!done) {
      const page = rederiveObservations({ batchSize: 2, cursor });
      pages++;
      done = page.done;
      cursor = page.next_cursor;
      if (pages > 10) throw new Error('Pagination did not terminate');
    }

    expect(pages).toBe(4);

    const rows = db
      .prepare(
        'SELECT id, kind, turn_index, pair_id FROM observations WHERE session_id = ? ORDER BY turn_index ASC'
      )
      .all('sess_out_of_order') as Array<{
      id: string;
      kind: string;
      turn_index: number;
      pair_id: string | null;
    }>;

    expect(rows).toEqual([
      { id: 'obs_5', kind: 'prompt', turn_index: 0, pair_id: 'pair_sess_out_of_order_0' },
      { id: 'obs_2', kind: 'response', turn_index: 1, pair_id: 'pair_sess_out_of_order_0' },
      { id: 'obs_7', kind: 'prompt', turn_index: 2, pair_id: 'pair_sess_out_of_order_2' },
      { id: 'obs_0', kind: 'response', turn_index: 3, pair_id: 'pair_sess_out_of_order_2' },
      { id: 'obs_6', kind: 'tool_call', turn_index: 4, pair_id: null },
      { id: 'obs_1', kind: 'prompt', turn_index: 5, pair_id: 'pair_sess_out_of_order_5' },
      { id: 'obs_4', kind: 'response', turn_index: 6, pair_id: 'pair_sess_out_of_order_5' },
      { id: 'obs_3', kind: 'tool_call', turn_index: 7, pair_id: null },
    ]);
  });

  test('rederiveObservations pairs prompt and response across intervening tool_call observations', () => {
    const db = getDb();
    const baseTs = 1746205000;
    const rowsToSeed: Array<{ id: string; kind: 'prompt' | 'tool_call' | 'response'; text: string }> = [
      { id: 'tc_r_0', kind: 'prompt', text: 'Check why hook captured temp dir' },
      { id: 'tc_r_1', kind: 'tool_call', text: 'read cliConsolidate.ts' },
      { id: 'tc_r_2', kind: 'tool_call', text: 'read sessionStart.js' },
      { id: 'tc_r_3', kind: 'response', text: 'Added BRAIN_CAPTURE=0 opt-out' },
      { id: 'tc_r_4', kind: 'response', text: 'Extra response without new prompt' },
    ];

    for (let i = 0; i < rowsToSeed.length; i++) {
      const r = rowsToSeed[i];
      insertLegacyObservation({
        id: r.id,
        sessionId: 'sess_tool_gap',
        kind: r.kind,
        toolName: r.kind === 'tool_call' ? 'read_file' : null,
        input: r.kind === 'response' ? null : r.text,
        output: r.kind === 'prompt' ? null : r.text,
        eventAt: null,
        createdAt: baseTs + i,
      });
    }

    const res = rederiveObservations({ batchSize: 50 });
    expect(res.done).toBe(true);
    expect(res.pairs_assigned).toBe(1);

    const rows = db
      .prepare(
        'SELECT id, kind, turn_index, pair_id FROM observations WHERE session_id = ? ORDER BY turn_index ASC'
      )
      .all('sess_tool_gap') as Array<{
      id: string;
      kind: string;
      turn_index: number;
      pair_id: string | null;
    }>;

    expect(rows).toEqual([
      { id: 'tc_r_0', kind: 'prompt', turn_index: 0, pair_id: 'pair_sess_tool_gap_0' },
      { id: 'tc_r_1', kind: 'tool_call', turn_index: 1, pair_id: null },
      { id: 'tc_r_2', kind: 'tool_call', turn_index: 2, pair_id: null },
      { id: 'tc_r_3', kind: 'response', turn_index: 3, pair_id: 'pair_sess_tool_gap_0' },
      { id: 'tc_r_4', kind: 'response', turn_index: 4, pair_id: null },
    ]);
  });

  test('POST /maintenance/rederive enforces auth, validates inputs, and returns 200 progress payload', async () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO api_keys (id, key, name) VALUES ('key-test-rederive', ?, 'test-rederive')`
    ).run(hashApiKey('test-rederive-key'));
    const app = createApp();

    // Unauthenticated -> 401
    const unauth = await request(app).post('/maintenance/rederive').send({});
    expect(unauth.status).toBe(401);

    // Invalid cursor -> 400 SCHEMA_INVALID
    const badCursor = await request(app)
      .post('/maintenance/rederive')
      .set('Authorization', 'Bearer test-rederive-key')
      .send({ cursor: 'bogus_cursor' });
    expect(badCursor.status).toBe(400);
    expect(badCursor.body.error.code).toBe('SCHEMA_INVALID');

    // Invalid batch_size -> 400 SCHEMA_INVALID
    const badBatch = await request(app)
      .post('/maintenance/rederive')
      .set('Authorization', 'Bearer test-rederive-key')
      .send({ batch_size: 'not-a-number' });
    expect(badBatch.status).toBe(400);
    expect(badBatch.body.error.code).toBe('SCHEMA_INVALID');

    // Seed two projects and filter by project_id
    insertLegacyObservation({
      id: 'obs_http_1',
      scope: 'project',
      projectId: 'alpha',
      sessionId: 'sess_http',
      kind: 'prompt',
      input: 'I prefer Vitest for fast unit tests.',
      eventAt: '2025-05-05T10:00:00.000Z',
    });
    insertLegacyObservation({
      id: 'obs_http_2',
      scope: 'project',
      projectId: 'beta',
      sessionId: 'sess_other',
      kind: 'prompt',
      input: 'I prefer Jest for legacy tests.',
      eventAt: '2025-05-05T10:00:00.000Z',
    });

    const okRes = await request(app)
      .post('/maintenance/rederive')
      .set('Authorization', 'Bearer test-rederive-key')
      .send({ project_id: 'alpha', batch_size: 50, include_archive: true, dry_run: false });

    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual(
      expect.objectContaining({
        processed_live: 1,
        updated_live: 1,
        processed_archive: 0,
        updated_archive: 0,
        pairs_assigned: 0,
        stale_edges_removed: 0,
        next_cursor: null,
        done: true,
        dry_run: false,
      })
    );

    // Only project 'alpha' was updated; 'beta' remains untouched
    const alphaRow = db.prepare('SELECT condensed_text FROM observations WHERE id = ?').get('obs_http_1') as any;
    const betaRow = db.prepare('SELECT condensed_text FROM observations WHERE id = ?').get('obs_http_2') as any;
    expect(alphaRow.condensed_text).toBeTruthy();
    expect(betaRow.condensed_text).toBeNull();
  });
});
