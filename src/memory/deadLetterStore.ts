import { randomUUID } from 'crypto';
import { getDb } from '../lib/db';
import { logger } from '../lib/logger';
import { redactSecrets } from '../lib/redactSecrets';
import { emitBrainEvent } from '../lib/eventBus';

export type DeadLetterSource = 'capture' | 'summarize' | 'consolidate' | 'import';
export type DeadLetterReason =
  | 'schema_invalid'
  | 'unparseable'
  | 'empty_content'
  | 'truncated'
  | 'citation_unresolved'
  | 'not_verbatim';

export interface DeadLetterRecord {
  id: string;
  source: DeadLetterSource;
  reason: DeadLetterReason;
  producer: string | null;
  payload: string;
  created_at: number;
}

export function recordDeadLetter(params: {
  source: DeadLetterSource;
  reason: DeadLetterReason;
  producer?: string | null;
  payload: unknown;
}): string {
  const db = getDb();
  const id = `dl_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const rawPayloadStr =
    typeof params.payload === 'string'
      ? params.payload
      : (JSON.stringify(params.payload) ?? 'null');
  const payloadStr = redactSecrets(rawPayloadStr);

  try {
    db.prepare(`
      INSERT INTO dead_letters (id, source, reason, producer, payload, created_at)
      VALUES (?, ?, ?, ?, ?, unixepoch())
    `).run(id, params.source, params.reason, params.producer ?? null, payloadStr);

    logger.warn(
      {
        id,
        source: params.source,
        reason: params.reason,
        producer: params.producer,
      },
      'dead letter recorded'
    );

    try {
      emitBrainEvent({
        category: 'DEAD LETTER',
        variant: 'rose',
        domain: 'dead_letters',
        message: `[${params.source}/${params.reason}] ${params.producer || 'unknown'}`,
        project_id: null,
        record_id: id,
      });
    } catch {
      // Never disrupt dead letter recording
    }

    return id;
  } catch (error) {
    logger.error(
      {
        id,
        error: error instanceof Error ? error.message : String(error),
      },
      'failed to record dead letter'
    );
    throw error;
  }
}

export function listDeadLetters(filters?: {
  source?: string;
  reason?: string;
  producer?: string;
  limit?: number;
  offset?: number;
}): DeadLetterRecord[] {
  const db = getDb();
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters?.source) {
    conditions.push('source = ?');
    params.push(filters.source);
  }
  if (filters?.reason) {
    conditions.push('reason = ?');
    params.push(filters.reason);
  }
  if (filters?.producer) {
    conditions.push('producer = ?');
    params.push(filters.producer);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = filters?.limit ?? 50;
  const offset = filters?.offset ?? 0;
  params.push(limit, offset);

  return db
    .prepare(
      `SELECT id, source, reason, producer, payload, created_at
       FROM dead_letters
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params) as DeadLetterRecord[];
}

export function getDeadLetterStats(): {
  total: number;
  byReason: Record<string, number>;
  byProducer: Record<string, number>;
  bySource: Record<string, number>;
} {
  const db = getDb();

  const totalRow = db.prepare('SELECT COUNT(*) as count FROM dead_letters').get() as { count: number };
  const total = totalRow?.count ?? 0;

  const reasonRows = db
    .prepare('SELECT reason, COUNT(*) as count FROM dead_letters GROUP BY reason')
    .all() as Array<{ reason: string; count: number }>;
  const byReason: Record<string, number> = {};
  for (const row of reasonRows) {
    byReason[row.reason] = row.count;
  }

  const producerRows = db
    .prepare("SELECT COALESCE(producer, 'unknown') as producer, COUNT(*) as count FROM dead_letters GROUP BY producer")
    .all() as Array<{ producer: string; count: number }>;
  const byProducer: Record<string, number> = {};
  for (const row of producerRows) {
    byProducer[row.producer] = row.count;
  }

  const sourceRows = db
    .prepare('SELECT source, COUNT(*) as count FROM dead_letters GROUP BY source')
    .all() as Array<{ source: string; count: number }>;
  const bySource: Record<string, number> = {};
  for (const row of sourceRows) {
    bySource[row.source] = row.count;
  }

  return { total, byReason, byProducer, bySource };
}

/**
 * Dead letters that still need attention. A rejected consolidation reply is
 * resolved once a verified summary covers every observation in its lease: the
 * session was retried successfully and only the rejected text is left. Anything
 * that cannot be shown to be resolved (other sources, unknown lease, partly
 * covered) still counts.
 */
export function countUnresolvedDeadLetters(): number {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count
         FROM dead_letters d
        WHERE NOT (
          d.source = 'consolidate'
          AND EXISTS (
            SELECT 1
              FROM consolidation_leases l
             WHERE l.lease_id = CASE WHEN json_valid(d.payload) THEN json_extract(d.payload, '$.lease_id') END
               AND json_array_length(l.observation_ids) > 0
               AND NOT EXISTS (
                 SELECT 1
                   FROM json_each(l.observation_ids) j
                  WHERE NOT EXISTS (
                    SELECT 1
                      FROM summary_sources ss
                      JOIN summaries s ON s.id = ss.summary_id
                     WHERE ss.record_id = j.value AND s.verified = 1
                  )
               )
          )
        )`
    )
    .get() as { count: number } | undefined;
  return row?.count ?? 0;
}

export function clearDeadLetters(filters?: {
  source?: string;
  reason?: string;
}): { deleted: number } {
  const db = getDb();
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters?.source) {
    conditions.push('source = ?');
    params.push(filters.source);
  }
  if (filters?.reason) {
    conditions.push('reason = ?');
    params.push(filters.reason);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const info = db.prepare(`DELETE FROM dead_letters ${whereClause}`).run(...params);
  if (info.changes > 0) {
    try {
      emitBrainEvent({
        category: 'DEAD LETTER',
        variant: 'amber',
        domain: 'dead_letters',
        message: `Cleared ${info.changes} dead letter${info.changes === 1 ? '' : 's'}`,
        project_id: null,
        record_id: null,
      });
    } catch {
      // Never disrupt dead letter clearing
    }
  }
  return { deleted: info.changes };
}
