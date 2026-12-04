/**
 * Canonical stopword lists, UTF-16 boundary slicing, and Unicode/CJK/FTS
 * tokenization helpers shared across condenser (`src/lib/condenser.ts`) and
 * search (`src/learning/search.ts`).
 *
 * All stopword sets are composed from a single `BASE_STOPWORDS` core plus
 * named, commented adjustment lists so no word is duplicated across modules
 * and condenser vs. FTS5 BM25 differences remain explicit and auditable.
 */

// =============================================================================
// UTF-16 Surrogate-Safe Slicing
// =============================================================================

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Advances `index` past a trailing low surrogate when `index` splits a valid UTF-16 surrogate pair.
 */
export function alignUtf16Start(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1))) {
    return index + 1;
  }
  return index;
}

/**
 * Retreats `end` before a dangling high surrogate when `end` splits a valid UTF-16 surrogate pair.
 */
export function alignUtf16End(text: string, end: number, minStart = 0): number {
  if (end <= minStart) return minStart;
  if (end >= text.length) return text.length;
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    return Math.max(minStart, end - 1);
  }
  return end;
}

/**
 * Slices `text` cleanly on UTF-16 code-point boundaries so lone surrogates are never emitted.
 */
export function safeUtf16Slice(text: string, start: number, end?: number): string {
  const len = text.length;
  const s = alignUtf16Start(text, Math.max(0, Math.min(len, start)));
  const rawEnd = end === undefined ? len : Math.max(s, Math.min(len, end));
  const e = alignUtf16End(text, rawEnd, s);
  return text.slice(s, e);
}

// =============================================================================
// Canonical Stopword Sets
// =============================================================================

/**
 * Core English function words shared by both extractive condensation (`STOPWORDS`)
 * and FTS5 BM25 query construction (`FTS_STOPWORDS`).
 */
export const BASE_STOPWORDS: ReadonlySet<string> = new Set([
  // Pronouns & possessives
  'i',
  'me',
  'my',
  'you',
  'your',
  'we',
  'our',
  'he',
  'him',
  'his',
  'she',
  'her',
  'hers',
  'they',
  'them',
  'their',
  'theirs',
  'it',
  'its',
  // Articles, determiners & demonstratives
  'a',
  'an',
  'the',
  'this',
  'that',
  'these',
  'those',
  'some',
  'any',
  // Core prepositions
  'to',
  'of',
  'in',
  'on',
  'at',
  'for',
  'with',
  'from',
  'by',
  'about',
  'as',
  'into',
  // Core auxiliaries & modals
  'is',
  'am',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'do',
  'does',
  'did',
  'have',
  'has',
  'had',
  'can',
  'could',
  'will',
  'would',
  'should',
  'may',
  'might',
  // Shared negated contraction stems
  'don',
  'doesn',
  'didn',
  'isn',
  'aren',
  'wasn',
  'weren',
  // Interrogatives / wh-words
  'how',
  'what',
  'when',
  'where',
  'who',
  'which',
  'why',
  // Conjunctions & discourse adverbs
  'and',
  'or',
  'not',
  'but',
  'if',
  'so',
  'than',
  'then',
  'there',
  'here',
]);

/**
 * Additional English function words excluded by condenser content-density scoring,
 * but intentionally KEPT out of `FTS_STOPWORDS` because BM25 queries need temporal,
 * spatial, negation, and quantifier terms (e.g. "before migration", "no cache",
 * "between runs").
 */
export const CONDENSER_EXTRA_STOPWORDS: ReadonlySet<string> = new Set([
  // Temporal / spatial prepositions & adverbs
  'above',
  'after',
  'again',
  'against',
  'before',
  'below',
  'between',
  'down',
  'during',
  'further',
  'now',
  'off',
  'once',
  'out',
  'over',
  'through',
  'under',
  'until',
  'up',
  'while',
  // Quantifiers, negation, comparatives & modifiers
  'all',
  'also',
  'because',
  'both',
  'each',
  'few',
  'just',
  'more',
  'most',
  'no',
  'nor',
  'only',
  'other',
  'own',
  'same',
  'such',
  'too',
  'very',
  // Additional high-frequency verbs & modals
  'doing',
  'get',
  'got',
  'having',
  'let',
  'make',
  'must',
  'ought',
  'please',
  // Reflexive & remaining pronouns
  'herself',
  'himself',
  'itself',
  'myself',
  'ours',
  'ourselves',
  'themselves',
  'whom',
  'yours',
  'yourself',
  'yourselves',
]);

/**
 * Assistant conversational filler words excluded from condenser content-density
 * vocabulary, but intentionally KEPT out of `FTS_STOPWORDS` so BM25 queries
 * mentioning words like "help" or "question" still match.
 */
export const CONVERSATIONAL_FILLER_STOPWORDS: ReadonlySet<string> = new Set([
  'sure',
  'certainly',
  'absolutely',
  'definitely',
  'happy',
  'glad',
  'help',
  'helps',
  'helping',
  'hope',
  'feel',
  'free',
  'ask',
  'questions',
  'question',
  'know',
  'need',
  'anything',
  'else',
  'hesitate',
  'reach',
  'additionally',
  'furthermore',
  'moreover',
  'overall',
]);

/**
 * Additional stopwords filtered by FTS5 BM25 query construction: remaining
 * negated contraction stems (after `'t` clitic stripping) and broad quantifiers
 * ("many", "much") that dilute strict AND / relaxed OR lexical ranking.
 */
export const FTS_EXTRA_STOPWORDS: ReadonlySet<string> = new Set([
  'ain',
  'couldn',
  'hadn',
  'hasn',
  'haven',
  'mustn',
  'shouldn',
  'won',
  'wouldn',
  'many',
  'much',
]);

/**
 * Full stopword set for extractive condensation and snippet scoring (168 words).
 */
export const STOPWORDS: ReadonlySet<string> = new Set([
  ...BASE_STOPWORDS,
  ...CONDENSER_EXTRA_STOPWORDS,
  ...CONVERSATIONAL_FILLER_STOPWORDS,
]);

/**
 * Stopword set for FTS5 BM25 query building (96 words).
 */
export const FTS_STOPWORDS: ReadonlySet<string> = new Set([
  ...BASE_STOPWORDS,
  ...FTS_EXTRA_STOPWORDS,
]);

/**
 * Shared conversational/meta query verbs stripped when building strict FTS5
 * AND/NEAR queries and when checking topical overlap on temporal queries.
 */
export const BASE_QUERY_META_VERBS: ReadonlySet<string> = new Set([
  'mention',
  'mentioned',
  'mentions',
  'say',
  'said',
  'tell',
  'told',
  'talk',
  'talked',
  'discuss',
  'discussed',
  'remember',
  'recall',
  'happen',
  'happened',
]);

/**
 * Additional recommendation/suggestion meta verbs stripped by strict FTS5
 * AND/NEAR query construction (`STRICT_QUERY_META_VERBS`), kept out of
 * `TEMPORAL_RECALL_META_VERBS` so temporal recommendation queries retain them.
 */
export const STRICT_QUERY_EXTRA_META_VERBS: ReadonlySet<string> = new Set([
  'recommend',
  'recommended',
  'recommends',
  'suggest',
  'suggested',
  'suggestions',
]);

/**
 * Additional event/logging meta verbs stripped when measuring residual topical
 * overlap on temporal queries (`TEMPORAL_RECALL_META_VERBS`).
 */
export const TEMPORAL_RECALL_EXTRA_META_VERBS: ReadonlySet<string> = new Set([
  'happening',
  'log',
  'logged',
  'record',
  'recorded',
  'occur',
  'occurred',
]);

/**
 * Meta verbs stripped by strict FTS5 AND/NEAR query construction (21 words).
 */
export const STRICT_QUERY_META_VERBS: ReadonlySet<string> = new Set([
  ...BASE_QUERY_META_VERBS,
  ...STRICT_QUERY_EXTRA_META_VERBS,
]);

/**
 * Meta verbs stripped when measuring residual topical overlap on temporal
 * queries (22 words).
 */
export const TEMPORAL_RECALL_META_VERBS: ReadonlySet<string> = new Set([
  ...BASE_QUERY_META_VERBS,
  ...TEMPORAL_RECALL_EXTRA_META_VERBS,
]);

// =============================================================================
// Shared Tokenization Primitives
// =============================================================================

const ASCII_ONLY_RE = /^[\x00-\x7f]*$/;
const ASCII_WORD_RE = /[a-z0-9_]+/g;
export const UNICODE_WORD_RE = /[\p{L}\p{N}_]+/gu;
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
export const PURE_CJK_RE =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30fc\u3005]{2,}$/u;
const DIGIT_OR_UNDERSCORE_RE = /[0-9_]/;
const INTERNAL_UPPER_RE = /\p{Ll}\p{Lu}|\p{Lu}{2,}/u;
const INITIAL_UPPER_RE = /^\p{Lu}/u;
const TRAILING_LETTER_RE = /\p{L}$/u;
const APOSTROPHE_CLITICS = new Set(['s', 't', 'm', 'd', 're', 've', 'll']);

export const DEFAULT_MAX_FTS_QUERY_CHARS = 4_000;

/** Linear-time double- and single-quoted phrase matchers shared by FTS5 and query decomposition. */
export const FTS_DOUBLE_QUOTED_RE = /"([^"\r\n]*)"/g;
export const FTS_SINGLE_QUOTED_RE = /(?:^|[^\p{L}\p{N}_])'([^'\r\n]*)'(?=$|[^\p{L}\p{N}_])/gu;

export interface ScannedFtsToken {
  tok: string;
  firstIndex: number;
  hasDigitOrUnderscore: boolean;
  hasInternalUpper: boolean;
  isMidSentenceCap: boolean;
  isInitialCap: boolean;
}

/**
 * Returns true when `lowerTok` at `matchIndex` in `text` is an English apostrophe
 * clitic (e.g. `'s`, `'t`, `'re`, `'ve`, `'ll`, `'d`, `'m`) immediately following
 * a Unicode letter and straight/curly apostrophe.
 */
export function isApostropheClitic(text: string, matchIndex: number, lowerTok: string): boolean {
  if (!APOSTROPHE_CLITICS.has(lowerTok) || matchIndex < 2) return false;
  const quoteChar = text[matchIndex - 1];
  if (quoteChar !== "'" && quoteChar !== '\u2019' && quoteChar !== '\u2018') return false;
  const beforeQuote = text.slice(Math.max(0, matchIndex - 3), matchIndex - 1);
  return TRAILING_LETTER_RE.test(beforeQuote);
}

/**
 * Streams Unicode word runs from `text`, skipping underscore-only runs and
 * English apostrophe clitics. Return `false` from `visitor` to stop scanning early.
 */
export function forEachFilteredWordToken(
  text: string,
  visitor: (surface: string, lower: string, index: number) => boolean | void
): void {
  const tokenRe = new RegExp(UNICODE_WORD_RE.source, 'gu');
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    const surface = match[0];
    if (!HAS_ALNUM_RE.test(surface)) continue;
    const lower = surface.toLowerCase();
    if (isApostropheClitic(text, match.index, lower)) continue;
    if (visitor(surface, lower, match.index) === false) break;
  }
}

/**
 * Extracts normalized lowercase tokens for extractive condensation, Jaccard
 * deduplication, and query-focused snippet matching. Uses an ASCII fast path
 * and expands CJK runs into overlapping bigrams (or unigrams for 1-char runs).
 */
export function extractNormalizedTokens(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  if (ASCII_ONLY_RE.test(lower)) {
    const matches = lower.match(ASCII_WORD_RE);
    return matches ? matches : [];
  }

  const wordRuns = lower.match(UNICODE_WORD_RE);
  if (!wordRuns) return [];

  const tokens: string[] = [];
  for (const run of wordRuns) {
    if (ASCII_ONLY_RE.test(run)) {
      tokens.push(run);
      continue;
    }

    let hadCjk = false;
    CJK_RUN_RE.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = CJK_RUN_RE.exec(run)) !== null) {
      hadCjk = true;
      const chars = Array.from(cm[0]);
      if (chars.length === 1) {
        tokens.push(chars[0]);
      } else {
        for (let i = 0; i + 1 < chars.length; i++) {
          tokens.push(chars[i] + chars[i + 1]);
        }
      }
    }

    if (!hadCjk) {
      tokens.push(run);
    } else {
      const nonCjk = run.replace(CJK_RUN_RE, ' ').trim();
      if (nonCjk) {
        const sub = nonCjk.match(UNICODE_WORD_RE);
        if (sub) tokens.push(...sub);
      }
    }
  }
  return tokens;
}

/**
 * Scans up to `maxChars` of a query string into deduplicated FTS5 tokens with
 * casing/identifier specificity metadata, plus the `FTS_STOPWORDS`-filtered subset.
 */
export function scanBoundedFtsTokens(
  q: string,
  maxChars = DEFAULT_MAX_FTS_QUERY_CHARS
): {
  sample: string;
  allTokens: ScannedFtsToken[];
  contentTokens: ScannedFtsToken[];
} {
  const sample = q.length > maxChars ? safeUtf16Slice(q, 0, maxChars) : q;
  const byTok = new Map<string, ScannedFtsToken>();
  let ordinal = 0;

  forEachFilteredWordToken(sample, (surface, lower) => {
    const isUpperStart = INITIAL_UPPER_RE.test(surface);
    const hasInternalUpper = INTERNAL_UPPER_RE.test(surface);
    const existing = byTok.get(lower);
    if (!existing) {
      byTok.set(lower, {
        tok: lower,
        firstIndex: ordinal,
        hasDigitOrUnderscore: DIGIT_OR_UNDERSCORE_RE.test(lower),
        hasInternalUpper,
        isMidSentenceCap: ordinal > 0 && isUpperStart,
        isInitialCap: ordinal === 0 && isUpperStart,
      });
    } else {
      if (hasInternalUpper) existing.hasInternalUpper = true;
      if (ordinal > 0 && isUpperStart) existing.isMidSentenceCap = true;
    }
    ordinal++;
  });

  const allTokens = Array.from(byTok.values());
  const contentTokens = allTokens.filter((t) => !FTS_STOPWORDS.has(t.tok));
  return { sample, allTokens, contentTokens };
}
