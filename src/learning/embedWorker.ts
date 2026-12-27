import { QdrantClient } from '@qdrant/js-client-rest';
import crypto from 'crypto';
import {
  alignUtf16End,
  alignUtf16Start,
  splitIntoPassages,
  type PassageSpan,
} from '../lib/condenser';
import { getDb } from '../lib/db';
import { logger } from '../lib/logger';
import { formatUtcDatePrefix, parseTimestampMs } from '../lib/recurrence';
import { getProjectAncestors } from '../lib/scope';
import {
  claimEmbedQueue,
  clearEmbedQueueTarget,
  enqueueForEmbedding,
  getPendingEmbedCount,
  markEmbedDone,
  markEmbedFailed,
  recoverStaleRunningEmbeds,
  releaseEmbedClaim,
  type EmbedRecordType,
} from '../memory/embedQueueStore';
import {
  buildTrajectoryEmbeddingText,
  embedDocument,
  embedDocuments,
  isEmbedderUnavailableError,
  resolveEmbedderRecipe,
  serializeEmbedding,
} from './embedding';
import { commitStoreMeta, getStoreMeta, verifyOrCreateStoreMeta } from './storeMeta';
import { extractAndLinkObservationEntities } from './deterministicExtractor';
import { transaction } from '../lib/sqlite';

export interface DrainOptions {
  target?: string;
  batchSize?: number;
  maxBatches?: number;
  client?: QdrantClient;
  skipSqliteBlobUpdate?: boolean;
  onVectorsComputed?: (vectors: Array<{ id: string; record_type: EmbedRecordType; blob: Buffer }>) => void;
}

export interface ReembedStatus {
  status: 'idle' | 'running' | 'completed' | 'failed';
  collection: string | null;
  total: number;
  processed: number;
  failed: number;
  started_at: number | null;
  completed_at: number | null;
  error: string | null;
}

let activeReembedStatus: ReembedStatus = {
  status: 'idle',
  collection: null,
  total: 0,
  processed: 0,
  failed: 0,
  started_at: null,
  completed_at: null,
  error: null,
};

export function getReembedStatus(): ReembedStatus {
  return { ...activeReembedStatus };
}

/** How long a status probe waits for Qdrant before reporting it offline. */
export const QDRANT_PROBE_TIMEOUT_MS = 2000;

/**
 * Status-only check: is Qdrant answering? Used by /health and the dashboard.
 *
 * It uses its own client with a short request timeout. The shared client keeps
 * the library default (300 s), which is right for real work but made /health
 * hang for ~10 s whenever Qdrant was unreachable without refusing the
 * connection (e.g. a docker-mode Qdrant whose port is not published). A health
 * check that hangs is worse than one that says "offline".
 */
export async function probeQdrant(timeoutMs: number = QDRANT_PROBE_TIMEOUT_MS): Promise<'ok' | 'offline'> {
  const url = process.env.QDRANT_URL || 'http://localhost:6333';
  const apiKey = process.env.QDRANT_API_KEY?.trim() || undefined;
  try {
    const client = new QdrantClient({ url, apiKey, checkCompatibility: false, timeout: timeoutMs });
    const collections = await client.getCollections();
    return collections ? 'ok' : 'offline';
  } catch {
    return 'offline';
  }
}

let cachedQdrantClient: { url: string; apiKey: string | undefined; client: QdrantClient } | null =
  null;

export function getQdrantClient(): QdrantClient | null {
  const url = process.env.QDRANT_URL || 'http://localhost:6333';
  const apiKey = process.env.QDRANT_API_KEY?.trim() || undefined;
  if (
    cachedQdrantClient &&
    cachedQdrantClient.url === url &&
    cachedQdrantClient.apiKey === apiKey
  ) {
    return cachedQdrantClient.client;
  }
  try {
    const client = new QdrantClient({ url, apiKey, checkCompatibility: false });
    cachedQdrantClient = { url, apiKey, client };
    return client;
  } catch (err) {
    logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'failed to construct QdrantClient');
    return null;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Qdrant only accepts unsigned integers or UUIDs as point IDs.
 * Map non-UUID record IDs (e.g. note_*, obs_*, sum_*) deterministically to a UUID
 * while storing the original record_id in the point payload.
 */
export function toQdrantPointId(recordId: string): string {
  if (UUID_RE.test(recordId)) return recordId;
  const hex = crypto.createHash('sha256').update(recordId).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Computes an L2-normalized mean centroid across chunk embeddings for single-BLOB SQLite persistence.
 */
export function computeL2NormalizedMeanVector(vectors: number[][]): number[] {
  if (vectors.length === 0) return [];
  if (vectors.length === 1) return vectors[0];

  const dim = vectors[0].length;
  if (dim === 0) return vectors[0];

  const sum = new Array<number>(dim).fill(0);
  let usedCount = 0;
  for (const vec of vectors) {
    if (!Array.isArray(vec) || vec.length !== dim) continue;
    usedCount++;
    for (let i = 0; i < dim; i++) {
      sum[i] += vec[i];
    }
  }
  if (usedCount === 0) return vectors[0];

  let sumSq = 0;
  for (let i = 0; i < dim; i++) {
    sumSq += sum[i] * sum[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-12) {
    const out = new Array<number>(dim);
    for (let i = 0; i < dim; i++) {
      out[i] = sum[i] / norm;
    }
    return out;
  }
  return vectors[0];
}

const DELETE_BATCH_SIZE = 500;
const UPSERT_BATCH_SIZE = 500;

export const OBS_CHUNK_THRESHOLD_CHARS = 280;
export const OBS_CHUNK_TARGET_MIN_CHARS = 150;
export const OBS_CHUNK_TARGET_MAX_CHARS = 300;
export const OBS_MAX_CHUNKS = 16;

export interface ObservationChunk {
  idx: number;
  start: number;
  end: number;
  text: string;
}

const LEADING_DATE_PREFIX_RE = /^\[\d{4}-\d{2}-\d{2}\]/;

/**
 * Builds clean observation text for dense embedding without synthetic kind/field wrappers.
 */
export function buildObservationEmbedText(obs: {
  event_at?: string | null;
  tool_name?: string | null;
  file_path?: string | null;
  input?: string | null;
  output?: string | null;
}): string {
  const body = [obs.input, obs.output]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean)
    .join('\n');

  const toolName = typeof obs.tool_name === 'string' ? obs.tool_name.trim() : '';
  const filePath = typeof obs.file_path === 'string' ? obs.file_path.trim() : '';
  const headerParts = [toolName, filePath].filter(Boolean);
  const header = headerParts.length > 0 ? `[${headerParts.join(' ')}]` : '';
  const core = [header, body].filter(Boolean).join('\n');

  const datePrefix = typeof obs.event_at === 'string' ? formatUtcDatePrefix(obs.event_at) : null;
  if (datePrefix && !LEADING_DATE_PREFIX_RE.test(core)) {
    return core ? `[${datePrefix}] ${core}` : `[${datePrefix}]`;
  }
  return core;
}

function splitOversizedObservationSpan(
  text: string,
  span: PassageSpan,
  out: PassageSpan[]
): void {
  if (span.end - span.start <= OBS_CHUNK_TARGET_MAX_CHARS) {
    out.push(span);
    return;
  }

  let cur = span.start;
  const limitEnd = span.end;
  while (cur < limitEnd) {
    if (limitEnd - cur <= OBS_CHUNK_TARGET_MAX_CHARS) {
      let s = cur;
      let e = limitEnd;
      while (s < e && /\s/.test(text[s])) s++;
      while (e > s && /\s/.test(text[e - 1])) e--;
      s = alignUtf16Start(text, s);
      e = alignUtf16End(text, e, s);
      if (e > s) {
        out.push({ start: s, end: e, text: text.slice(s, e) });
      }
      break;
    }

    const maxEnd = Math.min(limitEnd, cur + OBS_CHUNK_TARGET_MAX_CHARS);
    const minBreak = Math.min(maxEnd, cur + OBS_CHUNK_TARGET_MIN_CHARS);
    let splitAt = -1;
    for (let i = maxEnd; i >= minBreak; i--) {
      if (/\s/.test(text[i])) {
        splitAt = i;
        break;
      }
    }
    if (splitAt === -1) {
      const safeEnd = alignUtf16End(text, maxEnd, cur);
      splitAt = safeEnd > cur ? safeEnd : Math.min(limitEnd, alignUtf16Start(text, maxEnd));
    }

    let segEnd = splitAt;
    while (segEnd > cur && /\s/.test(text[segEnd - 1])) segEnd--;
    segEnd = alignUtf16End(text, segEnd, cur);
    if (segEnd > cur) {
      out.push({ start: cur, end: segEnd, text: text.slice(cur, segEnd) });
    }
    cur = alignUtf16Start(text, splitAt);
    while (cur < limitEnd && /\s/.test(text[cur])) cur++;
  }
}

/**
 * Splits long observation embed text into 150-300 char overlapping passage chunks
 * while preserving exact offsets and tail facts when capped at OBS_MAX_CHUNKS.
 */
export function chunkObservationText(text: string): ObservationChunk[] {
  if (!text || text.length <= OBS_CHUNK_THRESHOLD_CHARS) {
    return [{ idx: 0, start: 0, end: text ? text.length : 0, text: text || '' }];
  }

  const rawPassages = splitIntoPassages(text);
  if (rawPassages.length === 0) {
    return [{ idx: 0, start: 0, end: text.length, text }];
  }

  const spans: PassageSpan[] = [];
  for (const p of rawPassages) {
    splitOversizedObservationSpan(text, p, spans);
  }
  if (spans.length === 0) {
    return [{ idx: 0, start: 0, end: text.length, text }];
  }

  const rawChunks: Array<{ start: number; end: number; text: string }> = [];
  let i = 0;
  while (i < spans.length) {
    const first = i;
    let last = i;
    while (last + 1 < spans.length) {
      const candidateLen = spans[last + 1].end - spans[first].start;
      const currentLen = spans[last].end - spans[first].start;
      const count = last - first + 1;
      if (
        candidateLen <= OBS_CHUNK_TARGET_MAX_CHARS &&
        (currentLen < OBS_CHUNK_TARGET_MIN_CHARS || count < 2)
      ) {
        last++;
      } else {
        break;
      }
    }
    const start = spans[first].start;
    const end = spans[last].end;
    rawChunks.push({ start, end, text: text.slice(start, end) });
    if (last === spans.length - 1) {
      break;
    }
    i = last > first ? last : last + 1;
  }

  const selected =
    rawChunks.length > OBS_MAX_CHUNKS
      ? [...rawChunks.slice(0, OBS_MAX_CHUNKS - 1), rawChunks[rawChunks.length - 1]]
      : rawChunks;

  return selected.map((c, idx) => ({
    idx,
    start: c.start,
    end: c.end,
    text: c.text,
  }));
}

/**
 * Safely delete points from Qdrant by record_id payload filter (batched in slices of 500).
 * Never throws — logs warnings on error or skips if Qdrant is unreachable / embedder tier is none.
 */
export async function deleteQdrantPoints(
  ids: string[],
  client?: QdrantClient | null
): Promise<void> {
  const cleanIds = Array.isArray(ids)
    ? ids.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    : [];
  if (cleanIds.length === 0) return;
  try {
    const recipe = resolveEmbedderRecipe();
    if (recipe.embed_tier === 'none') return;

    const qdrant = client !== undefined ? client : getQdrantClient();
    if (!qdrant) return;

    const collection = getStoreMeta()?.qdrant_alias || 'brain';
    for (let i = 0; i < cleanIds.length; i += DELETE_BATCH_SIZE) {
      const batch = cleanIds.slice(i, i + DELETE_BATCH_SIZE);
      await qdrant.delete(collection, {
        filter: {
          must: [{ key: 'record_id', match: { any: batch } }],
        },
      });
    }
    logger.debug({ count: cleanIds.length, collection }, 'deleted points from qdrant');
  } catch (err) {
    logger.warn(
      {
        count: cleanIds.length,
        error: err instanceof Error ? err.message : String(err),
      },
      'failed to delete points from qdrant (ignored to preserve sqlite source of truth)'
    );
  }
}

const EMBEDDING_TABLE_BY_TYPE: Partial<Record<EmbedRecordType, string>> = {
  trajectory: 'trajectories',
  note: 'notes',
  summary: 'summaries',
  entity: 'entities',
  action: 'actions',
};

function toUnixSeconds(raw: unknown): number {
  const ms = parseTimestampMs(raw);
  return ms !== null ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
}

let isDrainRunning = false;

// The worker retries every few seconds, so an outage is logged once, not per tick.
let embedderOutageLogged = false;

function logEmbedderUnavailable(target: string, error: string): void {
  if (embedderOutageLogged) return;
  embedderOutageLogged = true;
  logger.error({ target, error }, 'embedder unavailable; queue left pending');
}

export async function drainEmbedQueue(
  options?: DrainOptions
): Promise<{ processed: number; failed: number; remaining: number }> {
  const target = options?.target || 'live';

  // Yield/skip non-reembed drains (e.g. 'live') while a full re-embed is running
  // so they don't compete for the embedder or Qdrant with startReembed().
  if (
    activeReembedStatus.status === 'running' &&
    target !== activeReembedStatus.collection
  ) {
    return { processed: 0, failed: 0, remaining: 0 };
  }

  if (isDrainRunning) {
    return { processed: 0, failed: 0, remaining: 0 };
  }

  isDrainRunning = true;
  try {
    const batchSize = options?.batchSize || 32;
    const maxBatches = options?.maxBatches || 1;
    const qdrant = options?.client ?? getQdrantClient();
    const qdrantConfigured = Boolean(options?.client || process.env.QDRANT_URL?.trim());
    const skipSqliteBlobUpdate = options?.skipSqliteBlobUpdate ?? target !== 'live';

    recoverStaleRunningEmbeds(target);

    const recipe = resolveEmbedderRecipe();
    const db = getDb();

    let totalProcessed = 0;
    let totalFailed = 0;

  let embedderUnavailable = false;
  for (let batchIdx = 0; batchIdx < maxBatches; batchIdx++) {
    if (embedderUnavailable) break;
    const items = claimEmbedQueue(target, batchSize);
    if (items.length === 0) {
      break;
    }

    let qdrantPointsToUpsert: Array<{ id: string; vector: number[]; payload: Record<string, any> }> = [];
    const pendingQdrantDone: Array<{ record_id: string; record_type: EmbedRecordType }> = [];
    const computedBlobs: Array<{ id: string; record_type: EmbedRecordType; blob: Buffer }> = [];
    const preparedItems: Array<{
      item: (typeof items)[number];
      recordKey: string;
      pointId: string;
      text: string;
      payload: Record<string, any>;
    }> = [];
    const expectedChunksByRecord = new Map<string, number>();
    const succeededChunksByRecord = new Map<string, number>();
    const chunkVectorsByRecord = new Map<string, number[][]>();
    const queuedQdrantRecordKeys = new Set<string>();
    const settledRecordKeys = new Set<string>();

    for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
      const item = items[itemIdx];
      const recordKey = `${item.record_type}:${item.record_id}`;
      try {
        let text = '';
        let payload: Record<string, any> = {};
        let chunkEntries: Array<{ pointId: string; text: string; payload: Record<string, any> }> | null =
          null;

        switch (item.record_type) {
          case 'observation': {
            const obs = db
              .prepare('SELECT * FROM observations WHERE id = ?')
              .get(item.record_id) as any;
            if (!obs) {
              markEmbedDone(item.record_id, item.record_type, target);
              totalProcessed++;
              continue;
            }
            if (target === 'live') {
              try {
                extractAndLinkObservationEntities(db, obs);
              } catch (extractErr) {
                logger.warn(
                  {
                    observationId: obs.id,
                    error: extractErr instanceof Error ? extractErr.message : String(extractErr),
                  },
                  'deterministic entity extraction failed for observation'
                );
              }
            }
            const cleanText = buildObservationEmbedText(obs);
            const chunks = chunkObservationText(cleanText);
            const basePayload = {
              record_type: 'observation',
              scope: obs.scope,
              project_id: obs.project_id,
              project_ancestors: obs.project_id ? getProjectAncestors(obs.project_id) : [],
              user_id: obs.user_id ?? null,
              kind: obs.kind,
              type: null,
              task_type: null,
              note_ref: obs.note_ref,
              task_ref: obs.task_ref,
              file_path: obs.file_path,
              agent: obs.agent,
              success: obs.failed === 0,
              event_at: obs.event_at ?? null,
              created_at: obs.created_at,
            };
            chunkEntries = chunks.map((chunk) => ({
              pointId:
                chunks.length <= 1
                  ? toQdrantPointId(obs.id)
                  : toQdrantPointId(`${obs.id}#c${chunk.idx}`),
              text: chunk.text,
              payload: {
                ...basePayload,
                record_id: obs.id,
                chunk_idx: chunk.idx,
                chunk_start: chunk.start,
                chunk_end: chunk.end,
                chunk_count: chunks.length,
                text: chunk.text,
              },
            }));
            break;
          }
          case 'trajectory': {
            const traj = db
              .prepare('SELECT * FROM trajectories WHERE id = ?')
              .get(item.record_id) as any;
            if (!traj) {
              markEmbedDone(item.record_id, item.record_type, target);
              totalProcessed++;
              continue;
            }
            text = buildTrajectoryEmbeddingText({
              description: traj.description,
              result: traj.result,
              provider: traj.agent,
              model: traj.agent,
              // NULL means the outcome is unknown; it is not a failure.
              success: traj.success === null || traj.success === undefined ? null : traj.success === 1,
            });
            payload = {
              record_type: 'trajectory',
              scope: traj.scope,
              project_id: traj.project_id,
              project_ancestors: traj.project_id ? getProjectAncestors(traj.project_id) : [],
              user_id: traj.user_id ?? null,
              kind: null,
              type: null,
              task_type: traj.task_type,
              note_ref: traj.note_ref,
              task_ref: traj.task_ref,
              file_path: null,
              agent: traj.agent,
              success: traj.success === null || traj.success === undefined ? null : traj.success === 1,
              created_at: traj.created_at,
              text,
            };
            break;
          }
          case 'note': {
            const note = db
              .prepare('SELECT * FROM notes WHERE id = ?')
              .get(item.record_id) as any;
            if (!note) {
              markEmbedDone(item.record_id, item.record_type, target);
              totalProcessed++;
              continue;
            }
            text = `${note.title}\n\n${note.content}`;
            payload = {
              record_type: 'note',
              scope: note.scope,
              project_id: note.project_id,
              project_ancestors: note.project_id ? getProjectAncestors(note.project_id) : [],
              user_id: note.user_id ?? null,
              kind: null,
              type: note.type,
              task_type: null,
              note_ref: null,
              task_ref: null,
              file_path: null,
              agent: note.author,
              success: null,
              event_at: note.event_at ?? null,
              created_at: note.created_at,
              text,
            };
            break;
          }
          case 'summary': {
            const summary = db
              .prepare('SELECT * FROM summaries WHERE id = ?')
              .get(item.record_id) as any;
            if (!summary) {
              markEmbedDone(item.record_id, item.record_type, target);
              totalProcessed++;
              continue;
            }
            const claims = db
              .prepare('SELECT text FROM summary_claims WHERE summary_id = ? ORDER BY ordinal ASC')
              .all(item.record_id) as Array<{ text: string }>;
            text = claims.map((c) => c.text).join('\n');
            payload = {
              record_type: 'summary',
              scope: summary.scope,
              project_id: summary.project_id,
              project_ancestors: summary.project_id ? getProjectAncestors(summary.project_id) : [],
              user_id: summary.user_id ?? null,
              kind: summary.kind,
              type: null,
              task_type: null,
              note_ref: null,
              task_ref: null,
              file_path: null,
              agent: summary.producer_model || summary.producer_tier,
              success: summary.outcome === 'success',
              created_at: summary.created_at,
              text,
            };
            break;
          }
          case 'entity': {
            const entity = db
              .prepare('SELECT * FROM entities WHERE id = ?')
              .get(item.record_id) as any;
            if (!entity) {
              markEmbedDone(item.record_id, item.record_type, target);
              totalProcessed++;
              continue;
            }
            text = [entity.entity_type, entity.name, entity.description, entity.external_ref]
              .filter(Boolean)
              .join('\n');
            payload = {
              record_type: 'entity',
              scope: entity.scope,
              project_id: entity.project_id,
              project_ancestors: entity.project_id ? getProjectAncestors(entity.project_id) : [],
              user_id: entity.user_id ?? null,
              entity_type: entity.entity_type,
              kind: null,
              type: null,
              task_type: null,
              note_ref: null,
              task_ref: null,
              file_path: null,
              agent: null,
              success: null,
              created_at: entity.created_at,
              text,
            };
            break;
          }
          case 'action': {
            const action = db
              .prepare('SELECT * FROM actions WHERE id = ?')
              .get(item.record_id) as any;
            if (!action) {
              markEmbedDone(item.record_id, item.record_type, target);
              totalProcessed++;
              continue;
            }
            text = [action.title, action.description, action.blocked_reason]
              .filter(Boolean)
              .join('\n');
            payload = {
              record_type: 'action',
              scope: action.scope,
              project_id: action.project_id,
              project_ancestors: action.project_id ? getProjectAncestors(action.project_id) : [],
              user_id: action.user_id ?? null,
              kind: action.status,
              type: action.priority,
              task_type: null,
              note_ref: null,
              task_ref: null,
              file_path: null,
              agent: null,
              success: null,
              created_at: toUnixSeconds(action.created_at),
              text,
            };
            break;
          }
        }

        if (chunkEntries) {
          expectedChunksByRecord.set(recordKey, chunkEntries.length);
          for (const entry of chunkEntries) {
            preparedItems.push({
              item,
              recordKey,
              pointId: entry.pointId,
              text: entry.text,
              payload: entry.payload,
            });
          }
        } else {
          expectedChunksByRecord.set(recordKey, 1);
          preparedItems.push({
            item,
            recordKey,
            pointId: toQdrantPointId(item.record_id),
            text,
            payload,
          });
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        logger.error(
          {
            recordId: item.record_id,
            record_type: item.record_type,
            target,
            error: errorMsg,
          },
          'error preparing record for embedding'
        );
        markEmbedFailed(item.record_id, item.record_type, target, errorMsg);
        totalFailed++;
      }
    }

    if (preparedItems.length > 0) {
      const releasePendingRecords = (slice: typeof preparedItems, errMsg: string): void => {
        for (const pending of slice) {
          if (settledRecordKeys.has(pending.recordKey)) continue;
          settledRecordKeys.add(pending.recordKey);
          chunkVectorsByRecord.delete(pending.recordKey);
          queuedQdrantRecordKeys.delete(pending.recordKey);
          qdrantPointsToUpsert = qdrantPointsToUpsert.filter(
            (p) =>
              p.payload.record_id !== pending.item.record_id ||
              p.payload.record_type !== pending.item.record_type
          );
          releaseEmbedClaim(pending.item.record_id, pending.item.record_type, target, errMsg);
        }
      };

      const failRecordOnce = (prepared: (typeof preparedItems)[number], errMsg: string): void => {
        if (settledRecordKeys.has(prepared.recordKey)) return;
        settledRecordKeys.add(prepared.recordKey);
        chunkVectorsByRecord.delete(prepared.recordKey);
        queuedQdrantRecordKeys.delete(prepared.recordKey);
        qdrantPointsToUpsert = qdrantPointsToUpsert.filter(
          (p) =>
            p.payload.record_id !== prepared.item.record_id ||
            p.payload.record_type !== prepared.item.record_type
        );
        logger.error(
          {
            recordId: prepared.item.record_id,
            record_type: prepared.item.record_type,
            target,
            error: errMsg,
          },
          'error embedding record'
        );
        markEmbedFailed(prepared.item.record_id, prepared.item.record_type, target, errMsg);
        totalFailed++;
      };

      const persistVector = (
        prepared: (typeof preparedItems)[number],
        vector: number[]
      ): void => {
        if (settledRecordKeys.has(prepared.recordKey)) return;

        if (qdrant && vector.length > 0) {
          qdrantPointsToUpsert.push({
            id: prepared.pointId,
            vector,
            payload: { ...prepared.payload, record_id: prepared.item.record_id },
          });
          queuedQdrantRecordKeys.add(prepared.recordKey);
        }

        if (vector.length > 0) {
          const existingVectors = chunkVectorsByRecord.get(prepared.recordKey);
          if (existingVectors) {
            existingVectors.push(vector);
          } else {
            chunkVectorsByRecord.set(prepared.recordKey, [vector]);
          }
        }

        const expectedCount = expectedChunksByRecord.get(prepared.recordKey) ?? 1;
        const nextCount = (succeededChunksByRecord.get(prepared.recordKey) ?? 0) + 1;
        succeededChunksByRecord.set(prepared.recordKey, nextCount);

        if (nextCount >= expectedCount) {
          settledRecordKeys.add(prepared.recordKey);
          const sqliteVector = computeL2NormalizedMeanVector(
            chunkVectorsByRecord.get(prepared.recordKey) ?? []
          );
          const blobTable = EMBEDDING_TABLE_BY_TYPE[prepared.item.record_type];
          if (blobTable && sqliteVector.length > 0) {
            const blob = serializeEmbedding(sqliteVector);
            if (!skipSqliteBlobUpdate) {
              db.prepare(`UPDATE ${blobTable} SET embedding = ? WHERE id = ?`).run(
                blob,
                prepared.item.record_id
              );
            } else if (options?.onVectorsComputed) {
              computedBlobs.push({
                id: prepared.item.record_id,
                record_type: prepared.item.record_type,
                blob,
              });
            }
          }

          const hasQdrantChunks = queuedQdrantRecordKeys.has(prepared.recordKey);
          chunkVectorsByRecord.delete(prepared.recordKey);
          queuedQdrantRecordKeys.delete(prepared.recordKey);

          if (hasQdrantChunks) {
            pendingQdrantDone.push({
              record_id: prepared.item.record_id,
              record_type: prepared.item.record_type,
            });
          } else {
            markEmbedDone(prepared.item.record_id, prepared.item.record_type, target);
            totalProcessed++;
          }
        }
      };

      if (recipe.embed_tier === 'none') {
        for (const prepared of preparedItems) {
          if (settledRecordKeys.has(prepared.recordKey)) continue;
          settledRecordKeys.add(prepared.recordKey);
          markEmbedDone(prepared.item.record_id, prepared.item.record_type, target);
          totalProcessed++;
        }
      } else {
        let batchVectors: number[][] | null = null;
        try {
          batchVectors = await embedDocuments(preparedItems.map((p) => p.text));
        } catch (err) {
          if (isEmbedderUnavailableError(err)) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            releasePendingRecords(preparedItems, errorMsg);
            logEmbedderUnavailable(target, errorMsg);
            embedderUnavailable = true;
          } else {
            // Fall back to per-item embedding so one bad payload never fails the whole batch
            logger.warn(
              {
                target,
                count: preparedItems.length,
                error: err instanceof Error ? err.message : String(err),
              },
              'batch embedding failed; falling back to per-item embedding'
            );
            for (let idx = 0; idx < preparedItems.length; idx++) {
              const prepared = preparedItems[idx];
              if (settledRecordKeys.has(prepared.recordKey)) continue;
              try {
                const vector = await embedDocument(prepared.text);
                persistVector(prepared, vector);
              } catch (itemErr) {
                const errorMsg = itemErr instanceof Error ? itemErr.message : String(itemErr);
                if (isEmbedderUnavailableError(itemErr)) {
                  releasePendingRecords(preparedItems.slice(idx), errorMsg);
                  logEmbedderUnavailable(target, errorMsg);
                  embedderUnavailable = true;
                  break;
                }
                failRecordOnce(prepared, errorMsg);
              }
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }
        }

        if (batchVectors) {
          if (embedderOutageLogged) {
            embedderOutageLogged = false;
            logger.info({ target }, 'embedder available again; draining pending queue');
          }
          for (let idx = 0; idx < preparedItems.length; idx++) {
            persistVector(preparedItems[idx], batchVectors[idx] ?? []);
          }
        }
      }

      // Yield to the event loop between batches so HTTP health/dashboard requests stay responsive
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    // [CR-09] Bulk upsert all computed points for this batch to Qdrant in slices
    if (qdrant && qdrantPointsToUpsert.length > 0) {
      const targetCollection =
        target === 'live' ? getStoreMeta()?.qdrant_alias || 'brain' : target;
      let upsertSucceeded = false;
      let upsertErrMsg = '';
      const upsertSlices = async () => {
        for (let i = 0; i < qdrantPointsToUpsert.length; i += UPSERT_BATCH_SIZE) {
          await qdrant.upsert(targetCollection, {
            points: qdrantPointsToUpsert.slice(i, i + UPSERT_BATCH_SIZE),
          });
        }
      };
      try {
        await upsertSlices();
        upsertSucceeded = true;
      } catch (qdrantErr: any) {
        // If collection was not created yet (e.g. freshly started Qdrant container), create it and retry once
        upsertErrMsg = qdrantErr instanceof Error ? qdrantErr.message : String(qdrantErr);
        if (recipe.embed_dim > 0 && (qdrantErr?.status === 404 || upsertErrMsg.toLowerCase().includes('not found'))) {
          try {
            await createQdrantCollectionWithIndexes(qdrant, targetCollection, recipe.embed_dim);
            await upsertSlices();
            upsertSucceeded = true;
          } catch (retryErr) {
            upsertErrMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            logger.warn(
              {
                collection: targetCollection,
                error: upsertErrMsg,
              },
              'qdrant batch upsert retry after collection creation failed'
            );
          }
        } else {
          // Qdrant being unreachable is an index lag, not a database failure (Rule 2)
          logger.warn(
            {
              collection: targetCollection,
              count: qdrantPointsToUpsert.length,
              error: upsertErrMsg,
            },
            'qdrant batch upsert skipped or failed'
          );
        }
      }

      if (upsertSucceeded || !qdrantConfigured) {
        for (const p of pendingQdrantDone) {
          markEmbedDone(p.record_id, p.record_type, target);
          totalProcessed++;
        }
        if (options?.onVectorsComputed && computedBlobs.length > 0) {
          options.onVectorsComputed(computedBlobs);
        }
      } else {
        for (const p of pendingQdrantDone) {
          markEmbedFailed(p.record_id, p.record_type, target, upsertErrMsg || 'Qdrant upsert failed');
          totalFailed++;
        }
      }
    } else if (options?.onVectorsComputed && computedBlobs.length > 0) {
      options.onVectorsComputed(computedBlobs);
    }
  }

    const remaining = getPendingEmbedCount(target);
    return { processed: totalProcessed, failed: totalFailed, remaining };
  } finally {
    isDrainRunning = false;
  }
}

export async function ensureInitialEmbeddingsSync(options?: {
  client?: QdrantClient;
}): Promise<{ synced: boolean; enqueued: number; reason?: string }> {
  const recipe = resolveEmbedderRecipe();
  if (recipe.embed_tier === 'none' || recipe.embed_dim === 0) {
    return { synced: false, enqueued: 0, reason: 'embed_tier is none' };
  }

  const qdrant = options?.client ?? getQdrantClient();
  if (!qdrant) {
    return { synced: false, enqueued: 0, reason: 'qdrant client unavailable' };
  }

  try {
    const targetCollection = getStoreMeta()?.qdrant_alias || 'brain';
    const collections = await qdrant.getCollections();
    // After a re-embed, `brain` is an alias onto brain_v_<ts>, and
    // getCollections lists only real collections. Treat an alias as existing:
    // creating a collection under an alias's name is a 400 from Qdrant, which
    // used to abort this whole probe on every start of a re-embedded store.
    const aliasesRes = typeof (qdrant as any).getAliases === 'function'
      ? await (qdrant as any).getAliases().catch(() => null)
      : null;
    const collectionExists =
      collections.collections.some((c) => c.name === targetCollection) ||
      Boolean(aliasesRes?.aliases?.some((a: any) => a.alias_name === targetCollection));

    if (!collectionExists) {
      await createQdrantCollectionWithIndexes(qdrant, targetCollection, recipe.embed_dim);
      logger.info({ collection: targetCollection }, 'created initial Qdrant collection');
    }

    const info = await qdrant.getCollection(targetCollection);
    const pointCount = info.points_count ?? 0;

    const db = getDb();
    const noteCount = (
      db.prepare('SELECT count(*) as count FROM notes WHERE is_latest = 1').get() as { count: number }
    ).count;
    const pendingQueueCount = getPendingEmbedCount('live');

    if (pointCount === 0 && noteCount > 0 && pendingQueueCount === 0) {
      logger.info({ noteCount, pointCount }, 'auto-enqueuing unindexed notes for initial embedding');
      const noteRows = db.prepare('SELECT id FROM notes WHERE is_latest = 1').all() as Array<{ id: string }>;
      transaction(db, () => {
        for (const row of noteRows) {
          enqueueForEmbedding(row.id, 'note', 'live');
        }
      })();

      // Trigger asynchronous background drain
      drainEmbedQueue({ target: 'live', batchSize: 50, maxBatches: 10 }).catch((err) => {
        logger.error({ error: err instanceof Error ? err.message : String(err) }, 'initial embedding drain failed');
      });

      return { synced: true, enqueued: noteRows.length };
    }

    return {
      synced: false,
      enqueued: 0,
      reason: `pointCount=${pointCount}, noteCount=${noteCount}, pending=${pendingQueueCount}`,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.warn({ error: errorMsg }, 'ensureInitialEmbeddingsSync probe failed');
    return { synced: false, enqueued: 0, reason: errorMsg };
  }
}

export async function createQdrantCollectionWithIndexes(
  client: QdrantClient,
  collectionName: string,
  vectorDim: number
): Promise<void> {
  await client.createCollection(collectionName, {
    vectors: {
      size: vectorDim,
      distance: 'Cosine',
    },
  });

  const keywordFields = [
    'record_id',
    'scope',
    'project_id',
    'project_ancestors',
    'user_id',
    'entity_type',
    'record_type',
    'kind',
    'type',
    'task_type',
    'note_ref',
    'task_ref',
    'file_path',
    'agent',
  ];

  for (const field of keywordFields) {
    try {
      await client.createPayloadIndex(collectionName, {
        field_name: field,
        field_schema: 'keyword',
      });
    } catch (err) {
      logger.warn({ collectionName, field, error: err }, 'failed to create keyword index');
    }
  }

  try {
    await client.createPayloadIndex(collectionName, {
      field_name: 'success',
      field_schema: 'bool',
    });
  } catch (err) {
    logger.warn({ collectionName, field: 'success', error: err }, 'failed to create bool index');
  }

  try {
    await client.createPayloadIndex(collectionName, {
      field_name: 'created_at',
      field_schema: 'integer',
    });
  } catch (err) {
    logger.warn({ collectionName, field: 'created_at', error: err }, 'failed to create integer index');
  }
}

export async function startReembed(options?: {
  newCollectionName?: string;
  client?: QdrantClient;
}): Promise<{ collection: string; processed: number; failed: number }> {
  // [CR-11] Concurrency guard to prevent parallel re-embedding runs
  if (activeReembedStatus.status === 'running') {
    logger.warn(
      { collection: activeReembedStatus.collection, processed: activeReembedStatus.processed },
      'startReembed called while a reembed process is already running'
    );
    return {
      collection: activeReembedStatus.collection || '',
      processed: activeReembedStatus.processed,
      failed: activeReembedStatus.failed,
    };
  }

  const newCollectionName =
    options?.newCollectionName || `brain_v_${Math.floor(Date.now() / 1000)}`;
  const qdrant = options?.client ?? getQdrantClient();
  const db = getDb();
  const recipe = resolveEmbedderRecipe();

  activeReembedStatus = {
    status: 'running',
    collection: newCollectionName,
    total: 0,
    processed: 0,
    failed: 0,
    started_at: Math.floor(Date.now() / 1000),
    completed_at: null,
    error: null,
  };

  try {
    // Collect active records
    const noteRows = db.prepare('SELECT id FROM notes WHERE is_latest = 1').all() as Array<{ id: string }>;
    const trajRows = db.prepare('SELECT id FROM trajectories').all() as Array<{ id: string }>;
    const obsRows = db.prepare('SELECT id FROM observations').all() as Array<{ id: string }>;
    const sumRows = db.prepare('SELECT id FROM summaries WHERE is_latest = 1').all() as Array<{ id: string }>;
    const entityRows = db.prepare('SELECT id FROM entities').all() as Array<{ id: string }>;
    const actionRows = db.prepare('SELECT id FROM actions').all() as Array<{ id: string }>;

    activeReembedStatus.total =
      noteRows.length +
      trajRows.length +
      obsRows.length +
      sumRows.length +
      entityRows.length +
      actionRows.length;

    // Enqueue to embed_queue with target = newCollectionName in a single atomic transaction (CR-11)
    transaction(db, () => {
      for (const r of noteRows) enqueueForEmbedding(r.id, 'note', newCollectionName);
      for (const r of trajRows) enqueueForEmbedding(r.id, 'trajectory', newCollectionName);
      for (const r of obsRows) enqueueForEmbedding(r.id, 'observation', newCollectionName);
      for (const r of sumRows) enqueueForEmbedding(r.id, 'summary', newCollectionName);
      for (const r of entityRows) enqueueForEmbedding(r.id, 'entity', newCollectionName);
      for (const r of actionRows) enqueueForEmbedding(r.id, 'action', newCollectionName);
    })();

    // Create new collection in Qdrant if reachable
    let qdrantCollectionReady = false;
    if (qdrant && recipe.embed_dim > 0) {
      try {
        await createQdrantCollectionWithIndexes(qdrant, newCollectionName, recipe.embed_dim);
        qdrantCollectionReady = true;
      } catch (qdrantErr) {
        logger.warn(
          { error: qdrantErr instanceof Error ? qdrantErr.message : String(qdrantErr) },
          'could not create qdrant collection for reembed'
        );
      }
    }

    // Wait for any in-flight 'live' drain to finish before draining the new collection
    while (isDrainRunning) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    // Drain queue for new collection until empty
    let processedTotal = 0;
    let failedTotal = 0;
    const deferredBlobs: Array<{ id: string; record_type: EmbedRecordType; blob: Buffer }> = [];

    while (true) {
      const { processed, failed, remaining } = await drainEmbedQueue({
        target: newCollectionName,
        batchSize: 50,
        maxBatches: 1,
        client: qdrant ?? undefined,
        skipSqliteBlobUpdate: true,
        onVectorsComputed: (blobs) => {
          deferredBlobs.push(...blobs);
        },
      });

      processedTotal += processed;
      failedTotal += failed;
      activeReembedStatus.processed = processedTotal;
      activeReembedStatus.failed = failedTotal;

      if (remaining === 0) break;
      if (processed === 0 && failed === 0) {
        throw new Error(`Reembed stalled for target '${newCollectionName}' with ${remaining} remaining items`);
      }
    }

    // Switch alias in Qdrant if reachable
    const meta = getStoreMeta();
    const aliasName = meta?.qdrant_alias || 'brain';

    if (qdrant && recipe.embed_dim > 0 && qdrantCollectionReady) {
      const collections = await qdrant.getCollections();
      const isRegularCollection = collections.collections.some((c) => c.name === aliasName);
      if (isRegularCollection) {
        // Cannot create an alias with the same name as an existing regular collection;
        // delete the old regular collection before creating the alias.
        await qdrant.deleteCollection(aliasName);
        await qdrant.updateCollectionAliases({
          actions: [
            {
              create_alias: {
                collection_name: newCollectionName,
                alias_name: aliasName,
              },
            },
          ],
        });
      } else {
        const aliasesRes = typeof (qdrant as any).getAliases === 'function'
          ? await (qdrant as any).getAliases().catch(() => null)
          : null;
        const hasAlias = aliasesRes?.aliases?.some((a: any) => a.alias_name === aliasName);
        const actions: any[] = [];
        if (hasAlias) {
          actions.push({ delete_alias: { alias_name: aliasName } });
        }
        actions.push({
          create_alias: {
            collection_name: newCollectionName,
            alias_name: aliasName,
          },
        });
        await qdrant.updateCollectionAliases({ actions });
      }
    }

    // Apply deferred SQLite embedding BLOB updates and store_meta atomically on success
    transaction(db, () => {
      for (const item of deferredBlobs) {
        const table = EMBEDDING_TABLE_BY_TYPE[item.record_type];
        if (table) {
          db.prepare(`UPDATE ${table} SET embedding = ? WHERE id = ?`).run(item.blob, item.id);
        }
      }
      commitStoreMeta(recipe, aliasName);
    })();

    activeReembedStatus.status = 'completed';
    activeReembedStatus.completed_at = Math.floor(Date.now() / 1000);

    return {
      collection: newCollectionName,
      processed: processedTotal,
      failed: failedTotal,
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    clearEmbedQueueTarget(newCollectionName);
    activeReembedStatus.status = 'failed';
    activeReembedStatus.error = errorMsg;
    logger.error({ error: errorMsg }, 'reembed failed');
    throw error;
  }
}
