import { getDb, resetDb } from '../../lib/db';
import { setCustomEmbedder } from '../../learning/embedding';
import * as deterministicExtractor from '../../learning/deterministicExtractor';
import { drainEmbedQueue } from '../../learning/embedWorker';
import {
  clusterResultTimelines,
  hybridSearch,
  STOP_ENTITY_MIN_CORPUS,
} from '../../learning/search';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import type { SearchResultItem } from '../../learning/types';
import { createNote } from '../../memory/noteStore';
import { captureObservations } from '../../memory/observationStore';

describe('Deterministic Chronological Conflict / Timeline Clustering (A8 / #13)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_EMBED = 'none';
    resetDb();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    setCustomEmbedder(null);
    resetDb();
    process.env = { ...originalEnv };
  });

  it('clusters observations mentioning the same entity across distinct event_at dates with 1-indexed positions', async () => {
    captureObservations([
      {
        id: 'obs-team-old',
        session_id: 'sess-1',
        kind: 'prompt',
        input: 'Team Apollo currently has 4 engineers assigned to the backend.',
        scope: 'project',
        project_id: 'proj-timeline',
        event_at: '2023-05-11T10:00:00.000Z',
      },
      {
        id: 'obs-team-new',
        session_id: 'sess-2',
        kind: 'prompt',
        input: 'Team Apollo now has 5 engineers assigned to the backend.',
        scope: 'project',
        project_id: 'proj-timeline',
        event_at: '2023-10-24T15:30:00.000Z',
      },
    ]);

    const res = await hybridSearch({
      q: 'Team Apollo engineers backend',
      record_types: ['observation'],
      scope: 'project',
      project_id: 'proj-timeline',
      limit: 10,
    });

    expect(res.results).toHaveLength(2);
    expect(res.timeline_clusters).toBeDefined();
    expect(res.timeline_clusters!.length).toBeGreaterThanOrEqual(1);

    const apolloCluster = res.timeline_clusters!.find(
      (c) => c.entity.toLowerCase() === 'team apollo'
    );
    expect(apolloCluster).toEqual({
      entity: 'Team Apollo',
      entity_type: 'topic',
      record_ids: ['obs-team-old', 'obs-team-new'],
      dates: ['2023-05-11', '2023-10-24'],
      latest_record_id: 'obs-team-new',
    });

    const oldItem = res.results.find((r) => r.id === 'obs-team-old')!;
    const newItem = res.results.find((r) => r.id === 'obs-team-new')!;
    expect(oldItem.timeline_group).toEqual({
      entity: 'Team Apollo',
      position: 1,
      total: 2,
      is_latest_mention: false,
    });
    expect(newItem.timeline_group).toEqual({
      entity: 'Team Apollo',
      position: 2,
      total: 2,
      is_latest_mention: true,
    });
  });

  it('does NOT form a timeline cluster when observations fall on the same UTC calendar date', async () => {
    captureObservations([
      {
        id: 'obs-same-1',
        session_id: 'sess-same',
        kind: 'prompt',
        input: 'Project Helios uses 6 oz of roast in the morning batch.',
        scope: 'project',
        project_id: 'proj-same-day',
        event_at: '2024-07-04T08:00:00.000Z',
      },
      {
        id: 'obs-same-2',
        session_id: 'sess-same',
        kind: 'prompt',
        input: 'Project Helios uses 5 oz of roast in the afternoon batch.',
        scope: 'project',
        project_id: 'proj-same-day',
        event_at: '2024-07-04T20:15:00.000Z',
      },
    ]);

    const res = await hybridSearch({
      q: 'Project Helios roast batch',
      record_types: ['observation'],
      scope: 'project',
      project_id: 'proj-same-day',
      limit: 10,
    });

    expect(res.results).toHaveLength(2);
    expect(res.timeline_clusters).toBeUndefined();
    for (const item of res.results) {
      expect(item.timeline_group).toBeUndefined();
    }
  });

  it('NEVER clusters notes sharing an entity across multiple dates (observations only)', async () => {
    createNote({
      id: 'note-apollo-1',
      type: 'fact',
      title: 'Team Apollo staffing May',
      content: 'Team Apollo has 4 engineers on the billing service.',
      scope: 'project',
      project_id: 'proj-notes-only',
      event_at: '2023-05-11T10:00:00.000Z',
    });
    createNote({
      id: 'note-apollo-2',
      type: 'fact',
      title: 'Team Apollo staffing October',
      content: 'Team Apollo has 5 engineers on the billing service.',
      scope: 'project',
      project_id: 'proj-notes-only',
      event_at: '2023-10-24T10:00:00.000Z',
    });

    const res = await hybridSearch({
      q: 'Team Apollo engineers billing',
      record_types: ['note'],
      scope: 'project',
      project_id: 'proj-notes-only',
      limit: 10,
    });

    expect(res.results).toHaveLength(2);
    expect(res.timeline_clusters).toBeUndefined();
    for (const item of res.results) {
      expect(item.record_type).toBe('note');
      expect(item.timeline_group).toBeUndefined();
    }
  });

  it('uses stored entities/entity_edges after drainEmbedQueue without re-running fallback extractor', async () => {
    process.env.BRAIN_EMBED = 'local';
    setCustomEmbedder(async () => new Array(512).fill(0.01));
    verifyOrCreateStoreMeta();

    captureObservations([
      {
        id: 'obs-drained-1',
        session_id: 'sess-d1',
        kind: 'prompt',
        input: 'We configured Aurora Pipeline concurrency limit to 8 workers.',
        scope: 'project',
        project_id: 'proj-drained',
        event_at: '2024-01-15T09:00:00.000Z',
      },
      {
        id: 'obs-drained-2',
        session_id: 'sess-d2',
        kind: 'prompt',
        input: 'We configured Aurora Pipeline concurrency limit to 16 workers.',
        scope: 'project',
        project_id: 'proj-drained',
        event_at: '2024-03-20T09:00:00.000Z',
      },
    ]);

    await drainEmbedQueue({ batchSize: 10 });

    const db = getDb();
    const edgeCount = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM entity_edges WHERE target_type = 'observation' AND relation = 'mentions'`
      )
      .get() as { cnt: number };
    expect(edgeCount.cnt).toBeGreaterThanOrEqual(2);

    const extractSpy = jest.spyOn(deterministicExtractor, 'extractDeterministicEntities');

    const res = await hybridSearch({
      q: 'Aurora Pipeline concurrency workers',
      record_types: ['observation'],
      scope: 'project',
      project_id: 'proj-drained',
      limit: 10,
    });

    // extractDeterministicEntities may be called on the search query itself (A7 query decomposition),
    // but must NOT be called for either observation when stored entity_edges already exist.
    const obsExtractCalls = extractSpy.mock.calls.filter(
      ([arg]) => typeof arg?.input === 'string' && arg.input.includes('concurrency limit')
    );
    expect(obsExtractCalls).toHaveLength(0);
    expect(res.timeline_clusters).toBeDefined();
    const cluster = res.timeline_clusters!.find(
      (c) => c.entity.toLowerCase() === 'aurora pipeline'
    );
    expect(cluster).toEqual({
      entity: 'Aurora Pipeline',
      entity_type: 'topic',
      record_ids: ['obs-drained-1', 'obs-drained-2'],
      dates: ['2024-01-15', '2024-03-20'],
      latest_record_id: 'obs-drained-2',
    });
  });

  it('falls back to extractDeterministicEntities when stored entity_edges are absent (pre-drain)', async () => {
    captureObservations([
      {
        id: 'obs-fallback-1',
        session_id: 'sess-f1',
        kind: 'prompt',
        input: 'Configured QuantumScheduler retry backoff to 3 seconds.',
        scope: 'project',
        project_id: 'proj-fallback',
        event_at: '2024-02-01T12:00:00.000Z',
      },
      {
        id: 'obs-fallback-2',
        session_id: 'sess-f2',
        kind: 'prompt',
        input: 'Configured QuantumScheduler retry backoff to 10 seconds.',
        scope: 'project',
        project_id: 'proj-fallback',
        event_at: '2024-04-12T12:00:00.000Z',
      },
    ]);

    const db = getDb();
    const edgeCount = db.prepare(`SELECT COUNT(*) AS cnt FROM entity_edges`).get() as { cnt: number };
    expect(edgeCount.cnt).toBe(0);

    const extractSpy = jest.spyOn(deterministicExtractor, 'extractDeterministicEntities');

    const res = await hybridSearch({
      q: 'QuantumScheduler retry backoff',
      record_types: ['observation'],
      scope: 'project',
      project_id: 'proj-fallback',
      limit: 10,
    });

    expect(extractSpy).toHaveBeenCalled();
    expect(res.timeline_clusters).toBeDefined();
    const cluster = res.timeline_clusters!.find((c) => c.entity === 'QuantumScheduler');
    expect(cluster).toEqual({
      entity: 'QuantumScheduler',
      entity_type: 'tool',
      record_ids: ['obs-fallback-1', 'obs-fallback-2'],
      dates: ['2024-02-01', '2024-04-12'],
      latest_record_id: 'obs-fallback-2',
    });
  });

  it('clusters observations by file_path across dates and prefers file_path over generic topic', async () => {
    captureObservations([
      {
        id: 'obs-fp-1',
        session_id: 'sess-fp-1',
        kind: 'tool_call',
        tool_name: 'edit_file',
        file_path: './src/config/limits.ts',
        input: 'Set rate limit for Billing Service to 100 rpm',
        scope: 'project',
        project_id: 'proj-fp',
        event_at: '2024-06-01T10:00:00.000Z',
      },
      {
        id: 'obs-fp-2',
        session_id: 'sess-fp-2',
        kind: 'tool_call',
        tool_name: 'edit_file',
        file_path: 'src/config/limits.ts',
        input: 'Raised rate limit for Billing Service to 250 rpm',
        scope: 'project',
        project_id: 'proj-fp',
        event_at: '2024-06-15T10:00:00.000Z',
      },
    ]);

    const res = await hybridSearch({
      q: 'limits.ts rate limit Billing Service',
      record_types: ['observation'],
      scope: 'project',
      project_id: 'proj-fp',
      limit: 10,
    });

    expect(res.results).toHaveLength(2);
    expect(res.timeline_clusters).toBeDefined();
    expect(res.timeline_clusters![0]).toEqual({
      entity: 'src/config/limits.ts',
      entity_type: 'document',
      record_ids: ['obs-fp-1', 'obs-fp-2'],
      dates: ['2024-06-01', '2024-06-15'],
      latest_record_id: 'obs-fp-2',
    });

    const first = res.results.find((r) => r.id === 'obs-fp-1')!;
    const second = res.results.find((r) => r.id === 'obs-fp-2')!;
    expect(first.timeline_group).toEqual({
      entity: 'src/config/limits.ts',
      position: 1,
      total: 2,
      is_latest_mention: false,
    });
    expect(second.timeline_group).toEqual({
      entity: 'src/config/limits.ts',
      position: 2,
      total: 2,
      is_latest_mention: true,
    });
  });

  it('preserves exact search result ordering (zero ranking mutation)', async () => {
    const db = getDb();
    // Newer observation is ranked lower (score 0.5) than older observation (score 0.9)
    const items: SearchResultItem[] = [
      {
        id: 'obs-older-high-score',
        record_type: 'observation',
        score: 0.9,
        record: {
          id: 'obs-older-high-score',
          kind: 'prompt',
          file_path: 'src/auth/token.ts',
          input: 'Token TTL is 15 minutes',
          event_at: '2024-01-10T10:00:00.000Z',
        },
      },
      {
        id: 'obs-unrelated-mid-score',
        record_type: 'observation',
        score: 0.7,
        record: {
          id: 'obs-unrelated-mid-score',
          kind: 'prompt',
          input: 'Unrelated observation about logging',
          event_at: '2024-02-01T10:00:00.000Z',
        },
      },
      {
        id: 'obs-newer-low-score',
        record_type: 'observation',
        score: 0.5,
        record: {
          id: 'obs-newer-low-score',
          kind: 'prompt',
          file_path: 'src/auth/token.ts',
          input: 'Token TTL is 60 minutes',
          event_at: '2024-05-10T10:00:00.000Z',
        },
      },
    ];

    const originalOrder = items.map((r) => ({ id: r.id, score: r.score }));
    const clusters = clusterResultTimelines(db, items);

    expect(items.map((r) => ({ id: r.id, score: r.score }))).toEqual(originalOrder);
    expect(clusters).toBeDefined();
    expect(clusters![0]).toEqual({
      entity: 'src/auth/token.ts',
      entity_type: 'document',
      record_ids: ['obs-older-high-score', 'obs-newer-low-score'],
      dates: ['2024-01-10', '2024-05-10'],
      latest_record_id: 'obs-newer-low-score',
    });
    expect(items[0].timeline_group).toEqual({
      entity: 'src/auth/token.ts',
      position: 1,
      total: 2,
      is_latest_mention: false,
    });
    expect(items[1].timeline_group).toBeUndefined();
    expect(items[2].timeline_group).toEqual({
      entity: 'src/auth/token.ts',
      position: 2,
      total: 2,
      is_latest_mention: true,
    });
  });

  it('suppresses corpus-level hub entities exceeding STOP_ENTITY_MAX_RATIO while keeping specific clusters', () => {
    const db = getDb();
    const obsBatch = [];
    for (let i = 0; i < STOP_ENTITY_MIN_CORPUS; i++) {
      const day = String((i % 20) + 1).padStart(2, '0');
      obsBatch.push({
        id: `obs-hub-${i}`,
        session_id: 'sess-hub',
        kind: 'prompt' as const,
        input: `Routine update ${i} for Global Hub Corp`,
        scope: 'project' as const,
        project_id: 'proj-hub',
        event_at: `2024-08-${day}T10:00:00.000Z`,
      });
    }
    captureObservations(obsBatch);

    // Insert a hub entity linked to all 20 observations (100% > 30% STOP_ENTITY_MAX_RATIO)
    // and a specific entity linked to only 2 observations (10% <= 30%)
    db.prepare(
      `INSERT INTO entities (id, scope, project_id, entity_type, name)
       VALUES ('ent-hub', 'project', 'proj-hub', 'topic', 'Global Hub Corp'),
              ('ent-spec', 'project', 'proj-hub', 'tool', 'CacheInvalidator')`
    ).run();

    const insertEdge = db.prepare(
      `INSERT INTO entity_edges (id, source_type, source_id, target_type, target_id, relation)
       VALUES (?, 'entity', ?, 'observation', ?, 'mentions')`
    );
    for (let i = 0; i < STOP_ENTITY_MIN_CORPUS; i++) {
      insertEdge.run(`edge-hub-${i}`, 'ent-hub', `obs-hub-${i}`);
    }
    insertEdge.run('edge-spec-0', 'ent-spec', 'obs-hub-0');
    insertEdge.run('edge-spec-1', 'ent-spec', 'obs-hub-5');

    const items: SearchResultItem[] = [
      {
        id: 'obs-hub-0',
        record_type: 'observation',
        score: 0.9,
        record: { id: 'obs-hub-0', event_at: '2024-08-01T10:00:00.000Z' },
      },
      {
        id: 'obs-hub-5',
        record_type: 'observation',
        score: 0.8,
        record: { id: 'obs-hub-5', event_at: '2024-08-06T10:00:00.000Z' },
      },
    ];

    const clusters = clusterResultTimelines(db, items);
    expect(clusters).toBeDefined();
    expect(clusters!.map((c) => c.entity)).toEqual(['CacheInvalidator']);
    expect(items[0].timeline_group?.entity).toBe('CacheInvalidator');
    expect(items[1].timeline_group?.entity).toBe('CacheInvalidator');
  });
});
