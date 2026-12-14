import { randomUUID } from 'crypto';
import { splitIntoPassages } from '../lib/condenser';
import { redactSecrets } from '../lib/redactSecrets';
import { resolveScope } from '../lib/scope';
import { Database, transaction } from '../lib/sqlite';
import { MONTH_NAMES } from '../lib/temporal';
import { STOPWORDS, safeUtf16Slice } from '../lib/textTokens';

export const MAX_EXTRACT_INPUT_CHARS = 8_000;
export const MAX_ENTITIES_PER_OBS = 12;
export const MAX_REPLACEMENT_TRANSITIONS_PER_OBS = 4;
export const MAX_REPLACED_BY_EDGES_PER_OBS = 5;
export const MAX_REPLACEMENT_SOURCE_DEGREE = 25;
const MAX_REPLACEMENT_RESPONSE_CHARS = 400;

export interface ExtractedEntity {
  name: string;
  entity_type: 'document' | 'tool' | 'topic';
}

export interface ReplacementTransition {
  oldSubject: string;
  newSubject: string;
}

const KNOWN_FILE_EXTS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rs',
  'go',
  'java',
  'kt',
  'swift',
  'rb',
  'php',
  'sh',
  'bash',
  'zsh',
  'sql',
  'md',
  'mdx',
  'json',
  'yml',
  'yaml',
  'toml',
  'xml',
  'html',
  'css',
  'scss',
  'less',
  'env',
  'ini',
  'conf',
  'cfg',
  'txt',
  'csv',
  'log',
  'db',
  'sqlite',
  'lock',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'proto',
  'graphql',
  'prisma',
]);

const KNOWN_EXT_PATTERN = Array.from(KNOWN_FILE_EXTS).join('|');

// Disjoint character sets on every repetition boundary -> O(n) linear matching, zero backtracking.
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const MULTI_SEG_PATH_RE =
  /(?:^|[\s"'`(\[,;:=])((?:\.\.?\/|\/)?(?:[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+){0,3}\/){1,10}[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+){0,3})(?=$|[\s"'`)\],;:!?]|\.(?=\s|$))/g;
const STANDALONE_FILE_RE = new RegExp(
  `(?:^|[\\s"'\`(\\[,;:=])([a-zA-Z0-9_-]+(?:\\.[a-zA-Z0-9_-]+){0,3}\\.(?:${KNOWN_EXT_PATTERN}))(?=$|[\\s"'\`)\\],;:!?]|\\.(?=\\s|$))`,
  'g'
);
const DOUBLE_QUOTED_RE = /(?:^|[\s(\[{,:;=])"([^"\r\n]{2,80})"(?=$|[\s)\]},.;:!?])/g;
const SINGLE_QUOTED_RE = /(?:^|[\s(\[{,:;=])'([^'\r\n]{2,80})'(?=$|[\s)\]},.;:!?])/g;
const SCOPED_PKG_RE =
  /(?:^|[\s"'`(\[,;:=])(@[a-z0-9][a-z0-9._-]{0,50}\/[a-z0-9][a-z0-9._-]{0,80})(?=$|[\s"'`)\],;:!?])/g;
const BACKTICK_IDENT_RE = /`([a-zA-Z@][a-zA-Z0-9_./:@-]{1,79})`/g;
const CAMEL_PASCAL_TOKEN_RE = /\b[a-zA-Z][a-zA-Z0-9]{3,79}\b/g;

const PURE_NUM_OR_DATE_RE = /^\d+(?:[./-]\d+)+$/;
const MIME_PREFIX_RE = /^(?:application|text|image|audio|video|font|multipart|model)\//i;
const REDACTED_ONLY_RE = /^\[REDACTED_[A-Z_]+\]$/;

const QUOTED_STOP_PHRASES = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'nan',
  'ok',
  'error',
  'warning',
  'info',
  'debug',
  'success',
  'failure',
  'none',
  'unknown',
  'project',
  'global',
  'object',
  'string',
  'number',
  'boolean',
  'array',
  'tool_call',
  'prompt',
  'response',
  'select',
  'insert',
  'update',
  'delete',
  'where',
  'from',
  'http',
  'https',
  'get',
  'post',
  'put',
  'patch',
]);

const TOOL_STOPWORDS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'this',
  'that',
  'with',
  'from',
  'into',
  'const',
  'return',
  'function',
  'async',
  'await',
  'import',
  'export',
  'default',
  'class',
  'interface',
  'string',
  'number',
  'boolean',
  'object',
  'array',
  'unknown',
  'never',
  'void',
  'promise',
  'error',
  'date',
  'math',
  'regexp',
  'record',
  'partial',
  'required',
  'readonly',
  'tostring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'tolocalestring',
  'toisostring',
  'tojson',
  'gettime',
  'foreach',
  'indexof',
  'startswith',
  'endswith',
  'includes',
  'substring',
  'charcodeat',
  'map',
  'set',
  'json',
  'http',
  'https',
]);

const PROPER_CONNECTORS = new Set(['of', 'the', 'and', 'for', 'in', 'on', '&']);
const DAY_MONTH_WORDS = new Set([
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  ...MONTH_NAMES,
]);
const RELATIVE_TIME_MODIFIERS = new Set([
  'last',
  'next',
  'this',
  'past',
  'coming',
  'early',
  'late',
  'mid',
  'morning',
  'afternoon',
  'evening',
  'night',
]);
const PROPER_NOISE_FIRST_WORDS = new Set([
  'user',
  'assistant',
  'system',
  'human',
  'agent',
  'model',
  'prompt',
  'response',
  'input',
  'output',
  'tool',
  'hello',
  'hi',
  'hey',
  'thanks',
  'thank',
  'please',
  'sorry',
  'sure',
  'here',
  'there',
  'getting',
  'quick',
  'next',
  'table',
  'summary',
  'overview',
  'introduction',
  'conclusion',
  'requirements',
  'verification',
  'results',
  'test',
  'tests',
  'step',
  'steps',
  'error',
  'warning',
  'caution',
  'important',
  'note',
  'tip',
  'example',
  'usage',
  'contact',
  'see',
  'use',
  'using',
  'try',
  'call',
  'check',
  'visit',
  'visited',
  'open',
  'read',
  'write',
  'verify',
  'ensure',
  'avoid',
  'ignore',
  'keep',
  'make',
  'set',
  'get',
  'find',
  'show',
  'list',
  'build',
  'run',
  'fix',
  'add',
  'update',
  'remove',
  'create',
  'delete',
]);
// Words that open a sentence capitalized without being part of a name ("Wow Dave", "Does Max",
// "When I'm"). They are stripped from the front of a capitalized run, never dropped mid-name.
const SENTENCE_OPENER_WORDS = new Set([
  // interjections, greetings and affirmations
  'absolutely', 'actually', 'ah', 'alright', 'aww', 'awesome', 'bet', 'bye', 'congrats',
  'congratulations', 'damn', 'definitely', 'glad', 'gosh', 'haha', 'hmm', 'hooray',
  'lol', 'nah', 'no', 'oh', 'ok', 'okay', 'omg', 'ooh', 'oops', 'ugh',
  'whoa', 'woah', 'woohoo', 'wow', 'yay', 'yeah', 'yep', 'yes', 'yo', 'yup',
  // conjunctions, prepositions and adverbs
  'about', 'after', 'again', 'also', 'although', 'always', 'and', 'anytime', 'as', 'at', 'because',
  'before', 'besides', 'but', 'by', 'during', 'even', 'finally', 'for', 'from', 'hopefully',
  'however', 'if', 'in', 'just', 'lately', 'like', 'maybe', 'now', 'on', 'once', 'or', 'perhaps',
  'recently', 'since', 'so', 'sometimes', 'still', 'than', 'then', 'though', 'to', 'today', 'tomorrow',
  'tonight', 'unless', 'until', 'well', 'when', 'whenever', 'while', 'with', 'yesterday', 'yet',
  // pronouns, determiners, question words and auxiliaries
  'am', 'any', 'are', 'can', 'could', 'did', 'do', 'does', 'had', 'has', 'have', 'he', 'her', 'his',
  'how', 'i', 'is', 'it', 'its', 'might', 'must', 'my', 'our', 'she', 'should', 'some', 'that',
  'their', 'these', 'they', 'this', 'those', 'was', 'we', 'were', 'what', 'where', 'which', 'who',
  'whose', 'why', 'would', 'you', 'your',
  // sentence-initial verbs
  'adding', 'believe', 'guess', 'knowing', 'speaking', 'think', 'thought',
]);
const PRONOUN_CONTRACTION_RE =
  /^(?:(?:i|you|he|she|it|we|they|that|this|there|here|what|who|where|how|when)'(?:m|ll|ve|d|re|s)|let's|[a-z]+n't)$/i;
const PROPER_NOISE_PHRASES = new Set([
  'good morning',
  'good afternoon',
  'good evening',
  'best regards',
  'thank you',
  'getting started',
  'next steps',
  'next actions',
  'quick start',
  'table of contents',
  'pull request',
  'code review',
  'error message',
  'stack trace',
  'test results',
]);

const SPEAKER_LINE_PREFIX_RE =
  /^\s*(?:User|Assistant|System|Human|Claude|Agent|Model|AI|Tool|Prompt|Response|Input|Output|Error|Warning|Note|Summary|Question|Answer)\s*:\s*/i;
const MARKDOWN_HEADING_PREFIX_RE = /^\s{0,6}#{1,6}\s+/;

function hasRecognizedFileExtension(value: string): boolean {
  const slashIdx = value.lastIndexOf('/');
  const base = slashIdx >= 0 ? value.slice(slashIdx + 1) : value;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
  const ext = base.slice(dotIdx + 1).toLowerCase();
  return KNOWN_FILE_EXTS.has(ext);
}

function normalizePathCandidate(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\.\//, '');
  if (cleaned.length < 2 || cleaned.length > 120) return null;
  if (PURE_NUM_OR_DATE_RE.test(cleaned)) return null;
  if (MIME_PREFIX_RE.test(cleaned)) return null;
  if (!/[a-zA-Z]/.test(cleaned)) return null;
  if (cleaned.startsWith('@')) return null;

  if (hasRecognizedFileExtension(cleaned)) {
    return cleaned;
  }

  // Without a recognized file extension, require >= 2 slashes (3+ segments) to avoid English X/Y pairs.
  let slashCount = 0;
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned.charCodeAt(i) === 47) slashCount++;
  }
  return slashCount >= 2 ? cleaned : null;
}

function isAcceptedQuotedTopic(phrase: string): boolean {
  if (phrase.length < 2 || phrase.length > 80) return false;
  if (/[{}\[\]\\<>]/.test(phrase)) return false;
  if (!/[a-zA-Z]/.test(phrase)) return false;

  const lower = phrase.toLowerCase();
  if (QUOTED_STOP_PHRASES.has(lower)) return false;
  if (normalizePathCandidate(phrase) !== null && (phrase.includes('/') || hasRecognizedFileExtension(phrase))) {
    return false;
  }

  const words = phrase.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const letterWords = words.filter((w) => /[a-zA-Z]/.test(w));
    return letterWords.length >= 2;
  }

  // Single-word quoted topic must be a capitalized identifier (not all-uppercase generic keyword)
  return /^[A-Z][a-zA-Z0-9_-]{1,}$/.test(phrase) && /[a-z]/.test(phrase);
}

function isCamelOrPascalSymbol(tok: string): boolean {
  if (tok.length < 4 || tok.length > 80) return false;
  if (TOOL_STOPWORDS.has(tok.toLowerCase())) return false;

  let upperCount = 0;
  let lowerCount = 0;
  for (let i = 0; i < tok.length; i++) {
    const code = tok.charCodeAt(i);
    if (code >= 65 && code <= 90) upperCount++;
    else if (code >= 97 && code <= 122) lowerCount++;
  }
  if (upperCount === 0 || lowerCount === 0) return false;

  const firstCode = tok.charCodeAt(0);
  if (firstCode >= 97 && firstCode <= 122) {
    // camelCase: starts lowercase, contains at least one uppercase letter
    return true;
  }
  // PascalCase: starts uppercase, require >= 2 uppercase letters to skip ordinary sentence-initial words
  return upperCount >= 2;
}

function isProperContentWord(word: string): { valid: boolean; hasLower: boolean } {
  if (word.length < 2 || word.length > 32) return { valid: false, hasLower: false };
  if (PRONOUN_CONTRACTION_RE.test(word)) return { valid: false, hasLower: false };
  const first = word.charCodeAt(0);
  if (first < 65 || first > 90) return { valid: false, hasLower: false };

  let hasLower = false;
  for (let i = 1; i < word.length; i++) {
    const c = word.charCodeAt(i);
    const isLower = c >= 97 && c <= 122;
    const isUpper = c >= 65 && c <= 90;
    const isDigit = c >= 48 && c <= 57;
    const isPunct = c === 45 || c === 39; // '-' or "'"
    if (isLower) hasLower = true;
    if (!isLower && !isUpper && !isDigit && !isPunct) {
      return { valid: false, hasLower: false };
    }
  }
  return { valid: true, hasLower };
}

function extractProperNounsFromText(text: string): string[] {
  const results: string[] = [];
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const strippedLine = rawLine
      .replace(MARKDOWN_HEADING_PREFIX_RE, '')
      .replace(SPEAKER_LINE_PREFIX_RE, '');
    if (!strippedLine) continue;

    // Split on sentence/clause delimiters so unrelated capitalized words across clauses don't merge.
    const clauses = strippedLine.split(/[.!?;:|()\[\]{},]+/);
    for (const clause of clauses) {
      if (!clause || clause.length < 4) continue;

      const tokens: Array<{ word: string; start: number; end: number }> = [];
      const wordRe = /[A-Za-z0-9&'-]+/g;
      let m: RegExpExecArray | null;
      while ((m = wordRe.exec(clause)) !== null) {
        tokens.push({ word: m[0], start: m.index, end: m.index + m[0].length });
      }
      if (tokens.length < 2) continue;

      let i = 0;
      let atClauseStart = true;
      while (i < tokens.length) {
        const firstInfo = isProperContentWord(tokens[i].word);
        const openerLower = tokens[i].word.toLowerCase();
        if (
          !firstInfo.valid ||
          PROPER_NOISE_FIRST_WORDS.has(openerLower) ||
          (atClauseStart && SENTENCE_OPENER_WORDS.has(openerLower))
        ) {
          if (!firstInfo.valid || !SENTENCE_OPENER_WORDS.has(openerLower)) atClauseStart = false;
          i++;
          continue;
        }

        atClauseStart = false;
        const seq: string[] = [tokens[i].word];
        const contentWords: string[] = [tokens[i].word];
        let hasAnyTitleLower = firstInfo.hasLower;
        let j = i + 1;

        while (j < tokens.length && contentWords.length < 5) {
          const gap = clause.slice(tokens[j - 1].end, tokens[j].start);
          if (!/^[ \t]+$/.test(gap)) break;

          const tok = tokens[j].word;
          const lowerTok = tok.toLowerCase();
          const info = isProperContentWord(tok);
          if (info.valid) {
            seq.push(tok);
            contentWords.push(tok);
            if (info.hasLower) hasAnyTitleLower = true;
            j++;
            continue;
          }

          // Optional internal connector followed immediately by another proper content word
          if (PROPER_CONNECTORS.has(lowerTok) && j + 1 < tokens.length) {
            const gapAfterConn = clause.slice(tokens[j].end, tokens[j + 1].start);
            const nextInfo = isProperContentWord(tokens[j + 1].word);
            if (/^[ \t]+$/.test(gapAfterConn) && nextInfo.valid) {
              seq.push(tok, tokens[j + 1].word);
              contentWords.push(tokens[j + 1].word);
              if (nextInfo.hasLower) hasAnyTitleLower = true;
              j += 2;
              continue;
            }
          }
          break;
        }

        if (contentWords.length >= 2 && hasAnyTitleLower) {
          const firstLower = contentWords[0].toLowerCase();
          const phrase = seq.join(' ');
          const phraseLower = phrase.toLowerCase();
          const isDayMonthCombo = contentWords.every((w) => {
            const lw = w.toLowerCase();
            return DAY_MONTH_WORDS.has(lw) || RELATIVE_TIME_MODIFIERS.has(lw);
          });
          const hasDayMonthWithRelative =
            contentWords.some((w) => DAY_MONTH_WORDS.has(w.toLowerCase())) &&
            contentWords.some((w) => RELATIVE_TIME_MODIFIERS.has(w.toLowerCase()));

          if (
            !PROPER_NOISE_FIRST_WORDS.has(firstLower) &&
            !PROPER_NOISE_PHRASES.has(phraseLower) &&
            !isDayMonthCombo &&
            !hasDayMonthWithRelative
          ) {
            results.push(phrase);
          }
        }

        i = Math.max(i + 1, j);
      }
    }
  }

  return results;
}

/**
 * Deterministically extracts deduplicated, secret-redacted entities across 5 categories
 * (explicit filePath, text file paths, quoted phrases, code/tool symbols, and proper nouns)
 * using strictly bounded linear-time regexes and token scans.
 */
export function extractDeterministicEntities(input: {
  kind?: string;
  filePath?: string | null;
  input?: string | null;
  output?: string | null;
}): ExtractedEntity[] {
  const candidates: ExtractedEntity[] = [];
  const seenLower = new Set<string>();

  const pushCandidate = (rawName: string, entityType: ExtractedEntity['entity_type']) => {
    if (candidates.length >= MAX_ENTITIES_PER_OBS) return;
    const redacted = redactSecrets(rawName).trim();
    if (redacted.length < 2 || redacted.length > 120) return;
    if (REDACTED_ONLY_RE.test(redacted)) return;
    const key = redacted.toLowerCase();
    if (seenLower.has(key)) return;
    seenLower.add(key);
    candidates.push({ name: redacted, entity_type: entityType });
  };

  // 1. Explicit filePath -> 'document'
  if (typeof input.filePath === 'string' && input.filePath.trim() !== '') {
    const boundedFilePath =
      input.filePath.length > 1024 ? safeUtf16Slice(input.filePath, 0, 1024) : input.filePath;
    const cleanedPath = redactSecrets(boundedFilePath).trim().replace(/^\.\//, '');
    if (cleanedPath.length >= 2 && cleanedPath.length <= 120 && !REDACTED_ONLY_RE.test(cleanedPath)) {
      pushCandidate(cleanedPath, 'document');
    }
  }

  const rawIn = typeof input.input === 'string' ? input.input : '';
  const rawOut = typeof input.output === 'string' ? input.output : '';
  const boundedIn =
    rawIn.length > MAX_EXTRACT_INPUT_CHARS
      ? safeUtf16Slice(rawIn, 0, MAX_EXTRACT_INPUT_CHARS)
      : rawIn;
  const boundedOut =
    rawOut.length > MAX_EXTRACT_INPUT_CHARS
      ? safeUtf16Slice(rawOut, 0, MAX_EXTRACT_INPUT_CHARS)
      : rawOut;

  const combinedRaw = [boundedIn, boundedOut].filter(Boolean).join('\n');
  if (!combinedRaw) {
    return candidates;
  }

  const bounded =
    combinedRaw.length > MAX_EXTRACT_INPUT_CHARS
      ? safeUtf16Slice(combinedRaw, 0, MAX_EXTRACT_INPUT_CHARS)
      : combinedRaw;
  const safeText = redactSecrets(bounded);
  const textNoUrls = safeText.replace(URL_RE, ' ');

  // 2. File paths in text -> 'document'
  for (const m of textNoUrls.matchAll(MULTI_SEG_PATH_RE)) {
    if (candidates.length >= MAX_ENTITIES_PER_OBS) return candidates;
    const normalized = normalizePathCandidate(m[1]);
    if (normalized) pushCandidate(normalized, 'document');
  }
  for (const m of textNoUrls.matchAll(STANDALONE_FILE_RE)) {
    if (candidates.length >= MAX_ENTITIES_PER_OBS) return candidates;
    const normalized = normalizePathCandidate(m[1]);
    if (normalized) pushCandidate(normalized, 'document');
  }

  // 3. Quoted titles / named phrases -> 'topic' (skip JSON keys followed by ':')
  for (const re of [DOUBLE_QUOTED_RE, SINGLE_QUOTED_RE]) {
    for (const m of textNoUrls.matchAll(re)) {
      if (candidates.length >= MAX_ENTITIES_PER_OBS) return candidates;
      const closeIdx = (m.index ?? 0) + m[0].length;
      if (/^\s*:/.test(textNoUrls.slice(closeIdx, closeIdx + 4))) continue;
      const phrase = m[1].trim();
      if (isAcceptedQuotedTopic(phrase)) {
        pushCandidate(phrase, 'topic');
      }
    }
  }

  // 4. Code / package / tool identifiers -> 'tool'
  for (const m of textNoUrls.matchAll(SCOPED_PKG_RE)) {
    if (candidates.length >= MAX_ENTITIES_PER_OBS) return candidates;
    pushCandidate(m[1], 'tool');
  }
  for (const m of textNoUrls.matchAll(BACKTICK_IDENT_RE)) {
    if (candidates.length >= MAX_ENTITIES_PER_OBS) return candidates;
    const tok = m[1].trim();
    if (TOOL_STOPWORDS.has(tok.toLowerCase())) continue;
    // Skip file paths handled by Category 2 (unless it is a scoped package)
    if (!tok.startsWith('@') && normalizePathCandidate(tok) !== null) continue;
    pushCandidate(tok, 'tool');
  }
  for (const m of textNoUrls.matchAll(CAMEL_PASCAL_TOKEN_RE)) {
    if (candidates.length >= MAX_ENTITIES_PER_OBS) return candidates;
    const tok = m[0];
    if (isCamelOrPascalSymbol(tok)) {
      pushCandidate(tok, 'tool');
    }
  }

  // 5. Capitalized multi-word proper nouns -> 'topic'
  for (const proper of extractProperNounsFromText(textNoUrls)) {
    if (candidates.length >= MAX_ENTITIES_PER_OBS) return candidates;
    pushCandidate(proper, 'topic');
  }

  return candidates;
}

const REPLACEMENT_INTERROGATIVE_START_RE =
  /^(?:what|which|who|where|when|why|how|do|does|did|is|are|was|were|can|could|should|would|will|have|has)\b/i;
// Full pre-match clause guard: rejects negation (including any *n't contraction), conditionals,
// and modals/planned intent anywhere in the clause before the transition verb.
const REPLACEMENT_BLOCKED_CLAUSE_RE =
  /\b(?:if|whether|unless|not|never|no|none|cannot|[a-z]+n['’]t|should|would|could|might|may(?:['’]ve|\s+(?:(?:already|also|well|even|actually|possibly|just)\s+){0,2}(?:have|be|not|switch|migrate|replace|move|transition))|plan(?:ning)?\s+to|going\s+to|want\s+to|need\s+to|consider(?:ing)?|thinking\s+(?:of|about)|about\s+to|trying\s+to)\b/i;
const REPLACEMENT_FROM_TO_RE =
  /\b(?:switched|migrated|transitioned|moved)\s{1,3}(?:(?:[a-zA-Z0-9_./:@`'\"-]{1,40})\s{1,3})?from\s{1,3}([`'\"a-zA-Z0-9_./:@-]{2,64})\s{1,3}to\s{1,3}([`'\"a-zA-Z0-9_./:@-]{2,64})/gi;
const REPLACEMENT_WITH_RE =
  /\breplaced\s{1,3}([`'\"a-zA-Z0-9_./:@-]{2,64})\s{1,3}with\s{1,3}([`'\"a-zA-Z0-9_./:@-]{2,64})/gi;
const REPLACEMENT_FENCE_LINE_RE = /^\s*(```|~~~)/;
const REPLACEMENT_DIFF_HEADER_OR_ADD_RE = /^(?:diff --git |@@ |\+\+\+ |--- |\+|-(?!\s))/;
const REPLACEMENT_DIFF_EVIDENCE_RE = /^(?:diff --git |@@ |\+\+\+ |--- |\+)/m;
const REPLACEMENT_TECH_CHAR_RE = /[/.:_\-@]/;
const REPLACEMENT_UPPER_RE = /[A-Z]/;
const REPLACEMENT_GENERIC_SUBJECTS = new Set([
  'it',
  'this',
  'that',
  'them',
  'here',
  'there',
  'old',
  'new',
  'current',
  'previous',
  'before',
  'after',
  'default',
  'local',
  'remote',
  'dev',
  'prod',
  'staging',
  'v1',
  'v2',
  'v3',
  'main',
  'master',
  'branch',
  'code',
  'file',
  'files',
  'config',
  'server',
  'client',
  'app',
  'service',
  'api',
  'db',
  'database',
  'model',
  'system',
  'tool',
  'package',
  'library',
  'version',
  'home',
  'work',
  'office',
  'city',
  'town',
  'state',
]);

function stripReplacementToken(raw: string): { value: string; wasQuoted: boolean } {
  const trimmed = raw.trim().replace(/[,.;:!?]+$/, '');
  const wasQuoted =
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"));
  const unquoted = trimmed.replace(/^[`'"]+|[`'"]+$/g, '').replace(/[,.;:!?]+$/, '');
  return { value: unquoted, wasQuoted };
}

function isValidReplacementSubject(value: string, wasQuoted: boolean, requireTechShape: boolean): boolean {
  if (value.length < 2 || value.length > 64) return false;
  if (PURE_NUM_OR_DATE_RE.test(value) || /^\d+$/.test(value)) return false;
  if (REDACTED_ONLY_RE.test(value)) return false;
  const lower = value.toLowerCase();
  if (
    STOPWORDS.has(lower) ||
    TOOL_STOPWORDS.has(lower) ||
    QUOTED_STOP_PHRASES.has(lower) ||
    REPLACEMENT_GENERIC_SUBJECTS.has(lower) ||
    DAY_MONTH_WORDS.has(lower)
  ) {
    return false;
  }
  if (!requireTechShape) return true;
  // Require a concrete technical identifier, capitalized proper noun, or explicitly quoted/backticked token
  // so plain conversational phrases ("switched from tea to coffee") never trigger false edges.
  return wasQuoted || REPLACEMENT_TECH_CHAR_RE.test(value) || REPLACEMENT_UPPER_RE.test(value);
}

function stripFencedBlocksAndDiffLines(text: string): string {
  const hasDiffEvidence = REPLACEMENT_DIFF_EVIDENCE_RE.test(text);
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let inFence = false;
  let fenceSeq = '';
  for (const line of lines) {
    const fenceMatch = REPLACEMENT_FENCE_LINE_RE.exec(line);
    if (fenceMatch) {
      const seq = fenceMatch[1];
      if (!inFence) {
        const restAfterOpen = line.slice(fenceMatch[0].length);
        // One-line triple-backtick span (e.g. ```npm test```) closes on the same line
        if (restAfterOpen.includes(seq)) {
          continue;
        }
        inFence = true;
        fenceSeq = seq;
      } else if (seq === fenceSeq) {
        inFence = false;
        fenceSeq = '';
      }
      continue;
    }
    if (inFence) continue;
    if (REPLACEMENT_DIFF_HEADER_OR_ADD_RE.test(line)) continue;
    // Only drop "- " lines when the text has unified-diff evidence so plain markdown bullets are preserved
    if (hasDiffEvidence && line.startsWith('- ')) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

function getPreMatchClause(sentence: string, matchIndex: number): string {
  const before = sentence.slice(0, matchIndex);
  const lastBoundary = Math.max(before.lastIndexOf(';'), before.lastIndexOf('\n'));
  return lastBoundary >= 0 ? before.slice(lastBoundary + 1) : before;
}

/**
 * Narrow deterministic extractor for explicit technical replacement transitions:
 *   - "switched/migrated/transitioned/moved [target] from X to Y"
 *   - "replaced X with Y"
 * Skips tool_call outputs, verbose assistant essays (>400 chars), fenced code blocks
 * (including unterminated fences), diff lines, interrogatives, conditionals/negations/modals,
 * and non-technical generic words.
 */
export function extractReplacementTransitions(input: {
  kind?: string;
  input?: string | null;
  output?: string | null;
}): ReplacementTransition[] {
  const kind = typeof input.kind === 'string' ? input.kind : '';
  if (kind === 'tool_call') return [];

  let sourceText = '';
  if (kind === 'prompt' || kind === '') {
    sourceText = typeof input.input === 'string' ? input.input : '';
  } else {
    const candidate =
      typeof input.output === 'string' && input.output.trim() !== ''
        ? input.output.trim()
        : typeof input.input === 'string'
          ? input.input.trim()
          : '';
    if (!candidate || candidate.length > MAX_REPLACEMENT_RESPONSE_CHARS) return [];
    sourceText = candidate;
  }

  if (!sourceText.trim()) return [];
  const bounded =
    sourceText.length > MAX_EXTRACT_INPUT_CHARS
      ? safeUtf16Slice(sourceText, 0, MAX_EXTRACT_INPUT_CHARS)
      : sourceText;
  const proseOnly = stripFencedBlocksAndDiffLines(redactSecrets(bounded));
  if (!proseOnly.trim()) return [];

  const passages = splitIntoPassages(proseOnly);
  const results: ReplacementTransition[] = [];
  const seen = new Set<string>();

  for (const passage of passages) {
    const sentence = passage.text.trim();
    if (!sentence || sentence.endsWith('?') || REPLACEMENT_INTERROGATIVE_START_RE.test(sentence)) {
      continue;
    }

    for (const re of [REPLACEMENT_FROM_TO_RE, REPLACEMENT_WITH_RE]) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(sentence)) !== null) {
        if (results.length >= MAX_REPLACEMENT_TRANSITIONS_PER_OBS) return results;
        const clausePrefix = getPreMatchClause(sentence, m.index);
        if (REPLACEMENT_BLOCKED_CLAUSE_RE.test(clausePrefix)) continue;

        const oldTok = stripReplacementToken(m[1]);
        const newTok = stripReplacementToken(m[2]);
        if (!isValidReplacementSubject(oldTok.value, oldTok.wasQuoted, true)) continue;
        if (!isValidReplacementSubject(newTok.value, newTok.wasQuoted, false)) continue;
        if (oldTok.value.toLowerCase() === newTok.value.toLowerCase()) continue;

        const key = `${oldTok.value.toLowerCase()}\0${newTok.value.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({ oldSubject: oldTok.value, newSubject: newTok.value });
      }
    }
  }

  return results;
}

/**
 * Extracts deterministic entities from an observation, deduplicates them against `entities`
 * using `idx_entities_dedup_user`, inserts missing rows directly (FTS5 triggers sync `fts_entities`
 * without enqueueing embeddings), links `entity_edges` (`relation = 'mentions'`) idempotently,
 * and emits narrow `replaced_by` edges for explicit technical transitions.
 */
export function extractAndLinkObservationEntities(
  db: Database,
  obs: {
    id: string;
    scope: string;
    project_id: string | null;
    user_id?: string | null;
    agent_id?: string | null;
    kind?: string;
    file_path?: string | null;
    input?: string | null;
    output?: string | null;
  }
): number {
  const scoped = resolveScope(obs.scope, obs.project_id);
  if (!scoped.ok) {
    return 0;
  }

  const extracted = extractDeterministicEntities({
    kind: obs.kind,
    filePath: obs.file_path,
    input: obs.input,
    output: obs.output,
  });
  const replacements = extractReplacementTransitions({
    kind: obs.kind,
    input: obs.input,
    output: obs.output,
  });
  if (extracted.length === 0 && replacements.length === 0) {
    return 0;
  }

  const dedupScopeKey = scoped.projectId ?? `__SCOPE__:${scoped.scope}`;
  const userId = typeof obs.user_id === 'string' && obs.user_id.trim() !== '' ? obs.user_id.trim() : null;
  const agentId = typeof obs.agent_id === 'string' && obs.agent_id.trim() !== '' ? obs.agent_id.trim() : null;

  return transaction(db, () => {
    const findExistingStmt = db.prepare(
      `
      SELECT id
      FROM entities
      WHERE COALESCE(project_id, '__SCOPE__:' || scope) = ?
        AND COALESCE(user_id, '') = ?
        AND entity_type = ?
        AND lower(name) = lower(?)
      LIMIT 1
      `
    );
    const insertEntityStmt = db.prepare(
      `
      INSERT INTO entities (
        id, scope, project_id, user_id, agent_id, entity_type, name,
        description, external_ref, metadata_json, embedding
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, '{"source":"deterministic_extractor"}', NULL)
      `
    );
    const insertEdgeStmt = db.prepare(
      `
      INSERT OR IGNORE INTO entity_edges (
        id, source_type, source_id, target_type, target_id, relation, metadata_json
      ) VALUES (?, 'entity', ?, 'observation', ?, 'mentions', NULL)
      `
    );

    let linkedCount = 0;
    for (const ent of extracted) {
      const existing = findExistingStmt.get(
        dedupScopeKey,
        userId ?? '',
        ent.entity_type,
        ent.name
      ) as
        | { id: string }
        | undefined;
      let entityId: string;
      if (existing) {
        entityId = existing.id;
      } else {
        entityId = `ent_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        insertEntityStmt.run(
          entityId,
          scoped.scope,
          scoped.projectId,
          userId,
          agentId,
          ent.entity_type,
          ent.name
        );
      }

      insertEdgeStmt.run(
        `edge_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        entityId,
        obs.id
      );
      linkedCount++;
    }

    if (replacements.length > 0) {
      // Canonical UTC ISO expression matching search.ts temporalExpr so event_at and created_at compare identically
      const obsEffectiveTsSql = (alias: string) =>
        `COALESCE(${alias}.event_at, strftime('%Y-%m-%dT%H:%M:%fZ', ${alias}.created_at, 'unixepoch'))`;

      const currentMeta = db
        .prepare(
          `SELECT rowid AS cur_rowid, ${obsEffectiveTsSql('observations')} AS cur_ts
           FROM observations WHERE id = ?`
        )
        .get(obs.id) as { cur_rowid: number; cur_ts: string } | undefined;

      if (currentMeta) {
        const findEntityByNameStmt = db.prepare(
          `
          SELECT id
          FROM entities
          WHERE COALESCE(project_id, '__SCOPE__:' || scope) = ?
            AND COALESCE(user_id, '') = ?
            AND lower(name) = lower(?)
          `
        );
        const findPriorByEntityStmt = db.prepare(
          `
          SELECT DISTINCT o.id, o.rowid AS obs_rowid,
            ${obsEffectiveTsSql('o')} AS obs_ts
          FROM entity_edges ee
          JOIN observations o ON o.id = ee.target_id
          WHERE ee.source_type = 'entity'
            AND ee.source_id = ?
            AND ee.target_type = 'observation'
            AND ee.relation = 'mentions'
            AND o.id != ?
            AND COALESCE(o.project_id, '__SCOPE__:' || o.scope) = ?
            AND COALESCE(o.user_id, '') = ?
            AND (
              ${obsEffectiveTsSql('o')} < ?
              OR (
                ${obsEffectiveTsSql('o')} = ?
                AND o.rowid < ?
              )
            )
          ORDER BY obs_ts DESC, obs_rowid DESC
          LIMIT ?
          `
        );
        const findPriorByFtsStmt = db.prepare(
          `
          SELECT o.id, o.rowid AS obs_rowid,
            ${obsEffectiveTsSql('o')} AS obs_ts
          FROM fts_observations
          JOIN observations o ON o.id = fts_observations.record_id
          WHERE fts_observations MATCH ?
            AND o.id != ?
            AND COALESCE(o.project_id, '__SCOPE__:' || o.scope) = ?
            AND COALESCE(o.user_id, '') = ?
            AND (
              ${obsEffectiveTsSql('o')} < ?
              OR (
                ${obsEffectiveTsSql('o')} = ?
                AND o.rowid < ?
              )
            )
          ORDER BY obs_ts DESC, obs_rowid DESC
          LIMIT ?
          `
        );
        const insertReplacedByStmt = db.prepare(
          `
          INSERT OR IGNORE INTO entity_edges (
            id, source_type, source_id, target_type, target_id, relation, metadata_json
          ) VALUES (?, 'observation', ?, 'observation', ?, 'replaced_by', ?)
          `
        );

        const degreeProbeLimit = MAX_REPLACEMENT_SOURCE_DEGREE + 1;
        const existingDetRow = db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM entity_edges
             WHERE source_type = 'observation'
               AND target_type = 'observation'
               AND target_id = ?
               AND relation = 'replaced_by'
               AND metadata_json LIKE '%"source":"deterministic_extractor"%'`
          )
          .get(obs.id) as { cnt: number } | undefined;
        let replacedByRemaining = Math.max(
          0,
          MAX_REPLACED_BY_EDGES_PER_OBS - (existingDetRow?.cnt ?? 0)
        );

        for (const rep of replacements) {
          if (replacedByRemaining <= 0) break;

          let priorIds: string[] = [];
          let hitDegreeCap = false;
          const matchingEntities = findEntityByNameStmt.all(
            dedupScopeKey,
            userId ?? '',
            rep.oldSubject
          ) as Array<{ id: string }>;

          if (matchingEntities.length > 0) {
            const priorById = new Map<string, { id: string; obs_ts: string; obs_rowid: number }>();
            for (const entRow of matchingEntities) {
              const rows = findPriorByEntityStmt.all(
                entRow.id,
                obs.id,
                dedupScopeKey,
                userId ?? '',
                currentMeta.cur_ts,
                currentMeta.cur_ts,
                currentMeta.cur_rowid,
                degreeProbeLimit
              ) as Array<{ id: string; obs_ts: string; obs_rowid: number }>;
              if (rows.length > MAX_REPLACEMENT_SOURCE_DEGREE) {
                hitDegreeCap = true;
                priorById.clear();
                break;
              }
              for (const r of rows) {
                if (!priorById.has(r.id)) {
                  priorById.set(r.id, r);
                }
              }
              if (priorById.size > MAX_REPLACEMENT_SOURCE_DEGREE) {
                hitDegreeCap = true;
                priorById.clear();
                break;
              }
            }
            if (!hitDegreeCap && priorById.size > 0) {
              priorIds = Array.from(priorById.values())
                .sort((a, b) => b.obs_ts.localeCompare(a.obs_ts) || b.obs_rowid - a.obs_rowid)
                .slice(0, replacedByRemaining)
                .map((r) => r.id);
            }
          }

          // Fall back to FTS5 when entity lookup yielded 0 prior rows (e.g. current obs just
          // created the entity row, or prior obs was never entity-linked), unless degree-capped.
          if (!hitDegreeCap && priorIds.length === 0) {
            const safePhrase = rep.oldSubject.replace(/"/g, '""');
            try {
              const ftsRows = findPriorByFtsStmt.all(
                `"${safePhrase}"`,
                obs.id,
                dedupScopeKey,
                userId ?? '',
                currentMeta.cur_ts,
                currentMeta.cur_ts,
                currentMeta.cur_rowid,
                degreeProbeLimit
              ) as Array<{ id: string; obs_ts: string; obs_rowid: number }>;
              if (ftsRows.length <= MAX_REPLACEMENT_SOURCE_DEGREE) {
                priorIds = ftsRows.slice(0, replacedByRemaining).map((r) => r.id);
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (!/fts5|syntax error|no such column|unterminated/i.test(msg)) {
                throw err;
              }
            }
          }

          if (priorIds.length > 0) {
            const metaJson = JSON.stringify({
              source: 'deterministic_extractor',
              old: rep.oldSubject,
              new: rep.newSubject,
            });
            for (const oldObsId of priorIds) {
              if (replacedByRemaining <= 0) break;
              const info = insertReplacedByStmt.run(
                `edge_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
                oldObsId,
                obs.id,
                metaJson
              );
              if (info.changes > 0) {
                linkedCount++;
                replacedByRemaining--;
              }
            }
          }
        }
      }
    }

    return linkedCount;
  })();
}
