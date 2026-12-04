import { resetDb } from '../../lib/db';
import { setCustomEmbedder } from '../../learning/embedding';
import * as embedWorker from '../../learning/embedWorker';
import { hybridSearch } from '../../learning/search';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import { createNote } from '../../memory/noteStore';

describe('Multi-clause / multi-entity query fan-out (A7)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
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

  it('retrieves both halves of a multi-clause comparison query in BM25-only mode even when one side dominates', async () => {
    const projectId = 'fanout-bm25';

    // Create many distractor notes mentioning "auth" / "compare" that crowd the lexical space
    for (let i = 0; i < 15; i++) {
      createNote({
        scope: 'project',
        projectId,
        type: 'fact',
        title: `Auth comparison log ${i}`,
        content: `Compare auth setup notes ${i} for generic auth rollout.`,
      });
    }

    const authNote = createNote({
      scope: 'project',
      projectId,
      type: 'architecture',
      title: 'Auth middleware token validation',
      content: 'Auth middleware validates JWT signatures and enforces API key rotation.',
    });

    const sessionNote = createNote({
      scope: 'project',
      projectId,
      type: 'architecture',
      title: 'Session store persistence',
      content: 'Session store persists rolling TTL cookies in SQLite WAL tables.',
    });

    const res = await hybridSearch({
      q: 'Compare auth middleware and session store',
      project_id: projectId,
      record_types: ['note'],
      limit: 10,
    });

    expect(res.mode).toBe('bm25');
    const returnedIds = res.results.map((r) => r.id);
    expect(returnedIds).toContain(authNote.id);
    expect(returnedIds).toContain(sessionNote.id);
    expect(res.timings_ms).toBeDefined();
  });

  it('retrieves both halves in mocked hybrid mode when full-query vector is crowded out by one entity', async () => {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();

    const projectId = 'fanout-hybrid';

    const duneNote = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Finished reading Dune',
      content: 'Completed the novel on March 10 with notes on Arrakis ecology.',
    });

    const foundationNote = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Finished reading Foundation',
      content: 'Completed the trilogy on March 24 with notes on psychohistory.',
    });

    const embedCalls: string[] = [];
    setCustomEmbedder(async (text: string): Promise<number[]> => {
      embedCalls.push(text);
      if (text.includes('Dune') && text.includes('Foundation')) {
        return [1, 0, 0, 0];
      }
      if (text.includes('Dune')) {
        return [0, 1, 0, 0];
      }
      if (text.includes('Foundation')) {
        return [0, 0, 1, 0];
      }
      return [0, 0, 0, 1];
    });

    const qdrantSearchMock = jest.fn().mockImplementation(async (_alias: string, opts: any) => {
      const vec: number[] = opts.vector;
      // Full-query averaged vector only returns Dune (crowding out Foundation)
      if (vec[0] === 1) {
        return [
          {
            id: 'pt-dune',
            score: 0.92,
            payload: { record_id: duneNote.id, record_type: 'note' },
          },
        ];
      }
      // Sub-query "Dune" returns Dune
      if (vec[1] === 1) {
        return [
          {
            id: 'pt-dune',
            score: 0.9,
            payload: { record_id: duneNote.id, record_type: 'note' },
          },
        ];
      }
      // Sub-query "Foundation" returns Foundation
      if (vec[2] === 1) {
        return [
          {
            id: 'pt-foundation',
            score: 0.91,
            payload: { record_id: foundationNote.id, record_type: 'note' },
          },
        ];
      }
      return [];
    });

    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: qdrantSearchMock,
    } as any);

    const res = await hybridSearch({
      q: "Between finishing 'Dune' and 'Foundation'",
      project_id: projectId,
      record_types: ['note'],
      limit: 5,
    });

    expect(res.mode).toBe('hybrid');
    const returnedIds = res.results.map((r) => r.id);
    expect(returnedIds).toContain(duneNote.id);
    expect(returnedIds).toContain(foundationNote.id);
    // 1 main query + 2 sub-queries ("Dune", "Foundation")
    expect(embedCalls.length).toBe(3);
    expect(qdrantSearchMock).toHaveBeenCalledTimes(3);
  });

  it('incurs zero extra embed or Qdrant calls for single-clause queries', async () => {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();

    const projectId = 'fanout-noop';
    const note = createNote({
      scope: 'project',
      projectId,
      type: 'preference',
      title: 'Morning coffee',
      content: 'My favorite coffee is light-roast Ethiopian pour-over.',
    });

    const embedCalls: string[] = [];
    setCustomEmbedder(async (text: string): Promise<number[]> => {
      embedCalls.push(text);
      return [1, 0, 0, 0];
    });

    const qdrantSearchMock = jest.fn().mockResolvedValue([
      {
        id: 'pt-coffee',
        score: 0.88,
        payload: { record_id: note.id, record_type: 'note' },
      },
    ]);

    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: qdrantSearchMock,
    } as any);

    const res = await hybridSearch({
      q: 'What is my favorite coffee?',
      project_id: projectId,
      record_types: ['note'],
      limit: 5,
    });

    expect(res.mode).toBe('hybrid');
    expect(res.results.map((r) => r.id)).toContain(note.id);
    // Exactly 1 embed call and 1 Qdrant search call (zero fan-out overhead)
    expect(embedCalls.length).toBe(1);
    expect(qdrantSearchMock).toHaveBeenCalledTimes(1);
  });

  it('fails open when sub-query embedding or Qdrant search throws', async () => {
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    process.env.BRAIN_EMBED_DIM = '4';
    resetDb();
    verifyOrCreateStoreMeta();

    const projectId = 'fanout-failopen';
    const authNote = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Auth middleware config',
      content: 'Auth middleware uses RS256 keys.',
    });
    const sessionNote = createNote({
      scope: 'project',
      projectId,
      type: 'fact',
      title: 'Session store config',
      content: 'Session store uses SQLite.',
    });

    let callCount = 0;
    setCustomEmbedder(async (): Promise<number[]> => {
      callCount++;
      if (callCount === 1) return [1, 0, 0, 0];
      throw new Error('sub-query embed timeout');
    });

    const qdrantSearchMock = jest.fn().mockResolvedValue([
      {
        id: 'pt-auth',
        score: 0.9,
        payload: { record_id: authNote.id, record_type: 'note' },
      },
    ]);
    jest.spyOn(embedWorker, 'getQdrantClient').mockReturnValue({
      search: qdrantSearchMock,
    } as any);

    const res = await hybridSearch({
      q: 'Compare auth middleware and session store',
      project_id: projectId,
      record_types: ['note'],
      limit: 10,
    });

    expect(res.mode).toBe('hybrid');
    const ids = res.results.map((r) => r.id);
    expect(ids).toContain(authNote.id);
    expect(ids).toContain(sessionNote.id);
  });
});
