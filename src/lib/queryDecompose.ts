import { extractDeterministicEntities } from '../learning/deterministicExtractor';
import {
  DEFAULT_MAX_FTS_QUERY_CHARS,
  FTS_DOUBLE_QUOTED_RE,
  FTS_SINGLE_QUOTED_RE,
  FTS_STOPWORDS,
  extractNormalizedTokens,
  safeUtf16Slice,
} from './textTokens';

// =============================================================================
// Query Decomposition Tuning Constants
// =============================================================================
export const MAX_DECOMPOSED_SUBQUERIES = 3; // Cap fan-out to 3 sub-queries to preserve latency budget
const MAX_DECOMPOSE_INPUT_CHARS = DEFAULT_MAX_FTS_QUERY_CHARS; // ReDoS-safe linear bound
const MIN_CLAUSE_CONTENT_TOKENS = 2; // Minimum non-stopword tokens required per clause
const MIN_SUBQUERY_CHARS = 2;
const MAX_QUOTED_PHRASE_CHARS = 120;
const MAX_CONJUNCTION_MATCHES = 8; // Cap conjunction regex scan iterations for strict linear bound

// Linear-time (O(n)) syntactic conjunction matchers — no nested quantifiers or backtracking.
const EXPLICIT_COMPARE_OP_RE = /\b(?:versus\b|vs\.(?=\s|$)|vs\b|compared\s+to\b)/i;
const LEADING_COMPARE_VERB_RE = /^(?:compare|comparing)\s+/i;
const BETWEEN_WORD_RE = /\bbetween\b/i;
const COMPARE_WORD_RE = /\b(?:compare|comparing)\b/i;
const AND_WORD_RE = /\band\b/gi;
const COMPARE_JOIN_WORD_RE = /\b(?:and|with|to)\b/gi;
const TEMPORAL_JOIN_WORD_RE = /\b(?:before|after|when)\b/gi;
const NON_ASCII_RE = /[^\x00-\x7f]/;

function cleanClause(raw: string): string {
  return raw
    .replace(/^[?,.;:!\-–—\s]+/, '')
    .replace(/[?,.;:!\-–—\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function countContentTokens(text: string): number {
  if (!text) return 0;
  const seen = new Set<string>();
  for (const tok of extractNormalizedTokens(text)) {
    if (FTS_STOPWORDS.has(tok)) continue;
    if (tok.length >= 2 || NON_ASCII_RE.test(tok)) {
      seen.add(tok);
    }
  }
  return seen.size;
}

/**
 * Rule 1: Multiple distinct quoted titles or identifiers (`"X"` / `'X'`).
 * Reuses the canonical FTS quote-pairing regexes from `textTokens.ts`.
 */
function extractQuotedSubQueries(sample: string): string[] {
  const hits: Array<{ text: string; index: number }> = [];

  const collect = (re: RegExp) => {
    const localRe = new RegExp(re.source, re.flags);
    let m: RegExpExecArray | null;
    while ((m = localRe.exec(sample)) !== null) {
      const inner = cleanClause(m[1] ?? '');
      if (
        inner.length >= MIN_SUBQUERY_CHARS &&
        inner.length <= MAX_QUOTED_PHRASE_CHARS &&
        countContentTokens(inner) >= 1
      ) {
        hits.push({ text: inner, index: m.index });
      }
    }
  };

  collect(FTS_DOUBLE_QUOTED_RE);
  collect(FTS_SINGLE_QUOTED_RE);
  if (hits.length < 2) return [];

  hits.sort((a, b) => a.index - b.index);
  return hits.map((h) => h.text);
}

/**
 * Rule 2: Explicit comparison or temporal-join conjunctions:
 * - `"versus"` / `"vs."` / `"vs"` / `"compared to"`
 * - `"between <A> and <B>"`
 * - `"compare <A> and/with/to <B>"`
 * - `"<A> before/after/when <B>"`
 *
 * Requires sufficient non-stopword content tokens on both sides so trivial
 * single-clause queries (`"what happened before?"`, `"coffee vs tea"`) never split.
 */
function extractConjunctionSubQueries(sample: string): string[] {
  // 2a. Explicit comparison operators: vs / vs. / versus / compared to
  const cmpMatch = EXPLICIT_COMPARE_OP_RE.exec(sample);
  if (cmpMatch && cmpMatch.index !== undefined) {
    const leftRaw = cleanClause(sample.slice(0, cmpMatch.index));
    const left = cleanClause(leftRaw.replace(LEADING_COMPARE_VERB_RE, ''));
    const right = cleanClause(sample.slice(cmpMatch.index + cmpMatch[0].length));
    const leftCount = countContentTokens(left);
    const rightCount = countContentTokens(right);
    if (
      Math.min(leftCount, rightCount) >= 1 &&
      Math.max(leftCount, rightCount) >= MIN_CLAUSE_CONTENT_TOKENS
    ) {
      return [left, right];
    }
  }

  // 2b. "between <A> and <B>"
  const betweenMatch = BETWEEN_WORD_RE.exec(sample);
  if (betweenMatch && betweenMatch.index !== undefined) {
    const rest = sample.slice(betweenMatch.index + betweenMatch[0].length);
    const andRe = new RegExp(AND_WORD_RE.source, AND_WORD_RE.flags);
    let m: RegExpExecArray | null;
    let matches = 0;
    while ((m = andRe.exec(rest)) !== null && matches++ < MAX_CONJUNCTION_MATCHES) {
      const left = cleanClause(rest.slice(0, m.index));
      const right = cleanClause(rest.slice(m.index + m[0].length));
      if (
        countContentTokens(left) >= MIN_CLAUSE_CONTENT_TOKENS &&
        countContentTokens(right) >= MIN_CLAUSE_CONTENT_TOKENS
      ) {
        return [left, right];
      }
    }
  }

  // 2c. "compare <A> and|with|to <B>"
  const compareMatch = COMPARE_WORD_RE.exec(sample);
  if (compareMatch && compareMatch.index !== undefined) {
    const rest = sample.slice(compareMatch.index + compareMatch[0].length);
    const joinRe = new RegExp(COMPARE_JOIN_WORD_RE.source, COMPARE_JOIN_WORD_RE.flags);
    let m: RegExpExecArray | null;
    let matches = 0;
    while ((m = joinRe.exec(rest)) !== null && matches++ < MAX_CONJUNCTION_MATCHES) {
      const left = cleanClause(rest.slice(0, m.index));
      const right = cleanClause(rest.slice(m.index + m[0].length));
      const leftCount = countContentTokens(left);
      const rightCount = countContentTokens(right);
      if (
        Math.min(leftCount, rightCount) >= 1 &&
        Math.max(leftCount, rightCount) >= MIN_CLAUSE_CONTENT_TOKENS
      ) {
        return [left, right];
      }
    }
  }

  // 2d. Temporal-join conjunctions: "<A> before|after|when <B>"
  const tempRe = new RegExp(TEMPORAL_JOIN_WORD_RE.source, TEMPORAL_JOIN_WORD_RE.flags);
  let tm: RegExpExecArray | null;
  let tempMatches = 0;
  while ((tm = tempRe.exec(sample)) !== null && tempMatches++ < MAX_CONJUNCTION_MATCHES) {
    const left = cleanClause(sample.slice(0, tm.index));
    const right = cleanClause(sample.slice(tm.index + tm[0].length));
    if (
      countContentTokens(left) >= MIN_CLAUSE_CONTENT_TOKENS &&
      countContentTokens(right) >= MIN_CLAUSE_CONTENT_TOKENS
    ) {
      return [left, right];
    }
  }

  return [];
}

/**
 * Rule 3: Distinct extracted entities (>= 2 unrelated files / tools / proper nouns)
 * via `extractDeterministicEntities`, deduplicating substrings so e.g.
 * `"Auth Service"` and `"Auth"` (or `"src/auth.ts"` and `"auth.ts"`) count as one.
 */
function extractEntitySubQueries(sample: string): string[] {
  const entities = extractDeterministicEntities({ input: sample });
  if (entities.length < 2) return [];

  const prepared: Array<{
    name: string;
    lower: string;
    compact: string;
    order: number;
  }> = [];

  for (let i = 0; i < entities.length; i++) {
    const cleaned = cleanClause(entities[i].name);
    if (cleaned.length < MIN_SUBQUERY_CHARS || countContentTokens(cleaned) < 1) {
      continue;
    }
    const lower = cleaned.toLowerCase();
    const compact = lower.replace(/[\s_-]+/g, '');
    if (compact.length < MIN_SUBQUERY_CHARS) continue;
    prepared.push({ name: cleaned, lower, compact, order: i });
  }

  if (prepared.length < 2) return [];

  // Keep the most specific (longest) entity whenever one is a substring of another.
  const byLengthDesc = [...prepared].sort(
    (a, b) => b.compact.length - a.compact.length || a.order - b.order
  );
  const kept: typeof prepared = [];
  for (const item of byLengthDesc) {
    const subsumed = kept.some(
      (k) => k.lower.includes(item.lower) || k.compact.includes(item.compact)
    );
    if (!subsumed) {
      kept.push(item);
    }
  }

  if (kept.length < 2) return [];
  kept.sort((a, b) => a.order - b.order);
  return kept.map((k) => k.name);
}

function finalizeSubQueries(candidates: string[], normalizedFullQuery: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  for (const raw of candidates) {
    const cleaned = cleanClause(raw);
    if (cleaned.length < MIN_SUBQUERY_CHARS || countContentTokens(cleaned) < 1) {
      continue;
    }
    const key = cleaned.toLowerCase();
    if (key === normalizedFullQuery || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_DECOMPOSED_SUBQUERIES) {
      break;
    }
  }

  return out.length >= 2 ? out : [];
}

/**
 * Deterministically decomposes a clear multi-clause or multi-entity search query
 * into 2..3 distinct sub-queries for candidate fan-out. Returns `[]` for ordinary
 * single-clause queries so they incur zero fan-out overhead.
 */
export function decomposeQuery(q: string): string[] {
  if (typeof q !== 'string') return [];
  const trimmed = q.trim();
  if (trimmed.length < MIN_SUBQUERY_CHARS) return [];

  const sample =
    trimmed.length > MAX_DECOMPOSE_INPUT_CHARS
      ? safeUtf16Slice(trimmed, 0, MAX_DECOMPOSE_INPUT_CHARS)
      : trimmed;
  const normalizedFull = cleanClause(sample).toLowerCase();

  const quoted = finalizeSubQueries(extractQuotedSubQueries(sample), normalizedFull);
  if (quoted.length >= 2) {
    return quoted;
  }

  const conjunction = finalizeSubQueries(extractConjunctionSubQueries(sample), normalizedFull);
  if (conjunction.length >= 2) {
    return conjunction;
  }

  const entities = finalizeSubQueries(extractEntitySubQueries(sample), normalizedFull);
  if (entities.length >= 2) {
    return entities;
  }

  return [];
}
