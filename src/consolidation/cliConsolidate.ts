/**
 * Host-side CLI consolidation runner (`neuralbrain consolidate`).
 *
 * Strictly HTTP-only (Rule 2): never opens SQLite directly. Talks to the
 * running Brain service (`BRAIN_API_URL`) over HTTP:
 *   - Without `--cli` (and no `BRAIN_AUTO_CONSOLIDATE_CLI`): triggers
 *     `POST /consolidate/run` on the server (`vendor` / `remote` tiers).
 *   - With `--cli claude|gemini|codex` (or `BRAIN_AUTO_CONSOLIDATE_CLI`):
 *     leases candidates via `GET /consolidate/candidates`, invokes the
 *     allowlisted local CLI on the host (via stdin, no shell), and posts
 *     the raw reply to `POST /consolidate/summaries` through the standard
 *     verification gate.
 */

import { spawnSync } from 'child_process';
import os from 'os';
import { normalizeProjectId } from '../lib/scope';
import { parseBoundedLimit } from '../lib/validation';
import { CONSOLIDATION_SYSTEM_PROMPT } from './gate';
import { buildUserPrompt, CONSOLIDATION_PROMPT_VERSION } from './runner';
import {
  AUTO_CONSOLIDATE_PROVIDERS,
  parseEnvBoolean,
  type AutoConsolidateProvider,
} from './autoConsolidator';
import type { ConsolidationCandidate } from './candidates';

export const SUPPORTED_CONSOLIDATION_CLIS = ['claude', 'gemini', 'codex'] as const;
export type ConsolidationCliName = (typeof SUPPORTED_CONSOLIDATION_CLIS)[number];
export const SUPPORTED_CONSOLIDATION_PROVIDERS = AUTO_CONSOLIDATE_PROVIDERS;
export type ConsolidationProviderName = AutoConsolidateProvider;

export const DEFAULT_CLI_CONSOLIDATE_TIMEOUT_MS = 300_000;
export const DEFAULT_CLI_CONSOLIDATE_FIELD_CHARS = 4_000;
export const DEFAULT_CLI_CONSOLIDATE_LIMIT = 5;
export const MAX_CLI_CONSOLIDATE_LIMIT = 50;
export const DEFAULT_CLAUDE_CONSOLIDATE_MODEL = 'haiku';
export const DEFAULT_CLAUDE_CONSOLIDATE_EFFORT = 'low';
export const SUPPORTED_CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface CliConsolidateArgs {
  provider?: ConsolidationProviderName;
  cli?: ConsolidationCliName;
  model?: string;
  effort?: string;
  project?: string;
  limit?: number;
  json?: boolean;
  ifEnabled?: boolean;
  timeoutMs?: number;
}

export interface CliUsageStats {
  model?: string;
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cost_usd?: number;
}

export interface CliInvokeResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
  usage?: CliUsageStats;
}

export type CliInvoker = (
  cli: ConsolidationCliName,
  prompt: string,
  timeoutMs: number,
  model?: string,
  effort?: string
) => CliInvokeResult;

export interface CliConsolidateOptions extends CliConsolidateArgs {
  apiUrl: string;
  apiKey?: string | null;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  invokeCli?: CliInvoker;
  onProgress?: (line: string) => void;
}

export interface CliConsolidateReport {
  status: 'ok' | 'skipped' | 'server' | 'unavailable';
  mode: 'cli' | 'server' | 'skipped';
  provider?: ConsolidationProviderName;
  cli?: ConsolidationCliName;
  message?: string;
  considered: number;
  stored: Array<{ lease_id: string; summary_id: string; outcome: string; claims_count: number }>;
  rejected: Array<{ lease_id: string; reason: string; message: string }>;
  failed: Array<{ lease_id: string; error: string }>;
  server_report?: unknown;
}

export function isSupportedConsolidationCli(value: string): value is ConsolidationCliName {
  return (SUPPORTED_CONSOLIDATION_CLIS as readonly string[]).includes(value);
}

export function isSupportedConsolidationProvider(value: string): value is ConsolidationProviderName {
  return (SUPPORTED_CONSOLIDATION_PROVIDERS as readonly string[]).includes(value);
}

export function parseConsolidateArgs(argv: string[]): CliConsolidateArgs {
  const opts: CliConsolidateArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eqIdx = arg.indexOf('=');
    const flag = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx > 0 ? arg.slice(eqIdx + 1) : undefined;

    const takeValue = (name: string): string => {
      if (inlineVal !== undefined) return inlineVal;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`Missing value for ${name}`);
      }
      i++;
      return next;
    };

    if (flag === '--provider' || flag === '--cli') {
      const val = takeValue(flag).trim().toLowerCase();
      if (!isSupportedConsolidationProvider(val)) {
        throw new Error(
          `Unsupported ${flag} '${val}'. Expected one of: ${SUPPORTED_CONSOLIDATION_PROVIDERS.join(', ')}`
        );
      }
      opts.provider = val;
      if (isSupportedConsolidationCli(val)) {
        opts.cli = val;
      }
    } else if (flag === '--model') {
      const val = takeValue('--model').trim();
      if (!val) {
        throw new Error('Invalid --model: must be a non-empty string');
      }
      opts.model = val;
    } else if (flag === '--effort') {
      const val = takeValue('--effort').trim().toLowerCase();
      if (!(SUPPORTED_CLAUDE_EFFORTS as readonly string[]).includes(val)) {
        throw new Error(
          `Invalid --effort '${val}'. Expected one of: ${SUPPORTED_CLAUDE_EFFORTS.join(', ')}`
        );
      }
      opts.effort = val;
    } else if (flag === '--project') {
      opts.project = takeValue('--project').trim();
    } else if (flag === '--limit') {
      const val = takeValue('--limit').trim();
      const parsed = Number(val);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --limit '${val}': must be a positive integer`);
      }
      opts.limit = Math.min(parsed, MAX_CLI_CONSOLIDATE_LIMIT);
    } else if (flag === '--timeout-ms') {
      const val = takeValue('--timeout-ms').trim();
      const parsed = Number(val);
      if (!Number.isInteger(parsed) || parsed < 5_000) {
        throw new Error(`Invalid --timeout-ms '${val}': must be an integer >= 5000`);
      }
      opts.timeoutMs = parsed;
    } else if (flag === '--json') {
      opts.json = true;
    } else if (flag === '--if-enabled') {
      opts.ifEnabled = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

export function buildCliConsolidationPrompt(
  cli: ConsolidationCliName,
  candidate: ConsolidationCandidate,
  fieldChars = DEFAULT_CLI_CONSOLIDATE_FIELD_CHARS
): string {
  const user = buildUserPrompt(candidate, fieldChars);
  // claude gets the instructions through --system-prompt; the other CLIs have no such flag
  return cli === 'claude' ? user : [CONSOLIDATION_SYSTEM_PROMPT, '', '---', '', user].join('\n');
}

/**
 * Builds the allowlisted host CLI command and argument list for consolidation.
 */
export function buildLocalConsolidationCliCommand(
  cli: ConsolidationCliName,
  model?: string,
  effort?: string
): { command: string; args: string[]; resolvedModel?: string } {
  const trimmedModel = model?.trim() || undefined;
  const trimmedEffort = effort?.trim().toLowerCase() || undefined;
  if (cli === 'claude') {
    const resolvedModel = trimmedModel || DEFAULT_CLAUDE_CONSOLIDATE_MODEL;
    const resolvedEffort = trimmedEffort || DEFAULT_CLAUDE_CONSOLIDATE_EFFORT;
    return {
      command: 'claude',
      resolvedModel,
      args: [
        '-p',
        '--output-format',
        'json',
        '--tools',
        '',
        '--model',
        resolvedModel,
        '--effort',
        resolvedEffort,
        '--safe-mode',
        '--no-session-persistence',
        // Pasted into the user message instead, haiku answers like a chat and declines
        '--system-prompt',
        CONSOLIDATION_SYSTEM_PROMPT,
      ],
    };
  }
  if (cli === 'gemini') {
    return {
      command: 'gemini',
      resolvedModel: trimmedModel,
      args: trimmedModel ? ['-e', 'none', '-p', '', '-m', trimmedModel] : ['-e', 'none', '-p', ''],
    };
  }
  return {
    command: 'codex',
    resolvedModel: trimmedModel,
    args: trimmedModel
      ? ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-m', trimmedModel, '-']
      : ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'],
  };
}

export function parseClaudeJsonOutput(rawStdout: string): {
  ok: boolean;
  text: string;
  error?: string;
  usage?: CliUsageStats;
} {
  try {
    const parsed = JSON.parse(rawStdout) as Record<string, any>;
    if (!parsed || typeof parsed !== 'object') {
      return { ok: true, text: rawStdout };
    }
    const usageObj = parsed.usage && typeof parsed.usage === 'object' ? parsed.usage : undefined;
    const modelUsage =
      parsed.modelUsage && typeof parsed.modelUsage === 'object' ? parsed.modelUsage : undefined;
    const modelKeys = modelUsage ? Object.keys(modelUsage) : [];
    const firstModelKey = modelKeys[0];
    const canonicalModel =
      firstModelKey && typeof modelUsage?.[firstModelKey]?.canonicalModel === 'string'
        ? (modelUsage[firstModelKey].canonicalModel as string)
        : firstModelKey;

    const usage: CliUsageStats | undefined =
      usageObj || typeof parsed.total_cost_usd === 'number' || canonicalModel
        ? {
            model: canonicalModel,
            input_tokens: typeof usageObj?.input_tokens === 'number' ? usageObj.input_tokens : undefined,
            cache_creation_input_tokens:
              typeof usageObj?.cache_creation_input_tokens === 'number'
                ? usageObj.cache_creation_input_tokens
                : undefined,
            cache_read_input_tokens:
              typeof usageObj?.cache_read_input_tokens === 'number'
                ? usageObj.cache_read_input_tokens
                : undefined,
            output_tokens: typeof usageObj?.output_tokens === 'number' ? usageObj.output_tokens : undefined,
            thinking_tokens:
              typeof usageObj?.output_tokens_details?.thinking_tokens === 'number'
                ? usageObj.output_tokens_details.thinking_tokens
                : undefined,
            cost_usd: typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : undefined,
          }
        : undefined;

    const text = typeof parsed.result === 'string' ? parsed.result : rawStdout;
    if (parsed.is_error === true) {
      return {
        ok: false,
        text,
        error: `CLI 'claude' reported an error: ${text.slice(0, 300)}`,
        usage,
      };
    }
    return { ok: true, text, usage };
  } catch {
    return { ok: true, text: rawStdout };
  }
}

export function formatCliUsageStats(usage: CliUsageStats): string {
  const parts: string[] = [];
  if (usage.model) parts.push(`model=${usage.model}`);
  if (usage.input_tokens !== undefined) parts.push(`in=${usage.input_tokens}`);
  if (
    usage.cache_creation_input_tokens !== undefined ||
    usage.cache_read_input_tokens !== undefined
  ) {
    parts.push(
      `cache=${usage.cache_creation_input_tokens ?? 0}+${usage.cache_read_input_tokens ?? 0}`
    );
  }
  if (usage.output_tokens !== undefined) parts.push(`out=${usage.output_tokens}`);
  if (usage.thinking_tokens !== undefined) parts.push(`thinking=${usage.thinking_tokens}`);
  if (usage.cost_usd !== undefined) parts.push(`cost=$${usage.cost_usd.toFixed(4)}`);
  return parts.join(' ');
}

/**
 * Invokes an allowlisted host CLI (`claude`, `gemini`, or `codex`) with no shell
 * interpolation, passing the consolidation prompt over stdin.
 */
export function invokeLocalConsolidationCli(
  cli: ConsolidationCliName,
  prompt: string,
  timeoutMs = DEFAULT_CLI_CONSOLIDATE_TIMEOUT_MS,
  model?: string,
  effort?: string
): CliInvokeResult {
  const { command, args } = buildLocalConsolidationCliCommand(cli, model, effort);

  const res = spawnSync(command, args, {
    cwd: os.tmpdir(),
    env: { ...process.env, BRAIN_CAPTURE: '0' },
    input: prompt,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    shell: false,
  });

  if (res.error) {
    return {
      ok: false,
      stdout: res.stdout || '',
      stderr: res.stderr || '',
      error: res.error.message,
    };
  }
  if (res.status !== 0) {
    const stderrTrim = (res.stderr || '').trim();
    const stdoutTrim = (res.stdout || '').trim();
    const detail = (stderrTrim || stdoutTrim).slice(0, 300);
    const exitDesc =
      res.status !== null ? `code ${res.status}` : `signal ${res.signal ?? 'unknown'}`;
    return {
      ok: false,
      stdout: res.stdout || '',
      stderr: res.stderr || '',
      error: `CLI '${cli}' exited with ${exitDesc}${detail ? `: ${detail}` : ''}`,
    };
  }
  const rawStdout = res.stdout || '';
  if (cli === 'claude') {
    const parsed = parseClaudeJsonOutput(rawStdout);
    return {
      ok: parsed.ok,
      stdout: parsed.text,
      stderr: res.stderr || '',
      error: parsed.error,
      usage: parsed.usage,
    };
  }
  return {
    ok: true,
    stdout: rawStdout,
    stderr: res.stderr || '',
  };
}

export async function runCliConsolidate(
  options: CliConsolidateOptions
): Promise<CliConsolidateReport> {
  const env = options.env ?? process.env;
  if (options.ifEnabled && !parseEnvBoolean(env.BRAIN_AUTO_CONSOLIDATE, false)) {
    return {
      status: 'skipped',
      mode: 'skipped',
      message: 'BRAIN_AUTO_CONSOLIDATE is disabled; skipping consolidation.',
      considered: 0,
      stored: [],
      rejected: [],
      failed: [],
    };
  }

  let projectId: string | undefined;
  if (options.project && options.project.trim() !== '') {
    const norm = normalizeProjectId(options.project.trim());
    if (!norm.ok) {
      throw new Error(`Invalid project_id '${options.project}': ${norm.error}`);
    }
    projectId = norm.projectId;
  }

  const limit = parseBoundedLimit(
    options.limit ?? env.BRAIN_AUTO_CONSOLIDATE_BATCH,
    DEFAULT_CLI_CONSOLIDATE_LIMIT,
    MAX_CLI_CONSOLIDATE_LIMIT
  );

  // Resolve provider: explicit `--provider`/`--cli` wins over env vars
  let provider: ConsolidationProviderName | undefined = options.provider ?? options.cli;
  const rawEnvProvider = (
    env.BRAIN_AUTO_CONSOLIDATE_PROVIDER ||
    env.BRAIN_AUTO_CONSOLIDATE_CLI ||
    ''
  )
    .trim()
    .toLowerCase();
  if (!provider && rawEnvProvider) {
    if (!isSupportedConsolidationProvider(rawEnvProvider)) {
      throw new Error(
        `Invalid BRAIN_AUTO_CONSOLIDATE_PROVIDER '${rawEnvProvider}'. Expected one of: ${SUPPORTED_CONSOLIDATION_PROVIDERS.join(', ')}`
      );
    }
    provider = rawEnvProvider;
  }

  const cli: ConsolidationCliName | undefined =
    provider && isSupportedConsolidationCli(provider) ? provider : undefined;
  const serverTier: 'vendor' | 'remote' | undefined =
    provider === 'vendor' || provider === 'remote' ? provider : undefined;

  const apiUrl = options.apiUrl.replace(/\/+$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  // Disable HTTP keep-alive reuse: `spawnSync` blocks the event loop for 20-120s
  // per session, outliving Express's 5s keepAliveTimeout and leaving pooled
  // sockets closed (`TypeError: fetch failed` / ECONNRESET) on the next POST.
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Connection: 'close',
  };
  if (options.apiKey) {
    headers.Authorization = `Bearer ${options.apiKey}`;
  }

  const fetchWithRetry = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await fetchFn(url, init);
    } catch (firstErr) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        return await fetchFn(url, init);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const cause = (err as { cause?: { message?: string; code?: string } } | null)?.cause;
        const causeDetail = cause?.message || cause?.code;
        throw new Error(causeDetail ? `${msg} (${causeDetail})` : msg);
      }
    }
  };

  // Server-side producer (`vendor`, `remote`, or server default): POST /consolidate/run
  if (!cli) {
    options.onProgress?.(
      `Triggering server-side consolidation${serverTier ? ` (${serverTier})` : ''}...`
    );
    const body: Record<string, unknown> = { limit };
    if (projectId) body.project_id = projectId;
    if (serverTier) body.tier = serverTier;
    const res = await fetchFn(`${apiUrl}/consolidate/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const errMsg =
        (json.error as { message?: string } | undefined)?.message ||
        (json.message as string | undefined) ||
        `HTTP ${res.status}`;
      throw new Error(`Server consolidation failed: ${errMsg}`);
    }
    return {
      status: 'server',
      mode: 'server',
      provider: serverTier,
      message: typeof json.message === 'string' ? json.message : undefined,
      considered: typeof json.considered === 'number' ? json.considered : 0,
      stored: Array.isArray(json.stored) ? (json.stored as CliConsolidateReport['stored']) : [],
      rejected: Array.isArray(json.rejected)
        ? (json.rejected as CliConsolidateReport['rejected'])
        : [],
      failed: [],
      server_report: json,
    };
  }

  // Host CLI mode: lease one candidate at a time over HTTP, run CLI, submit to
  // verification gate. One-by-one leasing prevents mid-batch lease expiry on
  // large runs and avoids leaving unstarted sessions locked if the CLI aborts.
  options.onProgress?.(`Checking ${apiUrl} for sessions due for consolidation (provider: ${cli})...`);

  const report: CliConsolidateReport = {
    status: 'ok',
    mode: 'cli',
    cli,
    considered: 0,
    stored: [],
    rejected: [],
    failed: [],
  };

  const invoke = options.invokeCli ?? invokeLocalConsolidationCli;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_CONSOLIDATE_TIMEOUT_MS;
  const model = options.model?.trim() || env.BRAIN_AUTO_CONSOLIDATE_MODEL?.trim() || undefined;
  const effort = options.effort?.trim() || env.BRAIN_AUTO_CONSOLIDATE_EFFORT?.trim() || undefined;
  const effectiveModel = cli === 'claude' ? model || DEFAULT_CLAUDE_CONSOLIDATE_MODEL : model;
  const leaseDurationSec = Math.max(300, Math.ceil(timeoutMs / 1000) + 60);
  const fieldChars = parseBoundedLimit(
    env.BRAIN_CHAT_FIELD_CHARS,
    DEFAULT_CLI_CONSOLIDATE_FIELD_CHARS,
    32_000
  );

  const releaseLeaseBestEffort = async (leaseId: string): Promise<void> => {
    try {
      await fetchFn(`${apiUrl}/consolidate/leases/${encodeURIComponent(leaseId)}/release`, {
        method: 'POST',
        headers,
      });
    } catch {
      // Best-effort: older servers or transient network errors fall back to TTL expiry
    }
  };

  const seenSessions = new Set<string>();
  const seenBatchKeys = new Set<string>();

  for (let idx = 0; idx < limit; idx++) {
    const qs = new URLSearchParams({
      limit: '1',
      lease_duration_sec: String(leaseDurationSec),
    });
    if (projectId) qs.set('project_id', projectId);
    if (seenSessions.size > 0) {
      qs.set('exclude_sessions', Array.from(seenSessions).join(','));
    }

    const candRes = await fetchWithRetry(`${apiUrl}/consolidate/candidates?${qs.toString()}`, {
      method: 'GET',
      headers,
    });
    if (!candRes.ok) {
      const errText = await candRes.text().catch(() => '');
      throw new Error(
        `Failed to fetch consolidation candidates (HTTP ${candRes.status}): ${errText.slice(0, 200)}`
      );
    }
    const candJson = (await candRes.json()) as { candidates?: ConsolidationCandidate[] };
    const candidates = Array.isArray(candJson.candidates) ? candJson.candidates : [];
    if (candidates.length === 0) {
      break;
    }

    const candidate = candidates[0];
    const obsIds = Array.isArray(candidate.observation_ids) ? candidate.observation_ids : [];
    const batchKey = `${candidate.session_id}:${obsIds.join(',')}`;
    if (seenSessions.has(candidate.session_id) || seenBatchKeys.has(batchKey)) {
      await releaseLeaseBestEffort(candidate.lease_id);
      break;
    }
    seenBatchKeys.add(batchKey);
    if (obsIds.length < 200) {
      seenSessions.add(candidate.session_id);
    }
    report.considered++;

    const obsCount = Array.isArray(candidate.observations) ? candidate.observations.length : 0;
    const t0 = Date.now();
    options.onProgress?.(
      `[${idx + 1}] Consolidating session ${candidate.session_id} (${obsCount} obs) via ${cli}...`
    );
    const prompt = buildCliConsolidationPrompt(cli, candidate, fieldChars);
    const cliResult = invoke(cli, prompt, timeoutMs, model, effort);
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
    if (!cliResult.ok) {
      await releaseLeaseBestEffort(candidate.lease_id);
      report.failed.push({
        lease_id: candidate.lease_id,
        error: cliResult.error || `CLI '${cli}' failed`,
      });
      report.status = 'unavailable';
      report.message = cliResult.error;
      options.onProgress?.(`  x failed (${elapsedSec}s): ${cliResult.error || `CLI '${cli}' failed`}`);
      // Stop on CLI failure/timeout rather than burning through remaining sessions
      break;
    }
    if (cliResult.usage) {
      options.onProgress?.(`  ~ usage: ${formatCliUsageStats(cliResult.usage)}`);
    }

    const reportedModel = cliResult.usage?.model || effectiveModel;
    const submitRes = await fetchWithRetry(`${apiUrl}/consolidate/summaries`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        lease_id: candidate.lease_id,
        claims: [],
        producer_tier: 'agent',
        producer_model: reportedModel ? `cli:${cli}:${reportedModel}` : `cli:${cli}`,
        prompt_version: CONSOLIDATION_PROMPT_VERSION,
        raw_response: cliResult.stdout,
      }),
    });
    const submitJson = (await submitRes.json().catch(() => ({}))) as Record<string, any>;
    if (submitRes.ok && submitJson.ok) {
      report.stored.push({
        lease_id: candidate.lease_id,
        summary_id: String(submitJson.summary_id || ''),
        outcome: String(submitJson.outcome || 'unknown'),
        claims_count: Number(submitJson.claims_count || 0),
      });
      options.onProgress?.(
        `  + stored ${submitJson.summary_id} (outcome=${submitJson.outcome}, claims=${submitJson.claims_count}, ${elapsedSec}s)`
      );
    } else {
      const errObj = submitJson.error || submitJson;
      const reason = String(errObj.code || errObj.reason || `http_${submitRes.status}`);
      const msg = String(errObj.message || `HTTP ${submitRes.status}`);
      report.rejected.push({
        lease_id: candidate.lease_id,
        reason,
        message: msg,
      });
      options.onProgress?.(`  ! rejected (${elapsedSec}s): ${reason} — ${msg}`);
    }
  }

  return report;
}

export function formatCliConsolidateReport(report: CliConsolidateReport): string {
  if (report.status === 'skipped') {
    return report.message || 'Consolidation skipped (disabled).';
  }
  if (report.considered === 0) {
    const note = report.message ? ` (${report.message})` : '';
    return `No sessions due for consolidation${note}.`;
  }
  const lines = [
    `Consolidation (${report.mode}${report.cli ? `:${report.cli}` : ''}): considered=${report.considered}, stored=${report.stored.length}, rejected=${report.rejected.length}, failed=${report.failed.length}`,
  ];
  for (const s of report.stored) {
    lines.push(`  + stored ${s.summary_id} (outcome=${s.outcome}, claims=${s.claims_count})`);
  }
  for (const r of report.rejected) {
    lines.push(`  ! rejected ${r.lease_id}: ${r.reason} — ${r.message}`);
  }
  for (const f of report.failed) {
    lines.push(`  x failed ${f.lease_id}: ${f.error}`);
  }
  return lines.join('\n');
}
