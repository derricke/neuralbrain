import express, { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { getDb, isDatabaseUnavailableError } from './lib/db';
import { logger } from './lib/logger';
import { parseDurationMs } from './lib/recurrence';
import { normalizeProjectId } from './lib/scope';
import { optionalString, parseBoundedLimit, parseOptionalBoolQuery } from './lib/validation';
export { parseOptionalBoolQuery };
import { getAppVersion } from './lib/version';
import { getCorrelationId, requestTracing } from './middleware/tracing';
import { createRateLimiter } from './middleware/rateLimiter';
import { apiKeyAuth, hashApiKey, setDashboardSessionCookie } from './middleware/auth';
import { countStoreRecords, inspectDatabaseHealth, inspectSchemaAlignment } from './lib/storeDiagnostics';
import { getServiceResourceDiagnostics, resolveSafeEmbedderIdentity } from './lib/hostResources';
import { captureObservations, getObservation, listObservations } from './memory/observationStore';
import {
  captureTrajectories,
  getTrajectory,
  listTrajectories,
  runCleanup,
} from './memory/trajectoryStore';
import {
  createNote,
  getNote,
  getNotesByFile,
  listNotes,
  updateNoteScope,
} from './memory/noteStore';
import { getNoteHygiene, NOTE_HYGIENE_CONSTANTS } from './memory/noteHygiene';
import { sweepIdleSessions } from './memory/rollupSweeper';
import { formatCriticalWarnings, getFailurePatterns } from './memory/failurePatternStore';
import { listDeadLetters } from './memory/deadLetterStore';
import { getPendingEmbedCount } from './memory/embedQueueStore';
import {
  endSession,
  getLatestSessionSummary,
  getSessionDetails,
  getSessionReplay,
  listSessions,
  startSession,
} from './memory/sessionStore';
import {
  getEntity,
  getKnowledgeGraph,
  linkEntities,
  listEntities,
  parseGraphQuery,
  unlinkEntities,
  upsertEntity,
} from './memory/graphStore';
import { renameProject } from './memory/projectRename';
import { rederiveObservations } from './memory/rederiveStore';
import {
  ackReminders,
  checkReminders,
  createAction,
  getDueActions,
  getReadyActions,
  listActions,
  updateAction,
} from './memory/actionStore';
import { verifyOrCreateStoreMeta } from './learning/storeMeta';
import { resolveEmbedderRecipe } from './learning/embedding';
import { hybridSearch, MAX_TOKEN_BUDGET } from './learning/search';
import {
  drainEmbedQueue,
  probeQdrant,
  getReembedStatus,
  startReembed,
} from './learning/embedWorker';
import {
  formatConsolidationWarning,
  getConsolidationCandidates,
  getConsolidationStatus,
} from './consolidation/candidates';
import { verifyAndStoreSummary } from './consolidation/gate';
import { runAiConformanceDiagnostics } from './consolidation/fixtures';
import { releaseLease, runConsolidation } from './consolidation/runner';
import { describeAutoConsolidateConfig } from './consolidation/autoConsolidator';
import { describeAiConfig } from './ai/config';
import { getBreakerStatus } from './ai/circuitBreaker';
import { memoriesRouter } from './routes/memories';
import { learningRouter } from './routes/learning';
import { dashboardRouter } from './routes/dashboard';
import { maintenanceRouter } from './routes/maintenance';
import { mcpRouter } from './routes/mcp';

const SUMMARY_PUBLIC_COLUMNS =
  'id, scope, project_id, kind, window_from, window_to, outcome, producer_tier, producer_model, prompt_version, verified, version, supersedes, is_latest, sources_expired, created_at';

function parseBoundedOffset(raw: unknown, defaultOffset = 0): number {
  if (raw === undefined || raw === null || raw === '') return defaultOffset;
  const parsed = parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return defaultOffset;
  return parsed;
}

export function createApp(): express.Application {
  const app = express();

  // Basic middleware
  app.use(express.json({ limit: '10mb', strict: false }));

  // Global security headers
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (process.env.BRAIN_HTTPS === '1') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Middleware pipeline order: tracing -> auth -> rate limiter -> routes
  app.use(requestTracing);
  app.use(apiKeyAuth);
  app.use(createRateLimiter());

  // -------------------------------------------------------------------------
  // Health (unauthenticated, rate-limit exempt)
  // -------------------------------------------------------------------------
  app.get('/health', async (_req: Request, res: Response) => {
    let dbStatus = 'ok';
    try {
      getDb().prepare('SELECT 1').get();
    } catch {
      dbStatus = 'unavailable';
    }

    const qdrantStatus = await probeQdrant();

    let verification: any = {
      match: false,
      recipe: {
        embed_tier: 'none',
        embed_model: 'none',
        embed_model_id: 'none',
        embed_dim: 0,
      },
      mismatchReason: null,
    };
    let pendingEmbedCount = 0;

    if (dbStatus === 'ok') {
      try {
        verification = verifyOrCreateStoreMeta();
        pendingEmbedCount = getPendingEmbedCount('live');
      } catch {
        dbStatus = 'unavailable';
      }
    }

    const status =
      dbStatus === 'ok' && verification.match ? 'ok' : 'degraded';

    let resourceWarningsCount = 0;
    try {
      const { embed_tier, embed_model } =
        dbStatus === 'ok'
          ? {
              embed_tier: verification.recipe.embed_tier,
              embed_model: verification.recipe.embed_model,
            }
          : resolveSafeEmbedderIdentity(resolveEmbedderRecipe);
      resourceWarningsCount = getServiceResourceDiagnostics(embed_tier, embed_model).warnings.length;
    } catch {
      // Resource checks must never affect /health status or HTTP 200.
      resourceWarningsCount = 0;
    }

    res.json({
      status,
      version: getAppVersion(),
      db: dbStatus,
      qdrant: qdrantStatus,
      embed_queue_pending: pendingEmbedCount,
      resource_warnings: resourceWarningsCount,
      store_meta: {
        match: Boolean(verification.match),
        embed_tier: verification.recipe?.embed_tier ?? 'none',
        embed_model: verification.recipe?.embed_model ?? 'none',
        embed_model_id: verification.recipe?.embed_model_id ?? 'none',
        embed_dim: verification.recipe?.embed_dim ?? 0,
        mismatch_reason: verification.mismatchReason || null,
      },
    });
  });

  // -------------------------------------------------------------------------
  // Capture Hot-Paths (rate-limit exempt)
  // -------------------------------------------------------------------------
  app.post('/capture/observations', (req: Request, res: Response) => {
    if (!req.body || typeof req.body !== 'object') {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'Request body must be a valid JSON object or array',
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    const raw = req.body;
    const items = Array.isArray(raw) ? raw : (raw.observations ?? [raw]);
    const result = captureObservations(items);
    res.status(201).json(result);
  });

  app.post('/capture/trajectories', (req: Request, res: Response) => {
    if (!req.body || typeof req.body !== 'object') {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'Request body must be a valid JSON object or array',
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    const raw = req.body;
    const items = Array.isArray(raw) ? raw : (raw.trajectories ?? [raw]);
    const result = captureTrajectories(items);
    res.status(201).json(result);
  });

  // -------------------------------------------------------------------------
  // Retrieval & Search
  // -------------------------------------------------------------------------
  function validateSearchRequestParams(body: Record<string, unknown>): string | null {
    if (body.include_full_record !== undefined && typeof body.include_full_record !== 'boolean') {
      return 'include_full_record must be a boolean';
    }
    if (
      body.expand_session_neighbors !== undefined &&
      typeof body.expand_session_neighbors !== 'boolean'
    ) {
      return 'expand_session_neighbors must be a boolean';
    }
    if (body.dedupe_pairs !== undefined && typeof body.dedupe_pairs !== 'boolean') {
      return 'dedupe_pairs must be a boolean';
    }
    if (body.debug !== undefined && typeof body.debug !== 'boolean') {
      return 'debug must be a boolean';
    }
    if (body.min_score !== undefined) {
      const v = body.min_score;
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        return 'min_score must be a finite number >= 0';
      }
    }
    if (body.score_cliff_ratio !== undefined) {
      const v = body.score_cliff_ratio;
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 1) {
        return 'score_cliff_ratio must be a finite number in (0, 1]';
      }
    }
    if (body.min_results !== undefined) {
      const v = body.min_results;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
        return 'min_results must be a finite integer >= 0';
      }
    }
    if (body.max_tokens !== undefined) {
      const v = body.max_tokens;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_TOKEN_BUDGET) {
        return `max_tokens must be a finite integer between 1 and ${MAX_TOKEN_BUDGET}`;
      }
    }
    return null;
  }

  app.post('/search', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.body || typeof req.body.q !== 'string') {
        res.status(400).json({
          error: {
            code: 'INVALID_QUERY',
            message: "Missing or invalid query parameter 'q'",
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      const validationErr = validateSearchRequestParams(req.body as Record<string, unknown>);
      if (validationErr) {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: validationErr,
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      const response = await hybridSearch(req.body);
      res.json(response);
    } catch (err) {
      next(err);
    }
  });

  // -------------------------------------------------------------------------
  // Notes
  // -------------------------------------------------------------------------
  app.post('/notes', (req: Request, res: Response, next: NextFunction) => {
    try {
      const created = createNote({
        ...req.body,
        projectId: req.body.projectId ?? req.body.project_id,
        session_id: req.body.session_id ?? req.body.sessionId,
      });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.get('/notes/hygiene', (req: Request, res: Response, next: NextFunction) => {
    try {
      const projectId =
        optionalString(req.query.project_id ?? req.query.projectId, 'project_id') ?? undefined;
      const includeAncestors =
        parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? true;
      const includeChildren =
        parseOptionalBoolQuery(req.query.include_children ?? req.query.includeChildren) ?? false;
      const includeGlobal =
        parseOptionalBoolQuery(req.query.include_global ?? req.query.includeGlobal) ?? true;
      const userId =
        optionalString(req.query.user_id ?? req.query.userId, 'user_id') ?? undefined;
      const limit = parseBoundedLimit(
        req.query.limit,
        NOTE_HYGIENE_CONSTANTS.DEFAULT_HYGIENE_LIMIT,
        NOTE_HYGIENE_CONSTANTS.MAX_HYGIENE_LIMIT
      );
      const overlapLimit =
        req.query.overlap_limit !== undefined || req.query.overlapLimit !== undefined
          ? parseBoundedLimit(
              req.query.overlap_limit ?? req.query.overlapLimit,
              NOTE_HYGIENE_CONSTANTS.DEFAULT_OVERLAP_CAP,
              NOTE_HYGIENE_CONSTANTS.MAX_HYGIENE_LIMIT
            )
          : undefined;
      const now = optionalString(req.query.as_of ?? req.query.now, 'as_of') ?? undefined;

      const report = getNoteHygiene({
        projectId,
        includeAncestors,
        includeChildren,
        includeGlobal,
        userId,
        limit,
        overlapLimit,
        now,
      });
      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  app.get('/notes/:id', (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const note = getNote(id);
    if (!note) {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: `Note '${id}' not found`,
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    res.json(note);
  });

  app.patch('/notes/:id/scope', (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const updated = updateNoteScope(
        id,
        req.body.scope,
        req.body.projectId ?? req.body.project_id
      );
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.get('/notes', (req: Request, res: Response) => {
    const scope = req.query.scope as string | undefined;
    const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
    const includeAncestors =
      parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? true;
    const includeChildren =
      parseOptionalBoolQuery(req.query.include_children ?? req.query.includeChildren) ?? false;
    const includeGlobal =
      parseOptionalBoolQuery(req.query.include_global ?? req.query.includeGlobal) ?? true;
    const userId = (req.query.user_id || req.query.userId) as string | undefined;
    const concept = req.query.concept as string | undefined;
    const filePath = (req.query.file_path || req.query.filePath) as string | undefined;
    const excludeExpired =
      parseOptionalBoolQuery(req.query.exclude_expired ?? req.query.excludeExpired) ?? false;
    const limit = parseBoundedLimit(req.query.limit, 50, 200);
    const offset = parseBoundedOffset(req.query.offset, 0);

    let type: string[] | undefined;
    if (req.query.type) {
      type = Array.isArray(req.query.type)
        ? (req.query.type as string[])
        : [String(req.query.type)];
    }

    const notes = listNotes({
      scope,
      projectId,
      includeAncestors,
      includeChildren,
      includeGlobal,
      userId,
      type,
      concept,
      filePath,
      excludeExpired,
      limit,
      offset,
    });
    res.json(notes);
  });

  // Files -> Notes associations (support URL-encoded and wildcard paths)
  app.get(/^\/files\/(.+)\/notes$/, (req: Request, res: Response) => {
    const rawPath = Array.isArray(req.params[0]) ? req.params[0][0] : req.params[0];
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(String(rawPath));
    } catch {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'Malformed percent-encoding in file path',
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
    const includeAncestors =
      parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? true;
    const includeChildren =
      parseOptionalBoolQuery(req.query.include_children ?? req.query.includeChildren) ?? false;
    const includeGlobal =
      parseOptionalBoolQuery(req.query.include_global ?? req.query.includeGlobal) ?? true;
    const userId = (req.query.user_id || req.query.userId) as string | undefined;
    const excludeExpired =
      parseOptionalBoolQuery(req.query.exclude_expired ?? req.query.excludeExpired) ?? false;
    const limit = parseBoundedLimit(req.query.limit, 50, 200);
    const notes = getNotesByFile(decodedPath, projectId, limit, {
      includeAncestors,
      includeChildren,
      includeGlobal,
      userId,
      excludeExpired,
    });
    res.json(notes);
  });

  // -------------------------------------------------------------------------
  // Trajectories
  // -------------------------------------------------------------------------
  app.get('/trajectories/:id', (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const traj = getTrajectory(id);
    if (!traj) {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: `Trajectory '${id}' not found`,
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    res.json(traj);
  });

  app.get('/trajectories', (req: Request, res: Response) => {
    const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
    const scope = req.query.scope as string | undefined;
    const includeAncestors =
      parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? true;
    const includeChildren =
      parseOptionalBoolQuery(req.query.include_children ?? req.query.includeChildren) ?? false;
    const includeGlobal =
      parseOptionalBoolQuery(req.query.include_global ?? req.query.includeGlobal) ?? false;
    const userId = (req.query.user_id || req.query.userId) as string | undefined;
    const taskType = (req.query.task_type || req.query.taskType) as string | undefined;
    // 'unknown' is a third answer here, not a missing one: a swept rollup has
    // no outcome, and folding it into either branch would invent one.
    const rawSuccess = req.query.success;
    const successUnknown = rawSuccess === 'unknown' || rawSuccess === 'null';
    const success =
      rawSuccess !== undefined && !successUnknown
        ? rawSuccess === 'true' || rawSuccess === '1'
        : undefined;
    const rollupSourceParam = (req.query.rollup_source || req.query.rollupSource) as
      | string
      | undefined;
    const rollupSource =
      rollupSourceParam === 'signalled' || rollupSourceParam === 'swept'
        ? rollupSourceParam
        : undefined;
    const limit = parseBoundedLimit(req.query.limit, 50, 200);
    const offset = parseBoundedOffset(req.query.offset, 0);

    const list = listTrajectories({
      projectId,
      scope,
      includeAncestors,
      includeChildren,
      includeGlobal,
      userId,
      taskType,
      success,
      successUnknown,
      rollupSource,
      limit,
      offset,
    });
    res.json(list);
  });

  // -------------------------------------------------------------------------
  // Observations
  // -------------------------------------------------------------------------
  app.get('/observations/:id', (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const obs = getObservation(id);
    if (!obs) {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: `Observation '${id}' not found`,
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    res.json(obs);
  });

  app.get('/observations', (req: Request, res: Response) => {
    const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
    const scope = req.query.scope as string | undefined;
    const includeAncestors =
      parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? true;
    const includeChildren =
      parseOptionalBoolQuery(req.query.include_children ?? req.query.includeChildren) ?? false;
    const includeGlobal =
      parseOptionalBoolQuery(req.query.include_global ?? req.query.includeGlobal) ?? false;
    const userId = (req.query.user_id || req.query.userId) as string | undefined;
    const sessionId = (req.query.session_id || req.query.sessionId) as string | undefined;
    const failed =
      req.query.failed !== undefined ? parseInt(String(req.query.failed), 10) : undefined;
    const limit = parseBoundedLimit(req.query.limit, 50, 200);
    const offset = parseBoundedOffset(req.query.offset, 0);

    const list = listObservations({
      projectId,
      scope,
      includeAncestors,
      includeChildren,
      includeGlobal,
      userId,
      sessionId,
      failed,
      limit,
      offset,
    });
    res.json(list);
  });

  // -------------------------------------------------------------------------
  // Summaries
  // -------------------------------------------------------------------------
  app.get('/summaries/:id', (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const db = getDb();
    const summary = db
      .prepare(`SELECT ${SUMMARY_PUBLIC_COLUMNS} FROM summaries WHERE id = ?`)
      .get(id) as any;

    if (!summary) {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: `Summary '${id}' not found`,
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }

    const claims = db
      .prepare('SELECT id, summary_id, text, ordinal FROM summary_claims WHERE summary_id = ? ORDER BY ordinal ASC')
      .all(summary.id);
    const sources = db
      .prepare('SELECT summary_id, claim_id, record_id, record_type FROM summary_sources WHERE summary_id = ?')
      .all(summary.id);

    res.json({
      ...summary,
      claims,
      sources,
    });
  });

  app.get('/summaries', (req: Request, res: Response) => {
    const db = getDb();
    const conditions: string[] = [];
    const params: unknown[] = [];

    const rawProjectId = (req.query.project_id || req.query.projectId) as string | undefined;
    if (typeof rawProjectId === 'string' && rawProjectId.trim() !== '') {
      const norm = normalizeProjectId(rawProjectId);
      conditions.push('project_id = ?');
      params.push(norm.ok ? norm.projectId : rawProjectId.trim());
    }
    if (req.query.scope) {
      conditions.push('scope = ?');
      params.push(req.query.scope as string);
    }
    const rawUserId = (req.query.user_id || req.query.userId) as string | undefined;
    if (typeof rawUserId === 'string' && rawUserId.trim() !== '') {
      conditions.push('user_id = ?');
      params.push(rawUserId.trim());
    }
    if (req.query.kind) {
      conditions.push('kind = ?');
      params.push(req.query.kind as string);
    }
    if (req.query.only_latest !== 'false') {
      conditions.push('is_latest = 1');
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = parseBoundedLimit(req.query.limit, 50, 200);
    const offset = parseBoundedOffset(req.query.offset, 0);
    params.push(limit, offset);

    const summaries = db
      .prepare(`SELECT ${SUMMARY_PUBLIC_COLUMNS} FROM summaries ${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params) as any[];

    if (summaries.length === 0) {
      res.json([]);
      return;
    }

    const summaryIds = summaries.map((s) => s.id);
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

    const results = summaries.map((s) => ({
      ...s,
      claims: claimsBySummary.get(s.id) || [],
      sources: sourcesBySummary.get(s.id) || [],
    }));

    res.json(results);
  });

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------
  app.post('/sessions/start', (req: Request, res: Response, next: NextFunction) => {
    try {
      const session = startSession(req.body ?? {});
      res.status(201).json({ session });
    } catch (err) {
      next(err);
    }
  });

  app.post('/sessions/:id/end', (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const session = endSession(id, req.body ?? {});
      if (!session) {
        res.status(404).json({
          error: {
            code: 'NOT_FOUND',
            message: `Session '${id}' not found`,
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      res.json({ session });
    } catch (err) {
      next(err);
    }
  });

  app.get('/sessions', (req: Request, res: Response) => {
    const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
    const includeAncestors =
      parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? true;
    const includeChildren =
      parseOptionalBoolQuery(req.query.include_children ?? req.query.includeChildren) ?? false;
    const rawIncludeGlobal = parseOptionalBoolQuery(
      req.query.include_global ?? req.query.includeGlobal
    );
    const includeGlobal = projectId ? (rawIncludeGlobal ?? false) : rawIncludeGlobal;
    const userId = (req.query.user_id || req.query.userId) as string | undefined;
    const status = req.query.status as string | undefined;
    const agentName = (req.query.agent_name || req.query.agentName) as string | undefined;
    const limit = parseBoundedLimit(req.query.limit, 50, 200);

    const sessions = listSessions({
      projectId,
      includeAncestors,
      includeChildren,
      includeGlobal,
      userId,
      status,
      agentName,
      limit,
    });
    res.json({ sessions });
  });

  app.get('/sessions/:id', (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const limit = parseBoundedLimit(req.query.limit, 200, 500);
    const offset = parseBoundedOffset(req.query.offset);
    const details = getSessionDetails(id, { limit, offset });
    if (!details) {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: `Session '${id}' not found`,
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    res.json(details);
  });

  app.get('/sessions/:id/replay', (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const limit = parseBoundedLimit(req.query.limit, 200, 500);
    const offset = parseBoundedOffset(req.query.offset);
    const replay = getSessionReplay(id, { limit, offset });
    if (!replay) {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: `Session '${id}' not found`,
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    res.json(replay);
  });

  // -------------------------------------------------------------------------
  // Knowledge Graph
  // -------------------------------------------------------------------------
  app.get('/graph', (req: Request, res: Response) => {
    const graph = getKnowledgeGraph(parseGraphQuery(req.query as Record<string, unknown>));
    res.json(graph);
  });

  app.post('/graph/entities', (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: 'Request body must be a JSON object',
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      const entity = upsertEntity(req.body);
      res.status(201).json({ entity });
    } catch (err) {
      next(err);
    }
  });

  app.get('/graph/entities', (req: Request, res: Response) => {
    const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
    const scope = req.query.scope as string | undefined;
    const includeAncestors =
      parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? true;
    const includeChildren =
      parseOptionalBoolQuery(req.query.include_children ?? req.query.includeChildren) ?? false;
    const includeGlobal = parseOptionalBoolQuery(
      req.query.include_global ?? req.query.includeGlobal
    );
    const entityType = (req.query.entity_type || req.query.entityType) as string | undefined;
    const externalRef = (req.query.external_ref || req.query.externalRef) as string | undefined;
    const userId = (req.query.user_id || req.query.userId) as string | undefined;
    const limit = parseBoundedLimit(req.query.limit, 50, 200);

    const entities = listEntities({
      projectId,
      scope,
      includeAncestors,
      includeChildren,
      includeGlobal,
      entityType,
      externalRef,
      userId,
      limit,
    });
    res.json({ entities });
  });

  app.get('/graph/entities/:id', (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const entity = getEntity(id);
    if (!entity) {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: `Entity '${id}' not found`,
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    res.json({ entity });
  });

  app.post('/graph/edges', (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: 'Request body must be a JSON object',
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      const edge = linkEntities(req.body);
      res.status(201).json({ edge });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/graph/edges', (req: Request, res: Response, next: NextFunction) => {
    try {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const result = unlinkEntities({
        id: (body.id ?? req.query.id) as string | undefined,
        source_id: (body.source_id ??
          body.sourceId ??
          req.query.source_id ??
          req.query.sourceId) as string | undefined,
        target_id: (body.target_id ??
          body.targetId ??
          req.query.target_id ??
          req.query.targetId) as string | undefined,
        relation: (body.relation ?? req.query.relation) as string | undefined,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/graph/edges/:id', (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const result = unlinkEntities({ id });
      if (result.deleted === 0) {
        res.status(404).json({
          error: {
            code: 'NOT_FOUND',
            message: `Edge '${id}' not found`,
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------
  app.post('/actions', (req: Request, res: Response, next: NextFunction) => {
    try {
      const action = createAction(req.body ?? {});
      res.status(201).json({ action });
    } catch (err) {
      next(err);
    }
  });

  app.get('/actions/due', (req: Request, res: Response, next: NextFunction) => {
    try {
      const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
      const includeAncestors =
        parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? true;
      const includeChildren =
        parseOptionalBoolQuery(req.query.include_children ?? req.query.includeChildren) ?? false;
      const includeGlobal =
        parseOptionalBoolQuery(req.query.include_global ?? req.query.includeGlobal) ?? true;
      const userId = (req.query.user_id || req.query.userId) as string | undefined;
      const before = req.query.before as string | undefined;
      const unremindedOnly = parseOptionalBoolQuery(
        req.query.unreminded_only ?? req.query.unremindedOnly
      );
      const rawCooldownMs = req.query.cooldown_ms ?? req.query.cooldownMs;
      let cooldownMs: number | undefined;
      if (rawCooldownMs !== undefined && rawCooldownMs !== '') {
        cooldownMs = Number(rawCooldownMs);
      } else if (typeof req.query.cooldown === 'string' && req.query.cooldown.trim() !== '') {
        const parsedMs = parseDurationMs(req.query.cooldown);
        if (parsedMs === null) {
          const err = new Error(`Invalid cooldown duration '${req.query.cooldown}'`);
          (err as any).code = 'SCHEMA_INVALID';
          throw err;
        }
        cooldownMs = parsedMs;
      }
      const limit = parseBoundedLimit(req.query.limit, 50, 200);

      const actions = getDueActions({
        projectId,
        includeAncestors,
        includeChildren,
        includeGlobal,
        userId,
        before,
        unremindedOnly,
        cooldownMs,
        limit,
      });
      res.json({ actions });
    } catch (err) {
      next(err);
    }
  });

  app.post('/actions/reminders/check', (req: Request, res: Response, next: NextFunction) => {
    try {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const projectId = (body.project_id ?? body.projectId) as string | undefined;
      const includeAncestors =
        parseOptionalBoolQuery(body.include_ancestors ?? body.includeAncestors) ?? true;
      const includeChildren =
        parseOptionalBoolQuery(body.include_children ?? body.includeChildren) ?? false;
      const includeGlobal =
        parseOptionalBoolQuery(body.include_global ?? body.includeGlobal) ?? true;
      const userId = (body.user_id ?? body.userId) as string | undefined;
      const before = body.before as string | undefined;
      const rawCooldownMs = body.cooldown_ms ?? body.cooldownMs;
      let cooldownMs: number | undefined;
      if (rawCooldownMs !== undefined && rawCooldownMs !== null && rawCooldownMs !== '') {
        cooldownMs = typeof rawCooldownMs === 'boolean' ? Number.NaN : Number(rawCooldownMs);
      } else if (typeof body.cooldown === 'string' && body.cooldown.trim() !== '') {
        const parsedMs = parseDurationMs(body.cooldown);
        if (parsedMs === null) {
          const err = new Error(`Invalid cooldown duration '${body.cooldown}'`);
          (err as any).code = 'SCHEMA_INVALID';
          throw err;
        }
        cooldownMs = parsedMs;
      }
      const dryRun = parseOptionalBoolQuery(body.dry_run ?? body.dryRun) ?? false;
      const limit =
        body.limit !== undefined && body.limit !== null && body.limit !== ''
          ? parseBoundedLimit(body.limit, 50, 200)
          : undefined;

      const result = checkReminders({
        projectId,
        includeAncestors,
        includeChildren,
        includeGlobal,
        userId,
        before,
        cooldownMs,
        dryRun,
        limit,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/actions/reminders/ack', (req: Request, res: Response, next: NextFunction) => {
    try {
      if (
        !req.body ||
        typeof req.body !== 'object' ||
        Array.isArray(req.body) ||
        !Array.isArray(req.body.ids)
      ) {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: 'ids must be an array of action IDs',
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      const result = ackReminders(
        req.body.ids,
        req.body.reminded_at ?? req.body.remindedAt
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/actions', (req: Request, res: Response, next: NextFunction) => {
    try {
      const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
      const includeAncestors =
        parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? true;
      const includeChildren =
        parseOptionalBoolQuery(req.query.include_children ?? req.query.includeChildren) ?? false;
      const includeGlobal =
        parseOptionalBoolQuery(req.query.include_global ?? req.query.includeGlobal) ?? true;
      const userId = (req.query.user_id || req.query.userId) as string | undefined;
      const sessionId = (req.query.session_id || req.query.sessionId) as string | undefined;
      const dueOnly = parseOptionalBoolQuery(req.query.due_only ?? req.query.dueOnly) ?? false;
      const before = req.query.before as string | undefined;
      const limit = parseBoundedLimit(req.query.limit, 50, 200);

      let status: string | string[] | undefined;
      if (req.query.status) {
        status = Array.isArray(req.query.status)
          ? (req.query.status as string[])
          : String(req.query.status);
      }

      const actions = listActions({
        projectId,
        includeAncestors,
        includeChildren,
        includeGlobal,
        userId,
        status,
        sessionId,
        dueOnly,
        before,
        limit,
      });
      res.json({ actions });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/actions/:id', (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const action = updateAction(id, req.body ?? {});
      if (!action) {
        res.status(404).json({
          error: {
            code: 'NOT_FOUND',
            message: `Action '${id}' not found`,
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      res.json({ action });
    } catch (err) {
      next(err);
    }
  });

  // -------------------------------------------------------------------------
  // Push Injection
  // -------------------------------------------------------------------------
  app.get('/inject', (req: Request, res: Response) => {
    const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
    const taskType = (req.query.task_type || req.query.taskType) as string | undefined;
    const userId = (req.query.user_id || req.query.userId) as string | undefined;
    const limit = parseBoundedLimit(req.query.limit, 5, 200);

    const failure_patterns = getFailurePatterns({
      projectId,
      taskType,
      includeAncestors: true,
      includeGlobal: true,
      userId,
      limit,
    });

    const prior_outcomes = listTrajectories({
      projectId,
      taskType,
      includeAncestors: true,
      userId,
      limit,
    });

    const ready_actions = getReadyActions({
      projectId,
      includeAncestors: true,
      includeGlobal: true,
      userId,
      limit,
    });

    const due_actions = getDueActions({
      projectId,
      includeAncestors: true,
      includeGlobal: true,
      userId,
      limit,
    });

    const latest_session_summary = getLatestSessionSummary(projectId, { userId });

    const lessons = listNotes({
      projectId,
      includeAncestors: true,
      includeGlobal: true,
      userId,
      type: ['lesson', 'bug', 'pattern'],
      excludeExpired: true,
      prioritizeExact: true,
      limit,
    });

    const notes = listNotes({
      projectId,
      includeAncestors: true,
      includeGlobal: true,
      userId,
      type: ['architecture', 'workflow', 'preference', 'fact'],
      excludeExpired: true,
      prioritizeExact: true,
      limit,
    });

    const formatted_warnings = formatCriticalWarnings(failure_patterns);
    const consolidation_warning = formatConsolidationWarning(
      getConsolidationStatus(projectId),
      projectId
    );

    res.json({
      failure_patterns,
      prior_outcomes,
      ready_actions,
      due_actions,
      latest_session_summary,
      lessons,
      notes,
      formatted_warnings,
      consolidation_warning,
    });
  });

  // -------------------------------------------------------------------------
  // Consolidation
  // -------------------------------------------------------------------------
  app.get('/consolidate/candidates', (req: Request, res: Response) => {
    const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
    const limit = parseBoundedLimit(req.query.limit, 5, 200);
    const rawLeaseDuration =
      req.query.lease_duration_sec !== undefined
        ? parseInt(String(req.query.lease_duration_sec), 10)
        : undefined;
    const leaseDurationSec =
      rawLeaseDuration !== undefined && Number.isFinite(rawLeaseDuration) && rawLeaseDuration > 0
        ? rawLeaseDuration
        : undefined;

    const rawExclude = req.query.exclude_sessions;
    const excludeSessionIds =
      typeof rawExclude === 'string' && rawExclude.trim() !== ''
        ? rawExclude
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 200)
        : undefined;

    const result = getConsolidationCandidates({
      projectId,
      limit,
      leaseDurationSec,
      excludeSessionIds,
    });
    res.json(result);
  });

  app.post('/consolidate/leases/:leaseId/release', (req: Request, res: Response) => {
    const leaseId = String(req.params.leaseId || '').trim();
    if (!leaseId) {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'leaseId is required',
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    const released = releaseLease(leaseId);
    res.json({ ok: true, lease_id: leaseId, released });
  });

  app.post('/consolidate/summaries', (req: Request, res: Response) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'Request body must be a valid JSON object',
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    const result = verifyAndStoreSummary(req.body);
    if (!result.ok) {
      res.status(result.status).json({
        error: {
          code: result.reason,
          message: result.message,
          details: result.details,
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }
    res.status(result.status).json(result);
  });

  // Runs the configured server-side producer (`remote` or `vendor`). With the
  // default tier `agent` it does nothing but say so: the host agent pulls
  // candidates above and posts summaries back, holding no key at all.
  app.post('/consolidate/run', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = req.body ?? {};
      const rawTier = typeof body.tier === 'string' ? body.tier.trim().toLowerCase() : undefined;
      if (rawTier !== undefined && rawTier !== '' && rawTier !== 'vendor' && rawTier !== 'remote') {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: `Invalid tier '${body.tier}': expected 'vendor' or 'remote'`,
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      const report = await runConsolidation({
        projectId: body.project_id ?? body.projectId,
        limit: body.limit ? parseInt(String(body.limit), 10) : undefined,
        leaseDurationSec: body.lease_duration_sec
          ? parseInt(String(body.lease_duration_sec), 10)
          : undefined,
        tier: rawTier === 'vendor' || rawTier === 'remote' ? rawTier : undefined,
      });
      res.status(report.status === 'misconfigured' ? 400 : 200).json(report);
    } catch (err) {
      next(err);
    }
  });

  // -------------------------------------------------------------------------
  // Operations & Maintenance
  // -------------------------------------------------------------------------
  app.use('/maintenance', maintenanceRouter);

  app.post('/maintenance/cleanup', (_req: Request, res: Response) => {
    const result = runCleanup();
    res.json(result);
  });

  /**
   * Roll up sessions nobody closed. Arithmetic only, idempotent, and the
   * safety net behind the explicit `observation_ids` path — see
   * src/memory/rollupSweeper.ts.
   */
  app.post('/maintenance/rollup-sweep', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawIdle = body.idle_minutes ?? body.idleMinutes ?? req.query.idle_minutes;
    const rawLimit = body.limit ?? req.query.limit;

    const idleMinutes = rawIdle !== undefined ? Number(rawIdle) : undefined;
    if (idleMinutes !== undefined && (!Number.isFinite(idleMinutes) || idleMinutes < 0)) {
      res.status(400).json({
        error: {
          code: 'SCHEMA_INVALID',
          message: 'idle_minutes must be a non-negative number',
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }

    const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
      res.status(400).json({
        error: {
          code: 'SCHEMA_INVALID',
          message: 'limit must be a positive number',
          trace_id: getCorrelationId(req),
        },
      });
      return;
    }

    const result = sweepIdleSessions({ idleMinutes, limit });
    res.json(result);
  });

  app.post('/maintenance/reembed', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const currentStatus = getReembedStatus();
      if (currentStatus.status === 'running') {
        res.status(409).json({
          error: {
            code: 'REEMBED_IN_PROGRESS',
            message: 'A re-embedding process is already running',
            status: currentStatus,
            trace_id: getCorrelationId(_req),
          },
        });
        return;
      }
      const result = await startReembed();
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/maintenance/reembed', (_req: Request, res: Response) => {
    res.json(getReembedStatus());
  });

  app.post('/maintenance/rename-project', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const fromId = body.from_project_id ?? body.fromProjectId;
      const toId = body.to_project_id ?? body.toProjectId;

      if (typeof fromId !== 'string' || typeof toId !== 'string') {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: 'from_project_id and to_project_id strings are required',
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }

      const result = await renameProject(fromId, toId);
      res.json(result);
    } catch (err: any) {
      if (err instanceof Error && (err.message.startsWith('Invalid ') || err.message.includes('must be different'))) {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: err.message,
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      next(err);
    }
  });

  /**
   * Batched, resumable, idempotent recomputation of derived observation fields
   * (`condensed_text`, `resolved_dates_json`, `signal_tags`, `pair_id`, `turn_index`)
   * across live and archived observations, plus stale entity-edge cleanup and
   * deterministic entity re-linking on live observations only.
   */
  app.post('/maintenance/rederive', (req: Request, res: Response, next: NextFunction) => {
    try {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};

      const rawBatchSize = body.batch_size ?? body.batchSize;
      let batchSize: number | undefined;
      if (rawBatchSize !== undefined && rawBatchSize !== null) {
        if (typeof rawBatchSize !== 'number' || !Number.isFinite(rawBatchSize)) {
          res.status(400).json({
            error: {
              code: 'SCHEMA_INVALID',
              message: 'batch_size must be a finite number',
              trace_id: getCorrelationId(req),
            },
          });
          return;
        }
        batchSize = rawBatchSize;
      }

      const rawIncludeArchive = body.include_archive ?? body.includeArchive;
      if (rawIncludeArchive !== undefined && typeof rawIncludeArchive !== 'boolean') {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: 'include_archive must be a boolean',
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }

      const rawDryRun = body.dry_run ?? body.dryRun;
      if (rawDryRun !== undefined && typeof rawDryRun !== 'boolean') {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: 'dry_run must be a boolean',
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }

      const result = rederiveObservations({
        batchSize,
        cursor: body.cursor as string | null | undefined,
        includeArchive: rawIncludeArchive as boolean | undefined,
        scope: body.scope as string | null | undefined,
        projectId: (body.project_id ?? body.projectId) as string | null | undefined,
        dryRun: rawDryRun as boolean | undefined,
      });

      res.json(result);
    } catch (err: any) {
      if (err && typeof err === 'object' && err.code === 'SCHEMA_INVALID') {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: err instanceof Error ? err.message : String(err),
            trace_id: getCorrelationId(req),
          },
        });
        return;
      }
      next(err);
    }
  });

  // -------------------------------------------------------------------------
  // In-Service API Key Management (Single-Writer Compliant)
  // -------------------------------------------------------------------------
  app.get('/maintenance/api-keys', (_req: Request, res: Response) => {
    const traceId = getCorrelationId(_req);
    try {
      const db = getDb();
      const keys = db
        .prepare(
          `SELECT id, name, created_at, last_used_at, expires_at
           FROM api_keys
           WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > datetime('now'))
           ORDER BY created_at DESC`
        )
        .all();
      res.json(keys);
    } catch (err) {
      logger.error({ error: err, traceId }, 'failed to list api keys');
      res.status(500).json({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to list API keys',
          trace_id: traceId,
        },
      });
    }
  });

  app.post('/maintenance/api-keys', (req: Request, res: Response) => {
    const traceId = getCorrelationId(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    let name = typeof body.name === 'string' ? body.name.trim() : 'agent-key';
    if (!name) name = 'agent-key';
    if (name.length > 100) {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'name must be at most 100 characters',
          trace_id: traceId,
        },
      });
      return;
    }

    let expiresIn: number | null = null;
    const rawExpires = body.expires_in_seconds ?? body.expiresInSeconds ?? body.expires_in;
    if (rawExpires !== undefined && rawExpires !== null) {
      const val = Number(rawExpires);
      if (!Number.isFinite(val) || val <= 0) {
        res.status(400).json({
          error: {
            code: 'BAD_REQUEST',
            message: 'expires_in_seconds must be a positive number',
            trace_id: traceId,
          },
        });
        return;
      }
      expiresIn = val;
    }

    try {
      const id = crypto.randomUUID();
      const rawKey = crypto.randomBytes(32).toString('hex');
      const hashedKey = hashApiKey(rawKey);
      const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;
      const createdAt = new Date().toISOString();

      const db = getDb();
      db.prepare(`
        INSERT INTO api_keys (id, name, key, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, name, hashedKey, expiresAt, createdAt);

      logger.info({ keyId: id, name }, 'api key created via maintenance endpoint');

      if (req.headers['x-requested-with']) {
        setDashboardSessionCookie(res, id, name, req.secure);
      }

      res.status(201).json({
        id,
        name,
        key: rawKey,
        created_at: createdAt,
        expires_at: expiresAt,
      });
    } catch (err) {
      logger.error({ error: err, traceId }, 'failed to create api key');
      res.status(500).json({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create API key',
          trace_id: traceId,
        },
      });
    }
  });

  app.delete('/maintenance/api-keys/:id', (req: Request, res: Response) => {
    const traceId = getCorrelationId(req);
    const keyId = req.params.id;
    if (!keyId) {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: 'API key ID is required',
          trace_id: traceId,
        },
      });
      return;
    }

    try {
      const db = getDb();
      const result = db.prepare(`DELETE FROM api_keys WHERE id = ?`).run(keyId);
      if (result.changes === 0) {
        res.status(404).json({
          error: {
            code: 'NOT_FOUND',
            message: `API key '${keyId}' not found`,
            trace_id: traceId,
          },
        });
        return;
      }

      logger.info({ keyId }, 'api key deleted via maintenance endpoint');
      res.json({ success: true, id: keyId });
    } catch (err) {
      logger.error({ error: err, traceId }, 'failed to delete api key');
      res.status(500).json({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to delete API key',
          trace_id: traceId,
        },
      });
    }
  });

  app.get('/diagnostics/ai', (_req: Request, res: Response) => {
    const diagnostics = runAiConformanceDiagnostics();
    res.json(diagnostics);
  });

  // Read-only store inspection for `neuralbrain doctor`. The doctor asks the
  // service instead of opening the database file itself, so the service stays
  // the only process with the file open for writing.
  app.get('/diagnostics/store', (_req: Request, res: Response) => {
    const db = getDb();
    const health = inspectDatabaseHealth(db);
    res.json({
      db: health,
      schema: health.ok ? inspectSchemaAlignment(db) : { aligned: false, issues: ['database unavailable'] },
      counts: health.ok ? countStoreRecords(db) : null,
    });
  });

  // Resolved generative configuration. Never includes an API key or any part
  // of one — it reports only which env var a tier needs.
  app.get('/diagnostics/ai-config', (_req: Request, res: Response) => {
    res.json({
      ...describeAiConfig(),
      auto_consolidate: describeAutoConsolidateConfig(),
      circuit_breakers: getBreakerStatus(),
    });
  });

  // Authenticated host/container memory and embedder budget diagnostics (D26).
  app.get('/diagnostics/resources', (_req: Request, res: Response) => {
    const { embed_tier, embed_model } = resolveSafeEmbedderIdentity(resolveEmbedderRecipe);
    res.json(getServiceResourceDiagnostics(embed_tier, embed_model));
  });

  app.get('/failure-patterns', (req: Request, res: Response) => {
    const projectId = (req.query.project_id || req.query.projectId) as string | undefined;
    const taskType = (req.query.task_type || req.query.taskType) as string | undefined;
    const includeAncestors =
      parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? true;
    const includeChildren =
      parseOptionalBoolQuery(req.query.include_children ?? req.query.includeChildren) ?? false;
    const includeGlobal =
      parseOptionalBoolQuery(req.query.include_global ?? req.query.includeGlobal) ?? true;
    const userId = (req.query.user_id || req.query.userId) as string | undefined;
    const limit = parseBoundedLimit(req.query.limit, 50, 200);

    const patterns = getFailurePatterns({
      projectId,
      taskType,
      includeAncestors,
      includeChildren,
      includeGlobal,
      userId,
      limit,
    });
    res.json(patterns);
  });

  app.get('/dead-letters', (req: Request, res: Response) => {
    const source = req.query.source as string | undefined;
    const reason = req.query.reason as string | undefined;
    const producer = req.query.producer as string | undefined;
    const limit = parseBoundedLimit(req.query.limit, 50, 200);
    const offset = parseBoundedOffset(req.query.offset, 0);

    const deadLetters = listDeadLetters({
      source,
      reason,
      producer,
      limit,
      offset,
    });
    res.json(deadLetters);
  });

  // -------------------------------------------------------------------------
  // Dashboard & Operator Console
  // -------------------------------------------------------------------------
  app.get('/', (_req: Request, res: Response) => {
    res.redirect(302, '/dashboard');
  });
  app.use('/dashboard', dashboardRouter);

  // -------------------------------------------------------------------------
  // Legacy mounted routes
  // -------------------------------------------------------------------------
  app.use('/memories', memoriesRouter);
  app.use('/learning', learningRouter);
  app.use('/mcp', mcpRouter);

  // -------------------------------------------------------------------------
  // Standard Error Handler
  // -------------------------------------------------------------------------
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    const traceId = getCorrelationId(req);
    logger.error(
      {
        path: req.path,
        method: req.method,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
        traceId,
      },
      'unhandled error during request processing'
    );

    if (isDatabaseUnavailableError(err)) {
      res.status(503).json({
        error: {
          code: 'DATABASE_UNAVAILABLE',
          message: err.message,
          trace_id: traceId,
        },
      });
      return;
    }

    if (err.code === 'SCOPE_REQUIRED') {
      res.status(400).json({
        error: {
          code: 'SCOPE_REQUIRED',
          message: err.message,
          trace_id: traceId,
        },
      });
      return;
    }

    if (
      err.status === 400 ||
      err.statusCode === 400 ||
      err instanceof SyntaxError ||
      err.type === 'entity.parse.failed'
    ) {
      res.status(400).json({
        error: {
          code: 'BAD_REQUEST',
          message: err.message,
          trace_id: traceId,
        },
      });
      return;
    }

    if (err.code === 'SCHEMA_INVALID' || err.code === 'PARENT_NOT_FOUND') {
      res.status(400).json({
        error: {
          code: err.code,
          message: err.message,
          trace_id: traceId,
        },
      });
      return;
    }

    if (err.code === 'NOT_FOUND') {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: err.message,
          trace_id: traceId,
        },
      });
      return;
    }

    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal Server Error',
        trace_id: traceId,
      },
    });
  });

  return app;
}

export const app = createApp();
