import fs from 'fs';
import { pipeline } from 'stream';
import { Router, Request, Response, NextFunction } from 'express';
import { logger } from '../lib/logger';
import { toIsoTimestamp } from '../lib/recurrence';
import { AuthRequest } from '../middleware/auth';
import { getCorrelationId } from '../middleware/tracing';
import { parseOptionalBoolQuery } from '../lib/validation';
import {
  buildReadOnlyExport,
  createOnlineBackup,
  formatExportMarkdown,
  isBackupError,
  listBackups,
  resolveBackupFilePath,
} from '../memory/backupStore';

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

function formatCompactUtcStamp(date: Date): string {
  const iso = toIsoTimestamp(date);
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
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
