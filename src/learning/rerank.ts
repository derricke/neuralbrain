/**
 * Cross-encoder second-stage reranker coupled directly to `BRAIN_EMBED`.
 *
 * Zero new config flags: reranking is always on whenever embeddings are enabled,
 * using a pinned model per `BRAIN_EMBED` tier:
 *   - `none`      → disabled (0 MB RAM, pure SQL/BM25)
 *   - `local`     → in-process CPU ONNX (`Xenova/ms-marco-MiniLM-L-6-v2`, quantized q8)
 *   - `local-gpu` → `/rerank` on `BRAIN_GPU_ENDPOINT` (`BAAI/bge-reranker-v2-m3`)
 *   - `remote`    → `/rerank` on `BRAIN_EMBED_ENDPOINT` / `BRAIN_ENDPOINT` (`BAAI/bge-reranker-v2-m3`)
 *   - `vendor`    → single structured-output ranking call on `gpt-4o-mini` (openai) or
 *                   `gemini-2.0-flash-lite` (google), returning only `{ index, score }` pairs
 *
 * Strictly fail-open: any network error, timeout, HTTP 4xx/5xx, or malformed payload
 * returns `null` so `hybridSearch()` preserves exact RRF order.
 */

import { VENDOR_API_KEY_ENV } from '../ai/config';
import { redactUrl } from '../ai/vendors';
import { logger } from '../lib/logger';
import {
  hasCustomEmbedder,
  loadTransformers,
  resolveEmbedderRecipe,
  resolveLocalGpuEndpoint,
  resolveModelCacheDir,
  resolveRemoteEndpointAndKey,
} from './embedding';
import type { EmbedTier } from './types';

// =============================================================================
// Pinned Models, Timeouts & Cooldown Constants
// =============================================================================
export const LOCAL_RERANK_MODEL_ID = 'Xenova/ms-marco-MiniLM-L-6-v2';
export const REMOTE_RERANK_MODEL_ID = 'BAAI/bge-reranker-v2-m3';
export const VENDOR_RERANK_MODELS = {
  openai: 'gpt-4o-mini',
  google: 'gemini-2.0-flash-lite',
} as const;

export const RERANK_REMOTE_TIMEOUT_MS = 1500;
export const RERANK_VENDOR_TIMEOUT_MS = 3000;
export const RERANK_LOCAL_TIMEOUT_MS = 3000;
export const RERANK_UNSUPPORTED_COOLDOWN_MS = 60_000;

const VENDOR_MAX_PASSAGES = 50;
const MAX_PASSAGE_CHARS = 512;
const VENDOR_MAX_TOKENS = 1000;
const UNSUPPORTED_HTTP_STATUSES = new Set([400, 404, 405, 422, 501]);

export type RerankVendor = keyof typeof VENDOR_RERANK_MODELS;

export interface RerankScore {
  index: number;
  score: number;
}

export interface RerankOptions {
  timeoutMs?: number;
}

export interface ResolvedRerankerConfig {
  tier: EmbedTier;
  model: string | null;
  endpoint: string | null;
  vendor: RerankVendor | null;
}

export type CustomRerankerFn = (
  query: string,
  passages: string[]
) => Promise<RerankScore[] | null>;

// =============================================================================
// Module State (lazy singletons, test hooks, unsupported-endpoint cooldown)
// =============================================================================
let customRerankerFn: CustomRerankerFn | null = null;

interface LocalRerankerBundle {
  tokenizer: any;
  model: any;
}
let localRerankerPromise: Promise<LocalRerankerBundle> | null = null;

const unsupportedEndpointCooldown = new Map<string, number>();

export function setCustomReranker(fn: CustomRerankerFn | null): void {
  customRerankerFn = fn;
}

export function resetRerankerState(): void {
  customRerankerFn = null;
  localRerankerPromise = null;
  unsupportedEndpointCooldown.clear();
}

function buildCooldownKey(endpoint: string, model: string): string {
  return `${endpoint}::${model}`;
}

function isEndpointOnCooldown(endpoint: string, model: string): boolean {
  const cooldownKey = buildCooldownKey(endpoint, model);
  const expiresAt = unsupportedEndpointCooldown.get(cooldownKey);
  if (expiresAt === undefined) return false;
  if (Date.now() < expiresAt) return true;
  unsupportedEndpointCooldown.delete(cooldownKey);
  return false;
}

/**
 * Fast synchronous check for whether the reranker can run right now.
 * Avoids building candidate passages when reranking is disabled, mocked out,
 * or cooling down after an unsupported-endpoint response (e.g. HTTP 404/422).
 */
export function isRerankerAvailable(): boolean {
  if (customRerankerFn !== null) {
    return true;
  }

  let config: ResolvedRerankerConfig;
  try {
    config = resolveRerankerConfig();
  } catch {
    return false;
  }

  if (config.tier === 'none') {
    return false;
  }

  if (config.tier === 'local' && hasCustomEmbedder()) {
    return false;
  }

  if (config.tier === 'local-gpu' || config.tier === 'remote') {
    if (!config.endpoint || !config.model) {
      return false;
    }
    if (isEndpointOnCooldown(config.endpoint, config.model)) {
      return false;
    }
  }

  return true;
}

// =============================================================================
// Config Resolution & Score Calibration
// =============================================================================
export function resolveRerankerConfig(): ResolvedRerankerConfig {
  const recipe = resolveEmbedderRecipe();

  switch (recipe.embed_tier) {
    case 'none':
      return { tier: 'none', model: null, endpoint: null, vendor: null };
    case 'local':
      return { tier: 'local', model: LOCAL_RERANK_MODEL_ID, endpoint: null, vendor: null };
    case 'local-gpu':
      return {
        tier: 'local-gpu',
        model: REMOTE_RERANK_MODEL_ID,
        endpoint: resolveLocalGpuEndpoint(),
        vendor: null,
      };
    case 'remote':
      return {
        tier: 'remote',
        model: REMOTE_RERANK_MODEL_ID,
        endpoint: resolveRemoteEndpointAndKey().endpoint,
        vendor: null,
      };
    case 'vendor': {
      const rawVendor = (process.env.BRAIN_VENDOR || 'google').toLowerCase().trim();
      const vendor: RerankVendor = rawVendor === 'google' ? 'google' : 'openai';
      return {
        tier: 'vendor',
        model: VENDOR_RERANK_MODELS[vendor],
        endpoint: null,
        vendor,
      };
    }
  }
}

export function sigmoid(logit: number): number {
  if (!Number.isFinite(logit)) return 0;
  if (logit >= 0) {
    const z = Math.exp(-logit);
    return 1 / (1 + z);
  }
  const z = Math.exp(logit);
  return z / (1 + z);
}

export function calibrateRerankScore(rawScore: number, isLogit: boolean): number {
  if (!Number.isFinite(rawScore)) return 0;
  if (isLogit) return sigmoid(rawScore);
  return Math.max(0, Math.min(1, rawScore));
}

function boundPassage(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_PASSAGE_CHARS ? trimmed.slice(0, MAX_PASSAGE_CHARS) : trimmed;
}

function calibrateScoreList(rawScores: RerankScore[], forceLogit = false): RerankScore[] {
  const isLogit =
    forceLogit || rawScores.some((item) => item.score < 0 || item.score > 1);
  return rawScores.map((item) => ({
    index: item.index,
    score: calibrateRerankScore(item.score, isLogit),
  }));
}

// =============================================================================
// Tier 1: In-Process CPU ONNX (`BRAIN_EMBED=local`)
// =============================================================================
async function getLocalReranker(modelId: string): Promise<LocalRerankerBundle> {
  if (!localRerankerPromise) {
    localRerankerPromise = (async () => {
      const transformers = await loadTransformers();
      const cacheDir = resolveModelCacheDir();
      if (cacheDir && transformers.env) {
        transformers.env.cacheDir = cacheDir;
      }
      const [tokenizer, model] = await Promise.all([
        transformers.AutoTokenizer.from_pretrained(modelId),
        transformers.AutoModelForSequenceClassification.from_pretrained(modelId, {
          dtype: 'q8',
        }),
      ]);
      return { tokenizer, model };
    })().catch((err) => {
      localRerankerPromise = null;
      throw err;
    });
  }
  return localRerankerPromise;
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`rerank timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runLocalOnnxRerank(
  query: string,
  passages: string[],
  modelId: string,
  timeoutMs: number
): Promise<RerankScore[] | null> {
  const { tokenizer, model } = await runWithTimeout(getLocalReranker(modelId), timeoutMs);
  const queries = passages.map(() => query);
  const inputs = tokenizer(queries, {
    text_pair: passages,
    padding: true,
    truncation: true,
  });

  const output = await runWithTimeout(Promise.resolve(model(inputs)), timeoutMs);
  const logits = output?.logits;
  const rawData: ArrayLike<number> | undefined = logits?.data;
  if (!rawData || rawData.length === 0) {
    return null;
  }

  const dims: number[] = Array.isArray(logits?.dims) ? logits.dims : [];
  const numLabels = dims.length >= 2 && dims[1] > 0 ? dims[1] : 1;
  const scores: RerankScore[] = [];

  for (let i = 0; i < passages.length; i++) {
    const offset = i * numLabels;
    const logitIdx = numLabels >= 2 ? offset + 1 : offset;
    if (logitIdx >= rawData.length) break;
    const logit = Number(rawData[logitIdx]);
    if (Number.isFinite(logit)) {
      scores.push({ index: i, score: sigmoid(logit) });
    }
  }

  return scores.length > 0 ? scores : null;
}

// =============================================================================
// Tier 2 & 3: HTTP `/rerank` (`BRAIN_EMBED=local-gpu` | `BRAIN_EMBED=remote`)
// =============================================================================
async function runHttpRerank(
  tier: 'local-gpu' | 'remote',
  endpoint: string,
  apiKey: string | null,
  model: string,
  query: string,
  passages: string[],
  timeoutMs: number
): Promise<RerankScore[] | null> {
  const cooldownKey = buildCooldownKey(endpoint, model);
  if (isEndpointOnCooldown(endpoint, model)) {
    return null;
  }

  const url = `${endpoint}/rerank`;
  const safeUrl = redactUrl(url);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey && apiKey !== 'no-key') {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      query,
      documents: passages,
      return_documents: false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    let isUnsupported = UNSUPPORTED_HTTP_STATUSES.has(response.status);
    if (!isUnsupported && response.status === 500 && typeof response.text === 'function') {
      try {
        const errBody = await response.text();
        if (
          /model[^\n]{0,80}(?:not\s+found|not\s+loaded|not\s+supported)|unknown\s+model/i.test(
            errBody
          )
        ) {
          isUnsupported = true;
        }
      } catch {
        // Ignore body read failures; fall through to standard error handling.
      }
    }
    if (isUnsupported) {
      unsupportedEndpointCooldown.set(cooldownKey, Date.now() + RERANK_UNSUPPORTED_COOLDOWN_MS);
      logger.warn(
        {
          tier,
          endpoint: safeUrl,
          model,
          status: response.status,
          cooldown_ms: RERANK_UNSUPPORTED_COOLDOWN_MS,
        },
        'rerank endpoint unavailable; cooling down and falling back to RRF'
      );
      return null;
    }
    throw new Error(`HTTP ${response.status} ${response.statusText} from ${safeUrl}`);
  }

  const json = (await response.json()) as any;
  const rawResults = Array.isArray(json?.results)
    ? json.results
    : Array.isArray(json?.data)
      ? json.data
      : null;

  if (!rawResults || rawResults.length === 0) {
    return null;
  }

  const parsed: RerankScore[] = [];
  const seen = new Set<number>();
  for (const entry of rawResults) {
    const idx = entry?.index;
    const rawScore =
      typeof entry?.relevance_score === 'number'
        ? entry.relevance_score
        : typeof entry?.score === 'number'
          ? entry.score
          : NaN;
    if (
      typeof idx === 'number' &&
      Number.isInteger(idx) &&
      idx >= 0 &&
      idx < passages.length &&
      !seen.has(idx) &&
      Number.isFinite(rawScore)
    ) {
      seen.add(idx);
      parsed.push({ index: idx, score: rawScore });
    }
  }

  return parsed.length > 0 ? calibrateScoreList(parsed) : null;
}

// =============================================================================
// Tier 4: Vendor Structured-Output Reranking (`BRAIN_EMBED=vendor`)
// =============================================================================
const VENDOR_RERANK_SYSTEM_PROMPT =
  'You are a relevance scorer. Given a search query and numbered candidate passages, ' +
  'score each passage for how directly it answers or relates to the query on a scale from 0.0 (irrelevant) to 1.0 (exact match). ' +
  'Return ONLY a JSON object of the form {"scores":[{"index":0,"score":0.85},...]} with no extra commentary.';

function buildVendorRerankUserPrompt(query: string, passages: string[]): string {
  const lines = [`Query: ${query}`, '', 'Passages:'];
  for (let i = 0; i < passages.length; i++) {
    lines.push(`[${i}] ${passages[i].replace(/\s+/g, ' ').trim()}`);
  }
  return lines.join('\n');
}

function parseVendorRerankJson(rawText: string, passageCount: number): RerankScore[] | null {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: any;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.scores)
      ? parsed.scores
      : Array.isArray(parsed?.results)
        ? parsed.results
        : null;

  if (!list || list.length === 0) return null;

  const out: RerankScore[] = [];
  const seen = new Set<number>();
  for (const item of list) {
    const idx = item?.index;
    const score = item?.score;
    if (
      typeof idx === 'number' &&
      Number.isInteger(idx) &&
      idx >= 0 &&
      idx < passageCount &&
      !seen.has(idx) &&
      typeof score === 'number' &&
      Number.isFinite(score)
    ) {
      seen.add(idx);
      out.push({ index: idx, score: calibrateRerankScore(score, false) });
    }
  }

  return out.length > 0 ? out : null;
}

async function runVendorRerank(
  vendor: RerankVendor,
  model: string,
  query: string,
  passages: string[],
  timeoutMs: number
): Promise<RerankScore[] | null> {
  const envName = VENDOR_API_KEY_ENV[vendor];
  const apiKey = process.env[envName]?.trim();
  if (!apiKey) {
    logger.warn({ vendor, env: envName }, 'vendor rerank skipped: missing API key');
    return null;
  }

  const cappedPassages = passages.slice(0, VENDOR_MAX_PASSAGES);
  const userPrompt = buildVendorRerankUserPrompt(query, cappedPassages);

  if (vendor === 'openai') {
    const url = 'https://api.openai.com/v1/chat/completions';
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: VENDOR_MAX_TOKENS,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: VENDOR_RERANK_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      throw new Error(`OpenAI rerank returned HTTP ${response.status} ${response.statusText}`);
    }
    const json = (await response.json()) as any;
    const content = json?.choices?.[0]?.message?.content;
    return parseVendorRerankJson(content, cappedPassages.length);
  }

  // Google Gemini structured JSON output
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: VENDOR_RERANK_SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: VENDOR_MAX_TOKENS,
        responseMimeType: 'application/json',
      },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`Google rerank returned HTTP ${response.status} ${response.statusText}`);
  }
  const json = (await response.json()) as any;
  const parts = Array.isArray(json?.candidates?.[0]?.content?.parts)
    ? json.candidates[0].content.parts
    : [];
  const content = parts
    .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
    .join('');
  return parseVendorRerankJson(content, cappedPassages.length);
}

// =============================================================================
// Public Entry Point
// =============================================================================
export async function rerankPassages(
  query: string,
  passages: string[],
  options?: RerankOptions
): Promise<RerankScore[] | null> {
  const cleanQuery = typeof query === 'string' ? query.trim() : '';
  if (!cleanQuery || !Array.isArray(passages) || passages.length === 0) {
    return null;
  }

  let config: ResolvedRerankerConfig;
  try {
    config = resolveRerankerConfig();
  } catch (err) {
    logger.warn(
      { error: err instanceof Error ? err.message : String(err) },
      'rerank config resolution failed; falling back to RRF'
    );
    return null;
  }

  if (config.tier === 'none') {
    return null;
  }

  const boundedPassages = passages.map(boundPassage);

  if (customRerankerFn) {
    try {
      const custom = await customRerankerFn(cleanQuery, boundedPassages);
      if (!custom || custom.length === 0) return null;
      const valid = custom.filter(
        (item) =>
          typeof item?.index === 'number' &&
          Number.isInteger(item.index) &&
          item.index >= 0 &&
          item.index < boundedPassages.length &&
          typeof item?.score === 'number' &&
          Number.isFinite(item.score)
      );
      return valid.length > 0 ? calibrateScoreList(valid) : null;
    } catch (err) {
      logger.warn(
        { error: err instanceof Error ? err.message : String(err) },
        'custom reranker failed; falling back to RRF'
      );
      return null;
    }
  }

  // When a test mocks the embedder via setCustomEmbedder() without mocking the
  // reranker, skip loading the real in-process ONNX cross-encoder.
  if (config.tier === 'local' && hasCustomEmbedder()) {
    return null;
  }

  try {
    switch (config.tier) {
      case 'local':
        return await runLocalOnnxRerank(
          cleanQuery,
          boundedPassages,
          config.model!,
          options?.timeoutMs ?? RERANK_LOCAL_TIMEOUT_MS
        );
      case 'local-gpu':
        return await runHttpRerank(
          'local-gpu',
          config.endpoint!,
          null,
          config.model!,
          cleanQuery,
          boundedPassages,
          options?.timeoutMs ?? RERANK_REMOTE_TIMEOUT_MS
        );
      case 'remote': {
        const { endpoint, apiKey } = resolveRemoteEndpointAndKey();
        return await runHttpRerank(
          'remote',
          endpoint,
          apiKey,
          config.model!,
          cleanQuery,
          boundedPassages,
          options?.timeoutMs ?? RERANK_REMOTE_TIMEOUT_MS
        );
      }
      case 'vendor':
        return await runVendorRerank(
          config.vendor!,
          config.model!,
          cleanQuery,
          boundedPassages,
          options?.timeoutMs ?? RERANK_VENDOR_TIMEOUT_MS
        );
    }
  } catch (err) {
    logger.warn(
      {
        tier: config.tier,
        model: config.model,
        error: err instanceof Error ? err.message : String(err),
      },
      'rerank failed; falling back to RRF'
    );
    return null;
  }
}
