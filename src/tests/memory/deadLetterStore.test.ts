import { getConsolidationCandidates } from '../../consolidation/candidates';
import { verifyAndStoreSummary } from '../../consolidation/gate';
import { releaseLease } from '../../consolidation/runner';
import { getDb, resetDb } from '../../lib/db';
import {
  countUnresolvedDeadLetters,
  getDeadLetterStats,
  recordDeadLetter,
} from '../../memory/deadLetterStore';
import { captureObservations } from '../../memory/observationStore';

describe('countUnresolvedDeadLetters', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    process.env = { ...originalEnv, DATABASE_URL: ':memory:' };
    resetDb();
  });
  afterEach(() => {
    resetDb();
    process.env = { ...originalEnv };
  });

  /** Leases the seeded session and submits one raw reply for it. */
  function submit(reply: (ids: string[]) => string) {
    const [lease] = getConsolidationCandidates({ limit: 1 }).candidates;
    const result = verifyAndStoreSummary({
      lease_id: lease.lease_id,
      claims: [],
      raw_response: reply(lease.observation_ids),
    });
    // Hand a rejected lease back at once instead of waiting out its backoff
    getDb().prepare('UPDATE consolidation_leases SET expires_at = 0 WHERE completed_at IS NULL').run();
    releaseLease(lease.lease_id);
    return result;
  }
  const claimsFor = (ids: string[]) =>
    JSON.stringify({ files_touched: [], error_verbatim: null, claims: [{ text: 'Commands ran', source_ids: ids }] });

  function seedSession() {
    captureObservations(
      [1, 2].map((n) => ({
        scope: 'project',
        project_id: 'p',
        session_id: 's',
        kind: 'tool_call',
        tool_name: 'Bash',
        input: `cmd ${n}`,
        output: 'ok',
        failed: 0,
      }))
    );
  }

  it('stops counting a rejected reply once verified summaries cover its whole lease', () => {
    seedSession();
    expect(submit(() => "I can't produce this").ok).toBe(false);
    expect(countUnresolvedDeadLetters()).toBe(1);

    // Only one of the two observations is covered: still unresolved
    expect(submit((ids) => claimsFor(ids.slice(0, 1))).ok).toBe(true);
    expect(countUnresolvedDeadLetters()).toBe(1);

    expect(submit(claimsFor).ok).toBe(true);
    expect(countUnresolvedDeadLetters()).toBe(0);
    // The record itself is kept for inspection
    expect(getDeadLetterStats().total).toBe(1);
  });

  it('keeps counting anything that cannot be shown to be resolved', () => {
    recordDeadLetter({ source: 'capture', reason: 'schema_invalid', payload: { bad: true } });
    recordDeadLetter({ source: 'consolidate', reason: 'unparseable', payload: 'not json' });
    recordDeadLetter({ source: 'consolidate', reason: 'schema_invalid', payload: { lease_id: 'l-gone' } });
    expect(countUnresolvedDeadLetters()).toBe(3);
  });
});
