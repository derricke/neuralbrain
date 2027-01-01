import fs from 'fs';
import { pipeline } from 'stream';
import { Router, Request, Response, NextFunction } from 'express';
import { logger } from '../lib/logger';
import { AuthRequest } from '../middleware/auth';
import { getCorrelationId } from '../middleware/tracing';
import { parseOptionalBoolQuery } from '../lib/validation';
import {
  buildReadOnlyExport,
  createOnlineBackup,
  formatCompactUtcStamp,
  formatExportMarkdown,
  isBackupError,
  listBackups,
  resolveBackupFilePath,
} from '../memory/backupStore';
import { fetchJsonOrText, loadAgentMemorySource } from '../import/detect';
import { resolveDefaultScope, runImport } from '../import/importService';
import { IMPORT_SOURCES, ImportRequest, ImportSourceType } from '../import/types';

export const maintenanceRouter = Router();

/**
 * Explicit verified-identity guard for backup and export endpoints.
 *
 * `apiKeyAuth` runs globally and allows bearer API keys OR signed
 * `brain_session` cookies, but skips setting `req.apiKeyId` when
 * `BRAIN_REQUIRE_API_KEY=0` and sets synthetic IDs (`bootstrap-claim` /
 * `dashboard-session`) before any real API key exists. Because SQLite backups
 * and full exports expose the entire store, require a real verified API key
 * identity (either via Bearer header or signed `brain_session` cookie).
 */
function requireVerifiedApiKey(req: AuthRequest, res: Response, next: NextFunction): void {
  const traceId = getCorrelationId(req);
  if (
    !req.apiKeyId ||
    req.apiKeyId === 'bootstrap-claim' ||
    req.apiKeyId === 'dashboard-session'
  ) {
    logger.warn(
      { path: req.originalUrl, apiKeyId: req.apiKeyId ?? null, traceId },
      'maintenance backup/export rejected: verified API key identity required'
    );
    res.status(403).json({
      error: {
        code: 'FORBIDDEN',
        message:
          'Backup and export endpoints require a verified API key or authenticated dashboard session',
        trace_id: traceId,
      },
    });
    return;
  }
  next();
}

/**
 * Explicit CSRF guard for `POST /maintenance/backup` (`checkDashboardCsrf`
 * only runs on `/dashboard/*`). Requiring `X-Requested-With` forces a CORS
 * preflight on cross-origin browser requests even when authenticated via
 * `brain_session` cookie.
 */
function requireXRequestedWith(req: Request, res: Response, next: NextFunction): void {
  const xRequestedWith = req.headers['x-requested-with'];
  if (typeof xRequestedWith !== 'string' || xRequestedWith.trim() === '') {
    const traceId = getCorrelationId(req);
    logger.warn(
      { path: req.originalUrl, traceId },
      'maintenance backup creation rejected: missing X-Requested-With header'
    );
    res.status(403).json({
      error: {
        code: 'CSRF_REJECTED',
        message: 'POST /maintenance/backup requires the X-Requested-With header',
        trace_id: traceId,
      },
    });
    return;
  }
  next();
}

function handleBackupError(err: unknown, req: Request, res: Response, next: NextFunction): void {
  if (isBackupError(err)) {
    res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        trace_id: getCorrelationId(req),
      },
    });
    return;
  }
  next(err);
}

function sanitizeFilenameSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\//g, '_')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'export';
}

// POST /maintenance/backup — atomic online SQLite snapshot via VACUUM INTO
maintenanceRouter.post(
  '/backup',
  requireVerifiedApiKey,
  requireXRequestedWith,
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    const traceId = getCorrelationId(req);
    try {
      const result = await createOnlineBackup();
      logger.info(
        {
          apiKeyId: req.apiKeyId,
          apiKeyName: req.apiKeyName ?? null,
          file: result.name,
          sizeBytes: result.size_bytes,
          prunedCount: result.pruned.length,
          traceId,
        },
        'backup_created'
      );
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(result);
    } catch (err) {
      handleBackupError(err, req, res, next);
    }
  }
);

// GET /maintenance/backups — list available backup snapshots
maintenanceRouter.get(
  '/backups',
  requireVerifiedApiKey,
  (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const backups = listBackups();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ backups });
    } catch (err) {
      handleBackupError(err, req, res, next);
    }
  }
);

// GET /maintenance/backups/:name — stream a verified backup snapshot by strict filename
maintenanceRouter.get(
  '/backups/:name',
  requireVerifiedApiKey,
  (req: AuthRequest, res: Response, next: NextFunction) => {
    const traceId = getCorrelationId(req);
    const rawName = Array.isArray(req.params.name) ? req.params.name[0] : req.params.name;
    try {
      const { name, fullPath, stat } = resolveBackupFilePath(rawName);
      const readStream = fs.createReadStream(fullPath);

      let opened = false;
      const onResponseClose = () => {
        if (!res.writableEnded && !readStream.destroyed) {
          readStream.destroy();
        }
      };
      res.once('close', onResponseClose);

      const handlePreOpenError = (streamErr: NodeJS.ErrnoException) => {
        res.off('close', onResponseClose);
        if (!readStream.destroyed) {
          readStream.destroy();
        }
        if (res.headersSent) {
          if (!res.destroyed) res.destroy(streamErr);
          return;
        }
        res.removeHeader('Content-Disposition');
        res.removeHeader('Content-Length');
        res.removeHeader('Content-Type');
        res.setHeader('Cache-Control', 'no-store');

        if (streamErr.code === 'ENOENT') {
          res.status(404).json({
            error: {
              code: 'NOT_FOUND',
              message: `Backup '${name}' not found`,
              trace_id: traceId,
            },
          });
          return;
        }

        logger.error(
          { file: name, error: streamErr.message, traceId },
          'failed opening backup file for download'
        );
        res.status(500).json({
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to stream backup file',
            trace_id: traceId,
          },
        });
      };

      readStream.once('error', handlePreOpenError);

      readStream.once('open', () => {
        opened = true;
        readStream.off('error', handlePreOpenError);

        if (res.destroyed || res.writableEnded) {
          readStream.destroy();
          return;
        }

        logger.info(
          {
            apiKeyId: req.apiKeyId,
            apiKeyName: req.apiKeyName ?? null,
            file: name,
            sizeBytes: stat.size,
            traceId,
          },
          'backup_downloaded'
        );

        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');

        pipeline(readStream, res, (pipeErr) => {
          res.off('close', onResponseClose);
          if (!pipeErr) return;
          const errCode = (pipeErr as NodeJS.ErrnoException).code;
          if (errCode === 'ERR_STREAM_PREMATURE_CLOSE') {
            return;
          }
          logger.error(
            { file: name, error: pipeErr.message, traceId },
            'failed streaming backup download'
          );
        });
      });

      // Defensive guard: if 'close' fires after 'open' already attached pipeline
      if (opened && res.destroyed && !readStream.destroyed) {
        readStream.destroy();
      }
    } catch (err) {
      handleBackupError(err, req, res, next);
    }
  }
);

// GET /maintenance/export?format=json|markdown[&project=<id>][&include_ancestors=bool][&include_superseded=bool]
maintenanceRouter.get(
  '/export',
  requireVerifiedApiKey,
  (req: AuthRequest, res: Response, next: NextFunction) => {
    const traceId = getCorrelationId(req);
    try {
      const rawFormat = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'json';
      if (rawFormat !== 'json' && rawFormat !== 'markdown') {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message: `Invalid export format '${String(req.query.format)}'. Expected 'json' or 'markdown'`,
            trace_id: traceId,
          },
        });
        return;
      }

      const rawUserId = req.query.user_id ?? req.query.userId;
      if (typeof rawUserId === 'string' && rawUserId.trim() !== '') {
        res.status(400).json({
          error: {
            code: 'SCHEMA_INVALID',
            message:
              'Per-user filtering (user_id) is not supported on GET /maintenance/export; export is an admin-only full-store endpoint.',
            trace_id: traceId,
          },
        });
        return;
      }

      const rawProject = req.query.project ?? req.query.project_id ?? req.query.projectId;
      const project =
        typeof rawProject === 'string' && rawProject.trim() !== '' ? rawProject.trim() : undefined;

      const includeAncestors =
        parseOptionalBoolQuery(req.query.include_ancestors ?? req.query.includeAncestors) ?? false;
      const includeSuperseded =
        parseOptionalBoolQuery(req.query.include_superseded ?? req.query.includeSuperseded) ?? false;

      const payload = buildReadOnlyExport({
        project,
        includeAncestors,
        includeSuperseded,
      });

      const scopeSlug = payload.filters.project ? sanitizeFilenameSlug(payload.filters.project) : 'all';
      const stamp = formatCompactUtcStamp(new Date());

      logger.info(
        {
          apiKeyId: req.apiKeyId,
          apiKeyName: req.apiKeyName ?? null,
          format: rawFormat,
          project: payload.filters.project,
          includeAncestors,
          includeSuperseded,
          counts: payload.counts,
          traceId,
        },
        'export_downloaded'
      );

      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      if (rawFormat === 'markdown') {
        const markdown = formatExportMarkdown(payload);
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="neuralbrain-export-${scopeSlug}-${stamp}.md"`
        );
        res.send(markdown);
        return;
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="neuralbrain-export-${scopeSlug}-${stamp}.json"`
      );
      res.json(payload);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Shared request handler for both `POST /maintenance/import` and `POST /dashboard/api/migrate`.
 * Defaults to `dry_run: true` (preview mode). All writes flow through `runImport` -> `createNote`.
 */
export async function handleImportRequest(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const traceId = getCorrelationId(req);
  try {
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};

    const rawSource =
      typeof body.source === 'string' && body.source.trim()
        ? body.source.trim().toLowerCase()
        : 'agentmemory';

    // Validate source and default scope BEFORE any outbound source_url fetch
    if (!(IMPORT_SOURCES as readonly string[]).includes(rawSource)) {
      res.status(400).json({
        error: {
          code: 'SCHEMA_INVALID',
          message: `Invalid import source '${String(body.source)}'. Expected one of: ${IMPORT_SOURCES.join(', ')}`,
          trace_id: traceId,
        },
      });
      return;
    }
    const source = rawSource as ImportSourceType;

    const rawDefaultProject =
      typeof body.default_project === 'string'
        ? body.default_project
        : body.default_project === null
          ? null
          : undefined;
    try {
      resolveDefaultScope(body.default_scope, rawDefaultProject);
    } catch (err) {
      res.status(400).json({
        error: {
          code: 'SCHEMA_INVALID',
          message: err instanceof Error ? err.message : String(err),
          trace_id: traceId,
        },
      });
      return;
    }

    let rawPayload: unknown = body.raw;
    const hasRecords = Array.isArray(body.records);
    const sourceUrl =
      typeof body.source_url === 'string' && body.source_url.trim()
        ? body.source_url.trim()
        : undefined;

    if (rawPayload === undefined && !hasRecords) {
      if (sourceUrl) {
        try {
          rawPayload = await fetchJsonOrText(sourceUrl, 5000);
        } catch (err) {
          res.status(400).json({
            error: {
              code: 'SOURCE_FETCH_FAILED',
              message: err instanceof Error ? err.message : String(err),
              trace_id: traceId,
            },
          });
          return;
        }
      } else if (source === 'agentmemory') {
        try {
          const loaded = await loadAgentMemorySource();
          rawPayload = loaded.raw;
        } catch (err) {
          res.status(400).json({
            error: {
              code: 'SOURCE_NOT_FOUND',
              message: err instanceof Error ? err.message : String(err),
              trace_id: traceId,
            },
          });
          return;
        }
      }
    }

    const importReq: ImportRequest = {
      source,
      dry_run: body.dry_run === false ? false : true,
      default_scope: body.default_scope as ImportRequest['default_scope'],
      default_project: rawDefaultProject,
      records: hasRecords ? (body.records as ImportRequest['records']) : undefined,
      entities: Array.isArray(body.entities) ? (body.entities as ImportRequest['entities']) : undefined,
      edges: Array.isArray(body.edges) ? (body.edges as ImportRequest['edges']) : undefined,
      malformed: Array.isArray(body.malformed) ? (body.malformed as ImportRequest['malformed']) : undefined,
      raw: rawPayload,
      import_entities: body.import_entities === false ? false : true,
      map:
        body.map && typeof body.map === 'object' && !Array.isArray(body.map)
          ? (body.map as ImportRequest['map'])
          : undefined,
      preview_limit: typeof body.preview_limit === 'number' ? body.preview_limit : undefined,
    };

    const result = runImport(importReq);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...result,
      // Legacy camelCase alias retained for backwards compatibility with /dashboard/api/migrate callers
      totalRead: result.total_read,
    });
  } catch (err) {
    next(err);
  }
}

// POST /maintenance/import — unified single-writer import pipeline (default dry_run: true)
maintenanceRouter.post('/import', handleImportRequest);
