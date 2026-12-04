import { MAX_DECOMPOSED_SUBQUERIES, decomposeQuery } from '../../lib/queryDecompose';

describe('decomposeQuery (A7)', () => {
  describe('Rule 1: multiple quoted titles/identifiers', () => {
    it('extracts multiple single-quoted titles', () => {
      expect(decomposeQuery("Between finishing 'Dune' and 'Foundation'")).toEqual([
        'Dune',
        'Foundation',
      ]);
    });

    it('extracts multiple double-quoted identifiers', () => {
      expect(
        decomposeQuery('How do "Auth Middleware" and "Session Store" coordinate retries?')
      ).toEqual(['Auth Middleware', 'Session Store']);
    });

    it('handles mixed single and double quotes in order of appearance and caps at MAX_DECOMPOSED_SUBQUERIES', () => {
      const res = decomposeQuery(
        `Compare "Alpha Service", 'Beta Worker', "Gamma Queue", and 'Delta Cache'`
      );
      expect(res).toEqual(['Alpha Service', 'Beta Worker', 'Gamma Queue']);
      expect(res.length).toBe(MAX_DECOMPOSED_SUBQUERIES);
    });

    it('deduplicates repeated quoted phrases case-insensitively', () => {
      expect(decomposeQuery(`Compare 'Dune' and "dune"`)).toEqual([]);
    });
  });

  describe('Rule 2: comparison and temporal-join conjunctions', () => {
    it('splits "Compare <A> and <B>" when clauses have enough content tokens', () => {
      expect(decomposeQuery('Compare auth middleware and session store')).toEqual([
        'auth middleware',
        'session store',
      ]);
    });

    it('splits "Compare <A> vs <B>" and strips leading compare verb', () => {
      expect(decomposeQuery('Compare auth middleware vs session store')).toEqual([
        'auth middleware',
        'session store',
      ]);
    });

    it('splits "React vs Svelte for dashboard" and "vs." / "versus" / "compared to"', () => {
      expect(decomposeQuery('React vs Svelte for dashboard')).toEqual([
        'React',
        'Svelte for dashboard',
      ]);
      expect(decomposeQuery('PostgreSQL vs. SQLite for local storage')).toEqual([
        'PostgreSQL',
        'SQLite for local storage',
      ]);
      expect(decomposeQuery('vector index performance compared to full text search')).toEqual([
        'vector index performance',
        'full text search',
      ]);
    });

    it('splits "between <A> and <B>" for multi-clause temporal/action spans', () => {
      expect(
        decomposeQuery('between deploying auth.ts and rolling back session.ts')
      ).toEqual(['deploying auth.ts', 'rolling back session.ts']);

      expect(
        decomposeQuery(
          "How many days passed between finishing 'Book A' and attending Event B?"
        )
      ).toEqual(["finishing 'Book A'", 'attending Event B']);
    });

    it('splits temporal-join conjunctions (before / after / when) when both sides have >= 2 content tokens', () => {
      expect(
        decomposeQuery('Did we deploy auth middleware before migrating the database schema?')
      ).toEqual(['Did we deploy auth middleware', 'migrating the database schema']);

      expect(
        decomposeQuery('What error occurred when deploying auth middleware?')
      ).toEqual(['What error occurred', 'deploying auth middleware']);
    });

    it('does not split trivial fragments like "coffee vs tea" or "what happened before?"', () => {
      expect(decomposeQuery('coffee vs tea')).toEqual([]);
      expect(decomposeQuery('what happened before?')).toEqual([]);
      expect(decomposeQuery('between May and June')).toEqual([]);
      expect(decomposeQuery('When did I buy the coffee maker?')).toEqual([]);
    });
  });

  describe('Rule 3: distinct extracted entities', () => {
    it('splits queries mentioning >= 2 unrelated files or code symbols', () => {
      expect(decomposeQuery('How do auth.ts and session.ts interact?')).toEqual([
        'auth.ts',
        'session.ts',
      ]);

      expect(
        decomposeQuery('Trace data flow from hybridSearch through condenseObservation')
      ).toEqual(['hybridSearch', 'condenseObservation']);
    });

    it('splits queries mentioning >= 2 distinct multi-word proper nouns and caps at 3', () => {
      const res = decomposeQuery(
        'Visited New York, San Francisco, Los Angeles, and Seattle for demos'
      );
      expect(res.length).toBe(MAX_DECOMPOSED_SUBQUERIES);
      expect(res).toEqual(['New York', 'San Francisco', 'Los Angeles']);
    });

    it('deduplicates substring entities so "Auth Service" and "Auth" count as one', () => {
      expect(decomposeQuery('Tell me about Auth Service and Auth')).toEqual([]);
      expect(decomposeQuery('Inspect src/auth.ts and auth.ts behavior')).toEqual([]);
      expect(decomposeQuery('Check AuthService and Auth Service config')).toEqual([]);
    });
  });

  describe('negative cases & ReDoS safety', () => {
    it('returns [] for ordinary single-clause queries', () => {
      expect(decomposeQuery('')).toEqual([]);
      expect(decomposeQuery('   ')).toEqual([]);
      expect(decomposeQuery('What is my favorite coffee?')).toEqual([]);
      expect(decomposeQuery('Where is the config file?')).toEqual([]);
      expect(decomposeQuery('How do we configure SQLite WAL mode?')).toEqual([]);
    });

    it('handles 50KB adversarial input safely in linear time', () => {
      const longBetween = `between ${'alpha '.repeat(4500)}and ${'beta '.repeat(4500)}`;
      const longQuotes = `'${'x'.repeat(50_000)}`;
      const t0 = performance.now();
      const res1 = decomposeQuery(longBetween);
      const res2 = decomposeQuery(longQuotes);
      const elapsedMs = performance.now() - t0;

      expect(Array.isArray(res1)).toBe(true);
      expect(res2).toEqual([]);
      expect(elapsedMs).toBeLessThan(200);
    });
  });
});
