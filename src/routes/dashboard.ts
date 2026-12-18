import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { getDb } from '../lib/db';
import {
  BrainLiveEvent,
  classifyObservationEvent,
  formatLiveEventMessage,
  formatObservationEventMessage,
  getRecentBrainEvents,
  subscribeBrainEvents,
} from '../lib/eventBus';
import { logger } from '../lib/logger';
import { toIsoTimestamp } from '../lib/recurrence';
import { getSpoolStats } from '../lib/spool';
import { clampLimit, parseBoundedLimit } from '../lib/validation';
import { getAppVersion } from '../lib/version';
import { verifyOrCreateStoreMeta } from '../learning/storeMeta';
import {
  clearFailedEmbeds,
  EmbedRecordType,
  EmbedStatus,
  getEmbedQueueSummary,
  getPendingEmbedCount,
  listEmbedQueueItems,
  retryFailedEmbeds,
} from '../memory/embedQueueStore';
import { drainEmbedQueue, getReembedStatus, probeQdrant } from '../learning/embedWorker';
import { getConsolidationStatus } from '../consolidation/candidates';
import { describeAutoConsolidateConfig } from '../consolidation/autoConsolidator';
import { createNote, getNote, listNotes, retireNote } from '../memory/noteStore';
import { listTrajectories } from '../memory/trajectoryStore';
import { listObservations } from '../memory/observationStore';
import {
  deleteFailurePattern,
  isTransientFailureError,
  pruneFailurePatterns,
  resolveFailurePatternTtlDays,
} from '../memory/failurePatternStore';
import {
  getKnowledgeGraph,
  linkEntities,
  listEntities,
  parseGraphQuery,
  unlinkEntities,
  upsertEntity,
} from '../memory/graphStore';
import { getDueActions } from '../memory/actionStore';
import {
  clearDeadLetters,
  getDeadLetterStats,
  listDeadLetters,
} from '../memory/deadLetterStore';
import { migrateAgentMemoryNotes } from '../scripts/migrateAgentMemory';
import {
  AuthRequest,
  hasActiveApiKeys,
  parseDashboardSessionCookie,
  setDashboardSessionCookie,
  clearDashboardSessionCookie,
  hashApiKey,
} from '../middleware/auth';
import { getDashboardHtml } from '../dashboard/html';
import { dashboardCss } from '../dashboard/styles';
import { dashboardJs } from '../dashboard/clientScript';

export const dashboardRouter = Router();

// In-memory idempotency key deduplication cache (prevents double-submit on retried mutations)
const IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 500;
const idempotencyCache = new Map<string, { status: number; body: unknown; expiresAt: number }>();

function checkIdempotencyKey(req: Request, res: Response, next: NextFunction) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || req.path === '/api/session') {
    return next();
  }

  const rawKey = req.headers['idempotency-key'];
  const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!idempotencyKey) {
    return next();
  }

  const now = Date.now();
  const cacheKey = `${req.method}:${req.path}:${idempotencyKey}`;
  const cached = idempotencyCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    res.setHeader('X-Idempotency-Replayed', 'true');
    return res.status(cached.status).json(cached.body);
  }
  if (cached) {
    idempotencyCache.delete(cacheKey);
  }

  const originalJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (idempotencyCache.size >= IDEMPOTENCY_MAX_ENTRIES) {
      const oldestKey = idempotencyCache.keys().next().value;
      if (oldestKey) idempotencyCache.delete(oldestKey);
    }
    idempotencyCache.set(cacheKey, {
      status: res.statusCode || 200,
      body,
      expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
    });
    return originalJson(body);
  }) as Response['json'];

  next();
}

// Strict Security Headers Middleware for all /dashboard endpoints
dashboardRouter.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none';"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cache-Control', 'no-store');
  next();
});
dashboardRouter.use(checkIdempotencyKey);

// ---------------------------------------------------------------------------
// HTML & Static Assets (Served directly from compiled TypeScript modules)
// ---------------------------------------------------------------------------
dashboardRouter.get('/', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(getDashboardHtml());
});

dashboardRouter.get('/styles.css', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/css; charset=utf-8');
  res.send(dashboardCss);
});

dashboardRouter.get('/app.js', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.send(dashboardJs);
});

// ---------------------------------------------------------------------------
// Operator BFF API Endpoints
// ---------------------------------------------------------------------------

// GET /dashboard/api/auth-status: Public lightweight status for dashboard bootstrapping
dashboardRouter.get('/api/auth-status', (req: Request, res: Response) => {
  const session = parseDashboardSessionCookie(req.headers.cookie);
  res.json({
    bootstrap_required: !hasActiveApiKeys(),
    auth_required: process.env.BRAIN_REQUIRE_API_KEY !== '0',
    authenticated: Boolean(session),
    session_key_name: session?.apiKeyName,
  });
});

// POST /dashboard/api/session: Authenticate dashboard window via API key and set HttpOnly session cookie
dashboardRouter.post('/api/session', (req: Request, res: Response) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const rawKey = typeof body.key === 'string' ? body.key.trim() : '';
  if (!rawKey) {
    res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'API key is required' } });
    return;
  }

  const hashedKey = hashApiKey(rawKey);
  const db = getDb();
  const activeKeys = db
    .prepare(
      `SELECT id, name, key FROM api_keys
       WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > datetime('now'))`
    )
    .all() as Array<{ id: string; name: string; key: string }>;

  const hashedBuf = Buffer.from(hashedKey, 'utf8');
  const rawBuf = Buffer.from(rawKey, 'utf8');
  const keyRecord = activeKeys.find((rec) => {
    const candidateBuf = Buffer.from(rec.key, 'utf8');
    if (candidateBuf.length === hashedBuf.length && crypto.timingSafeEqual(candidateBuf, hashedBuf)) {
      return true;
    }
    if (candidateBuf.length === rawBuf.length && crypto.timingSafeEqual(candidateBuf, rawBuf)) {
      return true;
    }
    return false;
  });

  if (!keyRecord) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired API key' } });
    return;
  }

  setDashboardSessionCookie(res, keyRecord.id, keyRecord.name, req.secure, keyRecord.key);
  res.json({ ok: true, name: keyRecord.name, authenticated: true });
});

// DELETE /dashboard/api/session: Log out and clear HttpOnly session cookie
dashboardRouter.delete('/api/session', (_req: Request, res: Response) => {
  clearDashboardSessionCookie(res);
  res.json({ ok: true, authenticated: false });
});

// GET /dashboard/api/stats: Single fast query batch returning comprehensive telemetry
dashboardRouter.get('/api/stats', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const db = getDb();

    // 1. Health & Store Meta
    let dbStatus = 'ok';
    try {
      db.prepare('SELECT 1').get();
    } catch {
      dbStatus = 'unavailable';
    }

    const qdrantStatus = await probeQdrant();

    const verification = verifyOrCreateStoreMeta();
    const pendingEmbedCount = getPendingEmbedCount('live');

    let eqStats = { pending: 0, running: 0, done: 0, failed: 0 };
    try {
      const row = db
        .prepare(`
          SELECT
            COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) as pending,
            COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) as running,
            COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) as done,
            COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) as failed
          FROM embed_queue WHERE target = 'live'
        `)
        .get() as any;
      if (row) {
        eqStats = {
          pending: row.pending ?? 0,
          running: row.running ?? 0,
          done: row.done ?? 0,
          failed: row.failed ?? 0,
        };
      }
    } catch (e) {
      logger.warn({ error: e }, 'failed to query embed_queue stats');
    }

    let consolidationStatus = {
      unconsolidated_sessions: 0,
      unconsolidated_observations: 0,
      oldest_unconsolidated_at: null as number | null,
      last_consolidated_at: null as number | null,
    };
    try {
      consolidationStatus = getConsolidationStatus();
    } catch (e) {
      logger.warn({ error: e }, 'failed to query consolidation status');
    }

    const health = {
      status: dbStatus === 'ok' && verification.match ? 'ok' : 'degraded',
      version: getAppVersion(),
      db: dbStatus,
      qdrant: qdrantStatus,
      embed_queue_pending: pendingEmbedCount,
      embed_queue_stats: eqStats,
      reembed_status: getReembedStatus(),
      consolidation: {
        ...consolidationStatus,
        auto_consolidate: describeAutoConsolidateConfig(),
      },
      store_meta: {
        match: verification.match,
        embed_tier: verification.recipe.embed_tier,
        embed_model: verification.recipe.embed_model,
        embed_model_id: verification.recipe.embed_model_id,
        embed_dim: verification.recipe.embed_dim,
        mismatch_reason: verification.mismatchReason || null,
      },
    };

    // 2. Counts
    // Notes counts
    const notesCounts = db
      .prepare(`
        SELECT
          COUNT(*) as total,
          COALESCE(SUM(CASE WHEN scope = 'project' THEN 1 ELSE 0 END), 0) as project,
          COALESCE(SUM(CASE WHEN scope = 'global' THEN 1 ELSE 0 END), 0) as global,
          COALESCE(SUM(CASE WHEN scope = 'unknown' THEN 1 ELSE 0 END), 0) as unknown
        FROM notes
      `)
      .get() as any;

    // Trajectories counts
    const trajLive = db
      .prepare(`
        SELECT
          COUNT(*) as total,
          COALESCE(SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END), 0) as success,
          COALESCE(SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END), 0) as failed,
          COALESCE(SUM(CASE WHEN success IS NULL THEN 1 ELSE 0 END), 0) as unknown
        FROM trajectories
      `)
      .get() as any;

    let trajArchived = 0;
    try {
      const row = db.prepare('SELECT COUNT(*) as count FROM trajectory_archive').get() as any;
      trajArchived = row?.count ?? 0;
    } catch {
      trajArchived = 0;
    }

    // Observations counts
    const obsLive = db
      .prepare(`
        SELECT
          COUNT(*) as total,
          COALESCE(SUM(CASE WHEN failed = 1 THEN 1 ELSE 0 END), 0) as failed
        FROM observations
      `)
      .get() as any;

    let obsArchived = 0;
    try {
      const row = db.prepare('SELECT COUNT(*) as count FROM observations_archive').get() as any;
      obsArchived = row?.count ?? 0;
    } catch {
      obsArchived = 0;
    }

    // Summaries counts
    const sumCounts = db
      .prepare(`
        SELECT
          COUNT(*) as total,
          COALESCE(SUM(CASE WHEN verified = 1 THEN 1 ELSE 0 END), 0) as verified,
          COALESCE(SUM(CASE WHEN sources_expired = 1 THEN 1 ELSE 0 END), 0) as sources_expired
        FROM summaries
      `)
      .get() as any;

    // Failure patterns (count only active non-transient, non-stale patterns for health score)
    const ttlDays = resolveFailurePatternTtlDays();
    const fpCutoffEpoch =
      ttlDays > 0 ? Math.floor(Date.now() / 1000) - Math.floor(ttlDays * 86400) : null;
    const rawFailurePatterns = db
      .prepare('SELECT * FROM failure_patterns ORDER BY count DESC, last_seen_at DESC LIMIT 50')
      .all() as any[];
    const failurePatterns = rawFailurePatterns.map((fp) => ({
      ...fp,
      is_noise: isTransientFailureError(String(fp.error_text ?? '')),
      is_stale: fpCutoffEpoch !== null && Number(fp.last_seen_at) < fpCutoffEpoch,
    }));
    const allFpMeta = db
      .prepare('SELECT error_text, last_seen_at FROM failure_patterns')
      .all() as Array<{ error_text: string; last_seen_at: number }>;
    const fpTotal = allFpMeta.filter(
      (fp) =>
        !isTransientFailureError(String(fp.error_text ?? '')) &&
        (fpCutoffEpoch === null || Number(fp.last_seen_at) >= fpCutoffEpoch)
    ).length;

    // Dead letters count
    const dlRow = db.prepare('SELECT COUNT(*) as count FROM dead_letters').get() as any;
    const dlTotal = dlRow?.count ?? 0;

    const counts = {
      notes: {
        total: notesCounts?.total ?? 0,
        project: notesCounts?.project ?? 0,
        global: notesCounts?.global ?? 0,
        unknown: notesCounts?.unknown ?? 0,
      },
      trajectories: {
        total: trajLive?.total ?? 0,
        success: trajLive?.success ?? 0,
        failed: trajLive?.failed ?? 0,
        unknown: trajLive?.unknown ?? 0,
        archived: trajArchived,
      },
      observations: {
        total: obsLive?.total ?? 0,
        failed: obsLive?.failed ?? 0,
        archived: obsArchived,
      },
      summaries: {
        total: sumCounts?.total ?? 0,
        verified: sumCounts?.verified ?? 0,
        sources_expired: sumCounts?.sources_expired ?? 0,
      },
      failure_patterns: fpTotal,
      dead_letters: dlTotal,
    };

    // 3. Projects Breakdown
    const projects = db
      .prepare(`
        SELECT
          project_id,
          COALESCE(SUM(CASE WHEN source = 'note' THEN 1 ELSE 0 END), 0) as notes_count,
          COALESCE(SUM(CASE WHEN source = 'trajectory' THEN 1 ELSE 0 END), 0) as trajectories_count,
          COALESCE(SUM(CASE WHEN source = 'observation' THEN 1 ELSE 0 END), 0) as observations_count,
          COALESCE(SUM(CASE WHEN source = 'entity' THEN 1 ELSE 0 END), 0) as entities_count
        FROM (
          SELECT project_id, 'note' as source FROM notes WHERE project_id IS NOT NULL
          UNION ALL
          SELECT project_id, 'trajectory' as source FROM trajectories WHERE project_id IS NOT NULL
          UNION ALL
          SELECT project_id, 'observation' as source FROM observations WHERE project_id IS NOT NULL
          UNION ALL
          SELECT project_id, 'entity' as source FROM entities WHERE project_id IS NOT NULL
        )
        GROUP BY project_id
        ORDER BY (notes_count + trajectories_count + observations_count + entities_count) DESC
      `)
      .all() as any[];

    // 4. Type Distribution
    const typeDistribution = db
      .prepare(`
        SELECT type, COUNT(*) as count
        FROM notes
        GROUP BY type
        ORDER BY count DESC
      `)
      .all() as any[];

    // 5. Recent notes
    const recentNotes = listNotes({ limit: 15 });

    // 6. Unknown notes (Repair Queue - limit 150)
    const unknownNotes = listNotes({ scope: 'unknown', limit: 150 });

    // 7. Recent Trajectories
    const recentTrajectories = listTrajectories({ limit: 15 });

    // 8. Recent Observations
    const recentObservations = listObservations({ limit: 15 });

    // 9. Extractive Summaries with claims and sources (batched to eliminate N+1 queries)
    const rawSummaries = db
      .prepare(
        'SELECT id, scope, project_id, kind, window_from, window_to, outcome, producer_tier, producer_model, prompt_version, verified, version, supersedes, is_latest, sources_expired, created_at FROM summaries ORDER BY created_at DESC LIMIT 15'
      )
      .all() as any[];

    let summaries: any[] = [];
    if (rawSummaries.length > 0) {
      const summaryIds = rawSummaries.map((s) => s.id);
      const placeholders = summaryIds.map(() => '?').join(',');
      const allClaims = db
        .prepare(
          `SELECT id, summary_id, text, ordinal FROM summary_claims WHERE summary_id IN (${placeholders}) ORDER BY ordinal ASC`
        )
        .all(...summaryIds) as any[];
      const allSources = db
        .prepare(
          `SELECT summary_id, claim_id, record_id, record_type FROM summary_sources WHERE summary_id IN (${placeholders})`
        )
        .all(...summaryIds) as any[];

      const claimsBySummary = new Map<string, any[]>();
      for (const c of allClaims) {
        const list = claimsBySummary.get(c.summary_id) || [];
        list.push(c);
        claimsBySummary.set(c.summary_id, list);
      }
      const sourcesBySummary = new Map<string, any[]>();
      for (const s of allSources) {
        const list = sourcesBySummary.get(s.summary_id) || [];
        list.push(s);
        sourcesBySummary.set(s.summary_id, list);
      }

      summaries = rawSummaries.map((s) => ({
        ...s,
        claims: claimsBySummary.get(s.id) || [],
        sources: sourcesBySummary.get(s.id) || [],
      }));
    }

    // 10. Failure Patterns (already queried and annotated above)

    // 11. Dead Letters
    const dlItems = db
      .prepare('SELECT * FROM dead_letters ORDER BY created_at DESC LIMIT 25')
      .all() as any[];

    const dlByReason = db
      .prepare('SELECT reason, COUNT(*) as count FROM dead_letters GROUP BY reason ORDER BY count DESC')
      .all() as any[];

    const dlByProducer = db
      .prepare("SELECT COALESCE(producer, 'unknown') as producer, COUNT(*) as count FROM dead_letters GROUP BY producer ORDER BY count DESC")
      .all() as any[];

    const deadLetters = {
      items: dlItems,
      by_reason: dlByReason,
      by_producer: dlByProducer,
    };

    // 12. Client Spool Telemetry
    const spool = getSpoolStats();

    // 13. Sessions, Actions, and Lessons telemetry
    const sessRow = db
      .prepare(`
        SELECT
          COUNT(*) as total,
          COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) as active,
          COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) as completed,
          COALESCE(SUM(CASE WHEN status = 'abandoned' THEN 1 ELSE 0 END), 0) as abandoned
        FROM sessions
      `)
      .get() as any;
    const sessions = {
      total: sessRow?.total ?? 0,
      active: sessRow?.active ?? 0,
      completed: sessRow?.completed ?? 0,
      abandoned: sessRow?.abandoned ?? 0,
    };

    const actRow = db
      .prepare(`
        SELECT
          COUNT(*) as total,
          COALESCE(SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END), 0) as ready,
          COALESCE(SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END), 0) as blocked,
          COALESCE(SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END), 0) as in_progress,
          COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) as done
        FROM actions
      `)
      .get() as any;
    const actions = {
      total: actRow?.total ?? 0,
      ready: actRow?.ready ?? 0,
      blocked: actRow?.blocked ?? 0,
      in_progress: actRow?.in_progress ?? 0,
      done: actRow?.done ?? 0,
    };

    const lessonsRow = db
      .prepare(`SELECT COUNT(*) as count FROM notes WHERE type IN ('lesson', 'bug')`)
      .get() as any;
    const lessonsCount = lessonsRow?.count ?? 0;

    const entitiesRow = db
      .prepare(`SELECT COUNT(*) as count FROM entities`)
      .get() as any;
    const entitiesCount = entitiesRow?.count ?? 0;

    const nowIso = new Date().toISOString();
    const dueActionsRow = db
      .prepare(`
        SELECT COUNT(*) as count
        FROM actions
        WHERE status IN ('ready', 'in_progress')
          AND ((remind_at IS NOT NULL AND remind_at <= ?) OR (due_at IS NOT NULL AND due_at <= ?))
          AND (snooze_until IS NULL OR snooze_until <= ?)
      `)
      .get(nowIso, nowIso, nowIso) as any;
    const dueActionsCount = dueActionsRow?.count ?? 0;

    res.json({
      health,
      counts,
      projects,
      type_distribution: typeDistribution,
      recent_notes: recentNotes,
      unknown_notes: unknownNotes,
      recent_trajectories: recentTrajectories,
      recent_observations: recentObservations,
      summaries,
      failure_patterns: failurePatterns,
      dead_letters: deadLetters,
      spool,
      sessions,
      actions,
      lessonsCount,
      entities_count: entitiesCount,
      due_actions_count: dueActionsCount,
    });
  } catch (err) {
    next(err);
  }
});

function parseOptionalBoolQuery(raw: unknown): boolean | undefined {
  if (raw === true || raw === 'true' || raw === '1') return true;
  if (raw === false || raw === 'false' || raw === '0') return false;
  return undefined;
}

function parseOptionalStringQuery(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

// GET /dashboard/api/graph: Knowledge graph nodes & edges
dashboardRouter.get('/api/graph', (req: Request, res: Response, next: NextFunction) => {
  try {
    const graph = getKnowledgeGraph(parseGraphQuery(req.query as Record<string, unknown>));
    res.json(graph);
  } catch (err) {
    next(err);
  }
});

// GET /dashboard/api/graph/entities: List entities with hierarchical scoping
dashboardRouter.get('/api/graph/entities', (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = req.query as Record<string, unknown>;
    const entities = listEntities({
      projectId: parseOptionalStringQuery(q.project_id ?? q.projectId),
      scope: parseOptionalStringQuery(q.scope),
      includeAncestors: parseOptionalBoolQuery(q.include_ancestors ?? q.includeAncestors),
      includeChildren: parseOptionalBoolQuery(q.include_children ?? q.includeChildren),
      includeGlobal: parseOptionalBoolQuery(q.include_global ?? q.includeGlobal),
      entityType: parseOptionalStringQuery(q.entity_type ?? q.entityType),
      externalRef: parseOptionalStringQuery(q.external_ref ?? q.externalRef),
      userId: parseOptionalStringQuery(q.user_id ?? q.userId),
      limit: parseBoundedLimit(q.limit, 50, 200),
    });
    res.json({ entities });
  } catch (err) {
    next(err);
  }
});

// GET /dashboard/api/actions/due: Due/overdue reminders across project hierarchy
dashboardRouter.get('/api/actions/due', (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = req.query as Record<string, unknown>;
    const actions = getDueActions({
      projectId: parseOptionalStringQuery(q.project_id ?? q.projectId),
      includeAncestors: parseOptionalBoolQuery(q.include_ancestors ?? q.includeAncestors),
      includeChildren: parseOptionalBoolQuery(q.include_children ?? q.includeChildren),
      includeGlobal: parseOptionalBoolQuery(q.include_global ?? q.includeGlobal),
      before: parseOptionalStringQuery(q.before),
      userId: parseOptionalStringQuery(q.user_id ?? q.userId),
      unremindedOnly: parseOptionalBoolQuery(q.unreminded_only ?? q.unremindedOnly),
      limit: parseBoundedLimit(q.limit, 50, 200),
    });
    res.json({ actions });
  } catch (err) {
    next(err);
  }
});

function checkDashboardCsrf(req: Request, res: Response, next: NextFunction) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin) {
    try {
      const originHost = new URL(origin).host;
      if (host && originHost !== host) {
        const xRequestedWith = req.headers['x-requested-with'];
        const contentType = req.headers['content-type'];
        if (!xRequestedWith && (!contentType || !contentType.includes('application/json'))) {
          return res.status(403).json({
            error: {
              code: 'CSRF_REJECTED',
              message: 'Cross-origin request rejected',
            },
          });
        }
      }
    } catch {
      return res.status(403).json({
        error: {
          code: 'CSRF_REJECTED',
          message: 'Invalid Origin header',
        },
      });
    }
  }
  next();
}

// POST /dashboard/api/notes/:id/retire: Retire (or undo retire with valid_until: null or restore: true) a curated note
dashboardRouter.post('/api/notes/:id/retire', checkDashboardCsrf, (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!id) {
      res.status(400).json({ error: { code: 'INVALID_ID', message: 'Note id is required' } });
      return;
    }
    const rawBody = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const hasValidUntil = 'valid_until' in rawBody || 'validUntil' in rawBody;
    const rawValidUntil = 'valid_until' in rawBody ? rawBody.valid_until : rawBody.validUntil;
    const restore = rawBody.restore === true;
    const updated = hasValidUntil
      ? retireNote(id, rawValidUntil, { restore })
      : retireNote(id, undefined, { restore });
    res.json({ note: updated });
  } catch (err) {
    next(err);
  }
});

// POST /dashboard/api/notes/:id/supersede: Fork-guarded supersede wrapper (409 if target is_latest = 0)
// Strictly inherits parent.scope and parent.project_id so supersede cannot create cross-project forks.
dashboardRouter.post('/api/notes/:id/supersede', checkDashboardCsrf, (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!id) {
      res.status(400).json({ error: { code: 'INVALID_ID', message: 'Note id is required' } });
      return;
    }
    const parent = getNote(id);
    if (!parent) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: `Note '${id}' not found` } });
      return;
    }
    if (parent.is_latest === 0) {
      res.status(409).json({
        error: {
          code: 'ALREADY_SUPERSEDED',
          message: `Note '${id}' has already been superseded (is_latest = 0) and cannot be superseded again`,
        },
      });
      return;
    }

    const rawBody = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

    const created = createNote({
      scope: parent.scope,
      project_id: parent.project_id,
      user_id: 'user_id' in rawBody || 'userId' in rawBody ? (rawBody.user_id ?? rawBody.userId) : parent.user_id,
      agent_id: 'agent_id' in rawBody || 'agentId' in rawBody ? (rawBody.agent_id ?? rawBody.agentId) : parent.agent_id,
      session_id:
        'session_id' in rawBody || 'sessionId' in rawBody
          ? (rawBody.session_id ?? rawBody.sessionId)
          : parent.session_id,
      type: rawBody.type ?? parent.type,
      title: typeof rawBody.title === 'string' ? rawBody.title : parent.title,
      content: typeof rawBody.content === 'string' ? rawBody.content : parent.content,
      author: 'author' in rawBody ? rawBody.author : parent.author,
      authorKind:
        'authorKind' in rawBody || 'author_kind' in rawBody
          ? (rawBody.authorKind ?? rawBody.author_kind)
          : parent.author_kind,
      concepts: Array.isArray(rawBody.concepts) ? rawBody.concepts : parent.concepts,
      files: Array.isArray(rawBody.files) ? rawBody.files : parent.files,
      supersedes: id,
      event_at:
        'event_at' in rawBody || 'eventAt' in rawBody
          ? (rawBody.event_at ?? rawBody.eventAt)
          : parent.event_at,
      valid_from:
        'valid_from' in rawBody || 'validFrom' in rawBody
          ? (rawBody.valid_from ?? rawBody.validFrom)
          : parent.valid_from,
      valid_until:
        'valid_until' in rawBody || 'validUntil' in rawBody
          ? (rawBody.valid_until ?? rawBody.validUntil)
          : null,
    });
    res.status(201).json({ note: created, superseded_id: id });
  } catch (err) {
    next(err);
  }
});

// POST /dashboard/api/graph/entities: Upsert an entity node
dashboardRouter.post('/api/graph/entities', checkDashboardCsrf, (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const entity = upsertEntity(body);
    res.status(201).json({ entity });
  } catch (err) {
    next(err);
  }
});

// POST /dashboard/api/graph/edges: Link two graph nodes
dashboardRouter.post('/api/graph/edges', checkDashboardCsrf, (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const edge = linkEntities(body);
    res.status(201).json({ edge });
  } catch (err) {
    next(err);
  }
});

// DELETE /dashboard/api/graph/edges: Unlink graph edges by id, source_id, target_id, and/or relation
dashboardRouter.delete('/api/graph/edges', checkDashboardCsrf, (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawBody = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const input = { ...(req.query as Record<string, unknown>), ...rawBody };
    const result = unlinkEntities(input);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /dashboard/api/migrate: Imports notes from an existing agentmemory store
dashboardRouter.post('/api/migrate', checkDashboardCsrf, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await migrateAgentMemoryNotes();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /dashboard/api/drain-embed: Drains pending live embeddings
dashboardRouter.post('/api/drain-embed', checkDashboardCsrf, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await drainEmbedQueue({ maxBatches: 10, batchSize: 64 });
    res.json({
      success: true,
      ...result,
    });
  } catch (err) {
    next(err);
  }
});

// GET /dashboard/api/embed-queue: Inspect embed queue status counts and individual items
dashboardRouter.get('/api/embed-queue', (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawStatus = parseOptionalStringQuery(req.query.status);
    const allowedStatuses: EmbedStatus[] = ['pending', 'running', 'done', 'failed'];
    const status =
      rawStatus && allowedStatuses.includes(rawStatus as EmbedStatus)
        ? (rawStatus as EmbedStatus)
        : undefined;

    const rawType = parseOptionalStringQuery(req.query.record_type);
    const allowedTypes: EmbedRecordType[] = ['observation', 'trajectory', 'note', 'summary', 'entity', 'action'];
    const record_type =
      rawType && allowedTypes.includes(rawType as EmbedRecordType)
        ? (rawType as EmbedRecordType)
        : undefined;

    const target = parseOptionalStringQuery(req.query.target) || 'live';
    const rawLimit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 100;
    const limit = clampLimit(rawLimit, 100, 200);

    const summary = getEmbedQueueSummary(target);
    const items = listEmbedQueueItems({ status, record_type, target, limit });

    res.json({
      target,
      counts: summary.counts,
      by_record_type: summary.by_record_type,
      items,
    });
  } catch (err) {
    next(err);
  }
});

// GET /dashboard/api/dead-letters: List and summarize dead letters with optional filters
dashboardRouter.get('/api/dead-letters', (req: Request, res: Response, next: NextFunction) => {
  try {
    const source = parseOptionalStringQuery(req.query.source);
    const reason = parseOptionalStringQuery(req.query.reason);
    const producer = parseOptionalStringQuery(req.query.producer);
    const rawLimit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 100;
    const rawOffset = typeof req.query.offset === 'string' ? parseInt(req.query.offset, 10) : 0;
    const limit = clampLimit(rawLimit, 100, 200, { nonPositiveFallback: 'min' });
    const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;

    const stats = getDeadLetterStats();
    const items = listDeadLetters({ source, reason, producer, limit, offset });

    res.json({
      ...stats,
      items,
      limit,
      offset,
    });
  } catch (err) {
    next(err);
  }
});

// POST /dashboard/api/embed-queue/retry-failed: Requeue failed embed_queue items back to pending
dashboardRouter.post('/api/embed-queue/retry-failed', checkDashboardCsrf, (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = retryFailedEmbeds('*');
    logger.info({ requeued: result.requeued }, 'failed embed queue items requeued via dashboard');
    res.json({ success: true, requeued: result.requeued });
  } catch (err) {
    next(err);
  }
});

// DELETE /dashboard/api/embed-queue/failed: Permanently remove failed embed_queue rows
dashboardRouter.delete('/api/embed-queue/failed', checkDashboardCsrf, (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = clearFailedEmbeds('*');
    logger.info({ deleted: result.deleted }, 'failed embed queue items cleared via dashboard');
    res.json({ success: true, deleted: result.deleted });
  } catch (err) {
    next(err);
  }
});

// DELETE /dashboard/api/failure-patterns/:id: Dismiss a single failure pattern
dashboardRouter.delete('/api/failure-patterns/:id', checkDashboardCsrf, (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!id) {
      res.status(400).json({ error: { code: 'INVALID_ID', message: 'Failure pattern id is required' } });
      return;
    }
    const result = deleteFailurePattern(id);
    if (!result.deleted) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Failure pattern not found' } });
      return;
    }
    logger.info({ id }, 'failure pattern dismissed via dashboard');
    res.json({ success: true, id, deleted: true });
  } catch (err) {
    next(err);
  }
});

// POST /dashboard/api/failure-patterns/prune: Prune transient noise and stale failure patterns (or all)
dashboardRouter.post('/api/failure-patterns/prune', checkDashboardCsrf, (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawBody = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const clearAll = rawBody.all === true;
    const result = pruneFailurePatterns({ includeStale: true, clearAll });
    logger.info({ clearAll, deleted: result.deleted }, 'failure patterns pruned via dashboard');
    res.json({ success: true, deleted: result.deleted });
  } catch (err) {
    next(err);
  }
});

// DELETE /dashboard/api/dead-letters: Clear dead letters (optionally filtered by source/reason)
dashboardRouter.delete('/api/dead-letters', checkDashboardCsrf, (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawBody = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const source = parseOptionalStringQuery(rawBody.source ?? req.query.source);
    const reason = parseOptionalStringQuery(rawBody.reason ?? req.query.reason);

    const result = clearDeadLetters({ source, reason });
    logger.info({ source: source ?? null, reason: reason ?? null, deleted: result.deleted }, 'dead letters cleared via dashboard');

    res.json({
      success: true,
      deleted: result.deleted,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Live Event Streaming (SSE)
// ---------------------------------------------------------------------------
export const MAX_SSE_CLIENTS = 32;
const DEFAULT_SSE_KEEPALIVE_MS = 25_000;
let sseKeepaliveMs = DEFAULT_SSE_KEEPALIVE_MS;

export function setSseKeepaliveMsForTesting(ms: number | null): void {
  sseKeepaliveMs = ms === null ? DEFAULT_SSE_KEEPALIVE_MS : ms;
}

const activeSseClients = new Set<Response>();
const sseCleanupByRes = new Map<Response, () => void>();

export function getActiveSseClientCount(): number {
  return activeSseClients.size;
}

export function closeAllSseClients(): void {
  for (const [res, cleanup] of Array.from(sseCleanupByRes.entries())) {
    try {
      cleanup();
    } catch {
      // ignore cleanup errors during shutdown
    }
    try {
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch {
      // ignore socket shutdown errors during shutdown
    }
  }
  activeSseClients.clear();
  sseCleanupByRes.clear();
}

export function closeAllSseClientsForTesting(): void {
  closeAllSseClients();
}

function isSseStreamAuthValid(
  boundApiKeyId: string | null,
  boundCookieHeader: string | undefined,
  usedCookieAuth: boolean
): boolean {
  if (process.env.BRAIN_REQUIRE_API_KEY === '0') {
    return true;
  }
  try {
    if (usedCookieAuth) {
      return parseDashboardSessionCookie(boundCookieHeader) !== null;
    }
    if (boundApiKeyId) {
      const db = getDb();
      const row = db
        .prepare(
          `SELECT 1 FROM api_keys
           WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > datetime('now'))
           LIMIT 1`
        )
        .get(boundApiKeyId);
      return Boolean(row);
    }
    return !hasActiveApiKeys();
  } catch {
    return false;
  }
}

function buildSnapshotFromSqlite(limit = 30): BrainLiveEvent[] {
  const candidates: Array<BrainLiveEvent & { _tsMs: number }> = [];
  try {
    const db = getDb();

    const obsRows = db
      .prepare(
        `SELECT id, project_id, kind, tool_name, file_path, input, output, failed, created_at
         FROM observations
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: string;
      project_id: string | null;
      kind: string | null;
      tool_name: string | null;
      file_path: string | null;
      input: string | null;
      output: string | null;
      failed: number;
      created_at: number;
    }>;

    for (const row of obsRows) {
      const classified = classifyObservationEvent(row);
      const timestamp = toIsoTimestamp(row.created_at);
      candidates.push({
        seq: 0,
        id: `boot_obs_${row.id}`,
        category: classified.category,
        variant: classified.variant,
        domain: 'observations',
        message: formatLiveEventMessage(formatObservationEventMessage(row), 180),
        project_id: row.project_id ?? null,
        record_id: row.id,
        timestamp,
        _tsMs: Date.parse(timestamp) || 0,
      });
    }

    const sessRows = db
      .prepare(
        `SELECT id, project_id, status, started_at, ended_at
         FROM sessions
         ORDER BY COALESCE(ended_at, started_at) DESC, rowid DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: string;
      project_id: string | null;
      status: string;
      started_at: string;
      ended_at: string | null;
    }>;

    for (const row of sessRows) {
      const isRunning = row.status === 'active';
      const timestamp = toIsoTimestamp(row.ended_at || row.started_at);
      candidates.push({
        seq: 0,
        id: `boot_sess_${row.id}`,
        category: 'SESSION',
        variant: isRunning ? 'emerald' : 'neutral',
        domain: 'sessions',
        message: formatLiveEventMessage(
          isRunning
            ? `Session running: ${row.project_id ?? 'global'}`
            : `Session ended: ${row.project_id ?? 'global'}`,
          180
        ),
        project_id: row.project_id ?? null,
        record_id: row.id,
        timestamp,
        _tsMs: Date.parse(timestamp) || 0,
      });
    }

    const noteRows = db
      .prepare(
        `SELECT id, project_id, type, title, created_at, updated_at
         FROM notes
         WHERE is_latest = 1
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: string;
      project_id: string | null;
      type: string;
      title: string;
      created_at: number;
      updated_at: number;
    }>;

    for (const row of noteRows) {
      const timestamp = toIsoTimestamp(row.updated_at || row.created_at);
      candidates.push({
        seq: 0,
        id: `boot_note_${row.id}`,
        category: 'NOTE',
        variant: 'emerald',
        domain: 'notes',
        message: formatLiveEventMessage(`[${row.type}] ${row.title}`, 180),
        project_id: row.project_id ?? null,
        record_id: row.id,
        timestamp,
        _tsMs: Date.parse(timestamp) || 0,
      });
    }

    const actionRows = db
      .prepare(
        `SELECT id, project_id, status, priority, title, created_at, updated_at
         FROM actions
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: string;
      project_id: string | null;
      status: string;
      priority: string;
      title: string;
      created_at: string;
      updated_at: string;
    }>;

    for (const row of actionRows) {
      const timestamp = toIsoTimestamp(row.updated_at || row.created_at);
      candidates.push({
        seq: 0,
        id: `boot_act_${row.id}`,
        category: 'ACTION',
        variant: row.status === 'ready' ? 'emerald' : 'amber',
        domain: 'actions',
        message: formatLiveEventMessage(`[${row.priority}] ${row.title}`, 180),
        project_id: row.project_id ?? null,
        record_id: row.id,
        timestamp,
        _tsMs: Date.parse(timestamp) || 0,
      });
    }

    const dlRows = db
      .prepare(
        `SELECT id, source, reason, producer, created_at
         FROM dead_letters
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: string;
      source: string;
      reason: string;
      producer: string | null;
      created_at: number;
    }>;

    for (const row of dlRows) {
      const timestamp = toIsoTimestamp(row.created_at);
      candidates.push({
        seq: 0,
        id: `boot_dl_${row.id}`,
        category: 'DEAD LETTER',
        variant: 'rose',
        domain: 'dead_letters',
        message: formatLiveEventMessage(
          `[${row.source}/${row.reason}] ${row.producer || 'unknown'}`,
          180
        ),
        project_id: null,
        record_id: row.id,
        timestamp,
        _tsMs: Date.parse(timestamp) || 0,
      });
    }
  } catch {
    return [];
  }

  candidates.sort((a, b) => b._tsMs - a._tsMs);
  return candidates.slice(0, limit).map(({ _tsMs: _drop, ...ev }, idx) => ({
    ...ev,
    seq: -(idx + 1),
  }));
}

// GET /dashboard/api/events: Authenticated Server-Sent Events stream for live dashboard updates
dashboardRouter.get('/api/events', (req: Request, res: Response) => {
  if (activeSseClients.size >= MAX_SSE_CLIENTS) {
    res.status(503).json({
      error: {
        code: 'TOO_MANY_STREAMS',
        message: 'Maximum concurrent live event streams reached',
      },
    });
    return;
  }

  const boundApiKeyId = (req as AuthRequest).apiKeyId ?? null;
  const boundCookieHeader = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined;
  const hasBearerHeader =
    typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ');
  const usedCookieAuth =
    !hasBearerHeader && Boolean(boundCookieHeader && /(?:^|;\s*)brain_session=/.test(boundCookieHeader));

  activeSseClients.add(res);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.status(200);
  res.flushHeaders?.();

  let cleaned = false;
  let unsubscribe = () => {};
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    try {
      unsubscribe();
    } catch {
      // ignore
    }
    activeSseClients.delete(res);
    sseCleanupByRes.delete(res);
    req.off('close', cleanup);
    res.off('close', cleanup);
    res.off('error', cleanup);
  };

  sseCleanupByRes.set(res, cleanup);
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);

  const liveSnapshot = getRecentBrainEvents(30);
  const snapshot = liveSnapshot.length > 0 ? liveSnapshot : buildSnapshotFromSqlite(30);
  if (!res.writableEnded && !res.destroyed) {
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
  }

  unsubscribe = subscribeBrainEvents((ev) => {
    if (cleaned || res.writableEnded || res.destroyed) return;
    try {
      res.write(`id: ${ev.seq}\nevent: brain_event\ndata: ${JSON.stringify(ev)}\n\n`);
    } catch {
      cleanup();
    }
  });

  keepaliveTimer = setInterval(() => {
    if (cleaned || res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    if (!isSseStreamAuthValid(boundApiKeyId, boundCookieHeader, usedCookieAuth)) {
      try {
        res.write('event: auth_expired\ndata: {"reason":"session_invalid"}\n\n');
      } catch {
        // ignore write errors while closing invalid stream
      }
      cleanup();
      try {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      } catch {
        // ignore socket close errors
      }
      return;
    }
    try {
      res.write(': keepalive\n\n');
    } catch {
      cleanup();
    }
  }, sseKeepaliveMs);
  if (typeof keepaliveTimer.unref === 'function') {
    keepaliveTimer.unref();
  }
});
