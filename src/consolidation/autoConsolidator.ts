/**
 * Opt-in background auto-consolidation loop controlled by `.env` flags:
 *   - BRAIN_AUTO_CONSOLIDATE=0|1|true|false (default: disabled)
 *   - BRAIN_AUTO_CONSOLIDATE_INTERVAL_MS=1800000 (default: 30m, floor: 60s, cap: 24h)
 *   - BRAIN_AUTO_CONSOLIDATE_BATCH=5 (default: 5 sessions/tick, clamped 1..50)
 *
 * Read-side derived work only (Rule 1 & Rule 6): calls `runConsolidation()`,
 * which leases finished sessions and sends model outputs through the strict
 * verification gate. Uses chained setTimeout + single-flight guard so slow
 * LLM calls can never overlap.
 */

import { logger } from '../lib/logger';
import { parseBoundedLimit } from '../lib/validation';
import { runConsolidation, type ConsolidationRunReport } from './runner';

export const DEFAULT_AUTO_CONSOLIDATE_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
export const MIN_AUTO_CONSOLIDATE_INTERVAL_MS = 60 * 1000; // 1 minute floor
export const MAX_AUTO_CONSOLIDATE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hour cap
export const DEFAULT_AUTO_CONSOLIDATE_BATCH = 5;
export const MAX_AUTO_CONSOLIDATE_BATCH = 50;

export const AUTO_CONSOLIDATE_PROVIDERS = ['vendor', 'remote', 'claude', 'gemini', 'codex'] as const;
export type AutoConsolidateProvider = (typeof AUTO_CONSOLIDATE_PROVIDERS)[number];

export interface AutoConsolidateConfig {
  enabled: boolean;
  provider: AutoConsolidateProvider | null;
  intervalMs: number;
  batchSize: number;
}

export interface AutoConsolidatorHandle {
  config: AutoConsolidateConfig;
  stop: () => void;
}

export function parseEnvBoolean(raw: string | undefined, defaultValue = false): boolean {
  if (raw === undefined) return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '') return defaultValue;
  if (normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  return defaultValue;
}

export function parseAutoConsolidateConfig(
  env: NodeJS.ProcessEnv = process.env
): AutoConsolidateConfig {
  const enabled = parseEnvBoolean(env.BRAIN_AUTO_CONSOLIDATE, false);

  let intervalMs = DEFAULT_AUTO_CONSOLIDATE_INTERVAL_MS;
  if (env.BRAIN_AUTO_CONSOLIDATE_INTERVAL_MS !== undefined && env.BRAIN_AUTO_CONSOLIDATE_INTERVAL_MS.trim() !== '') {
    const parsed = parseInt(env.BRAIN_AUTO_CONSOLIDATE_INTERVAL_MS, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      intervalMs = Math.max(
        MIN_AUTO_CONSOLIDATE_INTERVAL_MS,
        Math.min(parsed, MAX_AUTO_CONSOLIDATE_INTERVAL_MS)
      );
    }
  }

  const batchSize = parseBoundedLimit(
    env.BRAIN_AUTO_CONSOLIDATE_BATCH,
    DEFAULT_AUTO_CONSOLIDATE_BATCH,
    MAX_AUTO_CONSOLIDATE_BATCH
  );

  const rawProvider = (
    env.BRAIN_AUTO_CONSOLIDATE_PROVIDER ||
    env.BRAIN_AUTO_CONSOLIDATE_CLI ||
    ''
  )
    .trim()
    .toLowerCase();
  const provider: AutoConsolidateProvider | null = (
    AUTO_CONSOLIDATE_PROVIDERS as readonly string[]
  ).includes(rawProvider)
    ? (rawProvider as AutoConsolidateProvider)
    : null;

  return { enabled, provider, intervalMs, batchSize };
}

export function describeAutoConsolidateConfig(
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  const cfg = parseAutoConsolidateConfig(env);
  return {
    enabled: cfg.enabled,
    provider: cfg.provider,
    interval_ms: cfg.intervalMs,
    batch_size: cfg.batchSize,
  };
}

export interface AutoConsolidatorOptions {
  env?: NodeJS.ProcessEnv;
  runner?: typeof runConsolidation;
}

/**
 * Starts the opt-in background auto-consolidation loop when
 * `BRAIN_AUTO_CONSOLIDATE` is enabled. Returns a handle with `stop()`,
 * or `null` when disabled.
 */
export function startAutoConsolidator(
  options?: AutoConsolidatorOptions
): AutoConsolidatorHandle | null {
  const config = parseAutoConsolidateConfig(options?.env ?? process.env);
  if (!config.enabled) {
    return null;
  }

  // Host CLI providers run on the host via `neuralbrain consolidate --if-enabled`,
  // not inside the Brain server / Docker container.
  if (config.provider === 'claude' || config.provider === 'gemini' || config.provider === 'codex') {
    logger.info(
      { provider: config.provider },
      'auto-consolidation delegated to host CLI; run `neuralbrain consolidate --if-enabled` on host'
    );
    return null;
  }

  const tierOverride: 'vendor' | 'remote' | undefined =
    config.provider === 'vendor' || config.provider === 'remote' ? config.provider : undefined;

  const run = options?.runner ?? runConsolidation;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let inFlight = false;
  let warnedNonServerTier = false;

  const tick = async (): Promise<ConsolidationRunReport | null> => {
    if (stopped || inFlight) return null;
    inFlight = true;
    try {
      const report = await run({ limit: config.batchSize, tier: tierOverride });
      if (report.status === 'agent' || report.status === 'disabled') {
        if (!warnedNonServerTier) {
          warnedNonServerTier = true;
          logger.warn(
            { status: report.status, tier: report.tier },
            'BRAIN_AUTO_CONSOLIDATE is enabled, but no server producer is configured; ' +
              'set BRAIN_AUTO_CONSOLIDATE_PROVIDER=vendor|remote (or BRAIN_AI_CONSOLIDATE=vendor|remote), ' +
              'or set BRAIN_AUTO_CONSOLIDATE_PROVIDER=claude|gemini|codex and run `neuralbrain consolidate --if-enabled` on the host'
          );
        }
      } else if (report.status === 'misconfigured') {
        logger.warn({ message: report.message }, 'auto-consolidation skipped: AI config invalid');
      } else if (report.status === 'unavailable') {
        logger.warn(
          { message: report.message, released: report.released.length },
          'auto-consolidation producer unavailable; leases released'
        );
      } else if (report.considered > 0) {
        logger.info(
          {
            considered: report.considered,
            stored: report.stored.length,
            rejected: report.rejected.length,
            tier: report.tier,
            model: report.producer_model,
          },
          'auto-consolidation tick completed'
        );
      }
      return report;
    } catch (err) {
      logger.error(
        { error: err instanceof Error ? err.message : String(err) },
        'auto-consolidation tick error'
      );
      return null;
    } finally {
      inFlight = false;
    }
  };

  const scheduleNext = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      await tick();
      scheduleNext();
    }, config.intervalMs);
    timer.unref();
  };

  scheduleNext();
  logger.info(
    { intervalMs: config.intervalMs, batchSize: config.batchSize },
    'background auto-consolidator started'
  );

  return {
    config,
    stop: () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
