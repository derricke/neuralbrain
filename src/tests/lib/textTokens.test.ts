import {
  BASE_QUERY_META_VERBS,
  BASE_STOPWORDS,
  CONDENSER_EXTRA_STOPWORDS,
  CONVERSATIONAL_FILLER_STOPWORDS,
  FTS_EXTRA_STOPWORDS,
  FTS_STOPWORDS,
  STOPWORDS,
  STRICT_QUERY_EXTRA_META_VERBS,
  STRICT_QUERY_META_VERBS,
  TEMPORAL_RECALL_EXTRA_META_VERBS,
  TEMPORAL_RECALL_META_VERBS,
  extractNormalizedTokens,
  forEachFilteredWordToken,
  safeUtf16Slice,
  scanBoundedFtsTokens,
} from '../../lib/textTokens';
import {
  STOPWORDS as CONDENSER_STOPWORDS,
  extractNormalizedTokens as condenserExtractNormalizedTokens,
  safeUtf16Slice as condenserSafeUtf16Slice,
} from '../../lib/condenser';

// Exact prior sets captured prior to C2 unification so parity is enforced mechanically.
const PRIOR_CONDENSER_STOPWORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'also', 'am', 'an', 'and', 'any',
  'are', 'aren', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below', 'between',
  'both', 'but', 'by', 'can', 'could', 'did', 'didn', 'do', 'does', 'doesn', 'doing', 'don',
  'down', 'during', 'each', 'few', 'for', 'from', 'further', 'get', 'got', 'had', 'has', 'have',
  'having', 'he', 'her', 'here', 'hers', 'herself', 'him', 'himself', 'his', 'how', 'i', 'if',
  'in', 'into', 'is', 'isn', 'it', 'its', 'itself', 'just', 'let', 'make', 'may', 'me', 'might',
  'more', 'most', 'must', 'my', 'myself', 'no', 'nor', 'not', 'now', 'of', 'off', 'on', 'once',
  'only', 'or', 'other', 'ought', 'our', 'ours', 'ourselves', 'out', 'over', 'own', 'please',
  'same', 'she', 'should', 'so', 'some', 'such', 'than', 'that', 'the', 'their', 'theirs',
  'them', 'themselves', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to',
  'too', 'under', 'until', 'up', 'very', 'was', 'wasn', 'we', 'were', 'weren', 'what', 'when',
  'where', 'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your',
  'yours', 'yourself', 'yourselves',
  'sure', 'certainly', 'absolutely', 'definitely', 'happy', 'glad', 'help', 'helps', 'helping',
  'hope', 'feel', 'free', 'ask', 'questions', 'question', 'know', 'need', 'anything', 'else',
  'hesitate', 'reach', 'additionally', 'furthermore', 'moreover', 'overall',
]);

const PRIOR_FTS_STOPWORDS = new Set([
  'i', 'me', 'my', 'you', 'your', 'we', 'our', 'he', 'him', 'his', 'she', 'her', 'hers', 'they',
  'them', 'their', 'theirs', 'the', 'a', 'an', 'to', 'of', 'in', 'on', 'at', 'for', 'with',
  'from', 'by', 'about', 'as', 'into', 'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
  'do', 'does', 'did', 'have', 'has', 'had', 'can', 'could', 'will', 'would', 'should', 'may',
  'might', 'don', 'doesn', 'didn', 'isn', 'aren', 'wasn', 'weren', 'hasn', 'haven', 'hadn',
  'won', 'wouldn', 'couldn', 'shouldn', 'mustn', 'ain', 'how', 'what', 'when', 'where', 'who',
  'which', 'why', 'many', 'much', 'some', 'any', 'this', 'that', 'these', 'those', 'it', 'its',
  'and', 'or', 'not', 'but', 'if', 'so', 'than', 'then', 'there', 'here',
]);

describe('textTokens: canonical stopwords and unified tokenizers', () => {
  it('preserves exact set parity with prior STOPWORDS (168) and FTS_STOPWORDS (96)', () => {
    expect(STOPWORDS.size).toBe(168);
    expect(FTS_STOPWORDS.size).toBe(96);
    expect(Array.from(STOPWORDS).sort()).toEqual(Array.from(PRIOR_CONDENSER_STOPWORDS).sort());
    expect(Array.from(FTS_STOPWORDS).sort()).toEqual(Array.from(PRIOR_FTS_STOPWORDS).sort());
  });

  it('composes STOPWORDS and FTS_STOPWORDS from pairwise-disjoint building blocks', () => {
    const groups = [
      BASE_STOPWORDS,
      CONDENSER_EXTRA_STOPWORDS,
      CONVERSATIONAL_FILLER_STOPWORDS,
      FTS_EXTRA_STOPWORDS,
    ];
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const overlap = Array.from(groups[i]).filter((w) => groups[j].has(w));
        expect(overlap).toEqual([]);
      }
    }
    expect(BASE_STOPWORDS.size).toBe(85);
    expect(CONDENSER_EXTRA_STOPWORDS.size).toBe(58);
    expect(CONVERSATIONAL_FILLER_STOPWORDS.size).toBe(25);
    expect(FTS_EXTRA_STOPWORDS.size).toBe(11);
  });

  it('re-exports canonical references from condenser.ts for backwards compatibility', () => {
    expect(CONDENSER_STOPWORDS).toBe(STOPWORDS);
    expect(condenserExtractNormalizedTokens).toBe(extractNormalizedTokens);
    expect(condenserSafeUtf16Slice).toBe(safeUtf16Slice);
  });

  it('extractNormalizedTokens handles ASCII, Unicode accents, CJK bigrams, and mixed runs', () => {
    expect(extractNormalizedTokens('')).toEqual([]);
    expect(extractNormalizedTokens('Hello, World_2026!')).toEqual(['hello', 'world_2026']);
    expect(extractNormalizedTokens('café naïve')).toEqual(['café', 'naïve']);
    expect(extractNormalizedTokens('東京駅')).toEqual(['東京', '京駅']);
    expect(extractNormalizedTokens('東京タワ')).toEqual(['東京', '京タ', 'タワ']);
    expect(extractNormalizedTokens('猫')).toEqual(['猫']);
    expect(extractNormalizedTokens('東京v2')).toEqual(['東京', 'v2']);
  });

  it('scanBoundedFtsTokens strips clitics/underscores, tracks casing metadata, and filters FTS_STOPWORDS', () => {
    const { allTokens, contentTokens } = scanBoundedFtsTokens(
      "Alice's wasn\u2019t ___ parseQuerySignals in SQLite_5"
    );
    expect(allTokens.map((t) => t.tok)).toEqual([
      'alice',
      'wasn',
      'parsequerysignals',
      'in',
      'sqlite_5',
    ]);
    expect(contentTokens.map((t) => t.tok)).toEqual([
      'alice',
      'parsequerysignals',
      'sqlite_5',
    ]);

    const alice = allTokens[0];
    expect(alice.isInitialCap).toBe(true);
    expect(alice.isMidSentenceCap).toBe(false);

    const camel = allTokens[2];
    expect(camel.hasInternalUpper).toBe(true);
    expect(camel.hasDigitOrUnderscore).toBe(false);

    const sqlite = allTokens[4];
    expect(sqlite.hasDigitOrUnderscore).toBe(true);
    expect(sqlite.hasInternalUpper).toBe(true);
    expect(sqlite.isMidSentenceCap).toBe(true);
  });

  it('scanBoundedFtsTokens bounds input on UTF-16 surrogate boundaries', () => {
    const emojiStr = 'a'.repeat(9) + '🚀' + 'tail';
    const { sample } = scanBoundedFtsTokens(emojiStr, 10);
    // Index 10 lands mid-surrogate pair, so safeUtf16Slice retreats to 9
    expect(sample).toBe('a'.repeat(9));
  });

  it('forEachFilteredWordToken supports early termination', () => {
    const seen: string[] = [];
    forEachFilteredWordToken("one two's three four", (_surface, lower) => {
      seen.push(lower);
      if (seen.length === 2) return false;
    });
    expect(seen).toEqual(['one', 'two']);
  });

  it('preserves exact set parity and disjoint composition for STRICT_QUERY_META_VERBS and TEMPORAL_RECALL_META_VERBS', () => {
    const PRIOR_STRICT_QUERY_META_VERBS = new Set([
      'mention', 'mentioned', 'mentions', 'say', 'said', 'tell', 'told', 'talk', 'talked',
      'discuss', 'discussed', 'remember', 'recall', 'happen', 'happened', 'recommend',
      'recommended', 'recommends', 'suggest', 'suggested', 'suggestions',
    ]);
    const PRIOR_TEMPORAL_RECALL_META_VERBS = new Set([
      'mention', 'mentioned', 'mentions', 'say', 'said', 'tell', 'told', 'happen', 'happened',
      'happening', 'talk', 'talked', 'discuss', 'discussed', 'remember', 'recall', 'log',
      'logged', 'record', 'recorded', 'occur', 'occurred',
    ]);

    expect(STRICT_QUERY_META_VERBS.size).toBe(21);
    expect(TEMPORAL_RECALL_META_VERBS.size).toBe(22);
    expect(Array.from(STRICT_QUERY_META_VERBS).sort()).toEqual(
      Array.from(PRIOR_STRICT_QUERY_META_VERBS).sort()
    );
    expect(Array.from(TEMPORAL_RECALL_META_VERBS).sort()).toEqual(
      Array.from(PRIOR_TEMPORAL_RECALL_META_VERBS).sort()
    );

    const groups = [
      BASE_QUERY_META_VERBS,
      STRICT_QUERY_EXTRA_META_VERBS,
      TEMPORAL_RECALL_EXTRA_META_VERBS,
    ];
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const overlap = Array.from(groups[i]).filter((w) => groups[j].has(w));
        expect(overlap).toEqual([]);
      }
    }
    expect(BASE_QUERY_META_VERBS.size).toBe(15);
    expect(STRICT_QUERY_EXTRA_META_VERBS.size).toBe(6);
    expect(TEMPORAL_RECALL_EXTRA_META_VERBS.size).toBe(7);
  });
});
