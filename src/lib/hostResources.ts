import fs from 'fs';
import os from 'os';
import { spawnSync } from 'child_process';

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

/**
 * Measured host/container memory floors, budgets, and warning thresholds.
 *
 * RSS floors are empirical total-process steady-state RSS measurements
 * (including the ~700 MB Node.js + onnxruntime-node runtime baseline) from
 * `docs/EMBEDDER.md:91-103`.
 *
 * Tiers without measured in-process RSS overhead (`none`, `remote`, `vendor`,
 * and `local-gpu`, whose weights live in the GPU sidecar) deliberately return
 * `budget_bytes: null` instead of fabricating unmeasured constants.
 */
export const HOST_RESOURCE_THRESHOLDS = {
  /** Measured total steady-state RSS for `BRAIN_EMBED=local` with `nomic` (docs/EMBEDDER.md:93,103). */
  LOCAL_NOMIC_RSS_FLOOR_BYTES: 860 * MIB,
  /** Measured total steady-state RSS for `BRAIN_EMBED=local` with `minilm` (docs/EMBEDDER.md:95,103). */
  LOCAL_MINILM_RSS_FLOOR_BYTES: 700 * MIB,
  /** Default Brain container memory cap in `docker-compose.yml:71` (`1536M`). */
  BRAIN_COMPOSE_DEFAULT_LIMIT_BYTES: 1536 * MIB,
  /** Default Qdrant container memory cap in `docker-compose.yml:88` (`1G`). */
  QDRANT_DEFAULT_LIMIT_BYTES: 1 * GIB,
  /**
   * Measured warm GPU VRAM footprint for `local-gpu` (`Qwen3-Embedding-0.6B` ~610 MB +
   * `BAAI/bge-reranker-v2-m3` ~635 MB = ~1.25 GB weights VRAM; docs/EMBEDDER.md:79).
   * Strictly GPU VRAM — never folded into system RAM.
   */
  LOCAL_GPU_VRAM_FLOOR_BYTES: 1280 * MIB,
  /** Static steady-state floor warning threshold (`budget_bytes / limit_bytes > 0.80`). */
  STATIC_BUDGET_WARN_RATIO: 0.8,
  /** Live runtime RSS warning threshold (`rss_bytes / limit_bytes > 0.85`). */
  LIVE_RSS_WARN_RATIO: 0.85,
  /** Critical live runtime RSS threshold (`rss_bytes / limit_bytes > 0.95`). */
  LIVE_RSS_CRITICAL_RATIO: 0.95,
  /**
   * Ceiling above which OS/cgroup values (cgroup v1 PAGE_COUNTER_MAX ~2^63,
   * libuv UINT64_MAX ~2^64) are treated as unlimited. 4 PiB is safely below
   * `Number.MAX_SAFE_INTEGER` (2^53 - 1) and far above any real host/container cap.
   */
  UNLIMITED_MEMORY_BYTES: 2 ** 52,
  /** Subprocess timeout for `nvidia-smi` probing so hung drivers never block doctor/install. */
  NVIDIA_SMI_TIMEOUT_MS: 3000,
  /** Subprocess timeout for `docker` CLI probes (`docker compose version`, `docker inspect`). */
  DOCKER_CLI_TIMEOUT_MS: 3000,
} as const;

const UNLIMITED_MEMORY_BIGINT = BigInt(HOST_RESOURCE_THRESHOLDS.UNLIMITED_MEMORY_BYTES);

export const CGROUP_V2_MEMORY_MAX_PATH = '/sys/fs/cgroup/memory.max';
export const CGROUP_V1_MEMORY_LIMIT_PATH = '/sys/fs/cgroup/memory/memory.limit_in_bytes';
export const PROC_MEMINFO_PATH = '/proc/meminfo';

export type MemoryLimitSource =
  | 'process_constrained'
  | 'cgroup_v2'
  | 'cgroup_v1'
  | 'host_total'
  | 'docker_inspect'
  | 'unknown';

export interface MemoryLimitResult {
  /** Effective memory ceiling in bytes (container cgroup cap if constrained, else host RAM, or null). */
  limit_bytes: number | null;
  /** Source from which `limit_bytes` was resolved. */
  limit_source: MemoryLimitSource;
  /** True when `limit_bytes` reflects a container/OS cgroup constraint rather than full host RAM. */
  is_container_limit: boolean;
  /** Available memory in bytes (`process.availableMemory()` or `/proc/meminfo` `MemAvailable`; never `os.freemem()`). */
  mem_available_bytes: number | null;
  /** Total physical host RAM in bytes (`os.totalmem()` or `/proc/meminfo` `MemTotal`). */
  host_total_bytes: number | null;
}

export interface MemoryReaderDeps {
  constrainedMemory?: () => number | undefined;
  availableMemory?: () => number | undefined;
  totalmem?: () => number;
  readFile?: (filePath: string) => string | null;
}

export interface NvidiaGpuDevice {
  name: string;
  memory_total_bytes: number;
  memory_free_bytes: number;
  memory_used_bytes: number;
}

export interface NvidiaGpuInfo {
  available: boolean;
  gpus: NvidiaGpuDevice[];
  /** Largest single-GPU total VRAM in bytes, or null when unavailable. */
  max_vram_total_bytes: number | null;
  /** Largest single-GPU free VRAM in bytes, or null when unavailable. */
  max_vram_free_bytes: number | null;
  /** Non-null reason when `nvidia-smi` failed, timed out, or was absent. */
  error: string | null;
}

export interface DockerMemoryLimitResult {
  ok: boolean;
  /** Container memory limit in bytes when configured (`HostConfig.Memory > 0`), else null. */
  limit_bytes: number | null;
  /** True when the container exists and has no Docker memory limit (`HostConfig.Memory === 0`). */
  unlimited: boolean;
  error: string | null;
}

export type ResourceWarningSeverity = 'warning' | 'critical';

export interface ResourceWarning {
  code: string;
  severity: ResourceWarningSeverity;
  message: string;
  remediation: string;
}

export interface ResourceDiagnostics {
  limit_bytes: number | null;
  limit_source: MemoryLimitSource;
  mem_available_bytes: number | null;
  rss_bytes: number | null;
  embed_tier: string;
  embed_model: string;
  budget_bytes: number | null;
  warnings: ResourceWarning[];
}

export interface SubprocessDeps {
  spawnSyncFn?: typeof spawnSync;
  timeoutMs?: number;
}

/**
 * Pure parser for Linux cgroup v2 `memory.max`.
 * Treats `"max"` (case-insensitive), missing/non-positive values, and huge
 * sentinel integers as unlimited (`null`).
 */
export function parseCgroupV2MemoryMax(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'max') return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const val = BigInt(trimmed);
  if (val <= 0n || val >= UNLIMITED_MEMORY_BIGINT) return null;
  return Number(val);
}

/**
 * Pure parser for Linux cgroup v1 `memory.limit_in_bytes`.
 * Treats PAGE_COUNTER_MAX (~2^63 - 4096) and any value >= 4 PiB as unlimited (`null`).
 */
export function parseCgroupV1MemoryLimit(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const val = BigInt(trimmed);
  if (val <= 0n || val >= UNLIMITED_MEMORY_BIGINT) return null;
  return Number(val);
}

/**
 * Pure parser for Linux `/proc/meminfo`.
 * Extracts `MemTotal` and `MemAvailable` (never `MemFree` / `os.freemem()`).
 */
export function parseProcMeminfo(raw: string): {
  memTotalBytes: number | null;
  memAvailableBytes: number | null;
} {
  const parseField = (field: string): number | null => {
    const match = raw.match(new RegExp(`^${field}:\\s+(\\d+)(?:\\s+([A-Za-z]+))?\\s*$`, 'm'));
    if (!match) return null;
    const rawNum = Number(match[1]);
    if (!Number.isFinite(rawNum) || rawNum <= 0) return null;
    const unit = (match[2] || 'kB').toLowerCase();
    let multiplier = 1024;
    if (unit === 'b') multiplier = 1;
    else if (unit === 'kb' || unit === 'kib') multiplier = 1024;
    else if (unit === 'mb' || unit === 'mib') multiplier = MIB;
    else if (unit === 'gb' || unit === 'gib') multiplier = GIB;
    const bytes = rawNum * multiplier;
    return Number.isSafeInteger(bytes) ? bytes : null;
  };

  return {
    memTotalBytes: parseField('MemTotal'),
    memAvailableBytes: parseField('MemAvailable'),
  };
}

/**
 * Pure parser for `nvidia-smi --query-gpu=name,memory.total,memory.free,memory.used --format=csv,noheader,nounits`.
 */
export function parseNvidiaSmiOutput(stdout: string): NvidiaGpuDevice[] {
  const devices: NvidiaGpuDevice[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 4) continue;
    // Parse numeric columns from the right in case a GPU name contains a comma.
    const usedMiB = Number(parts[parts.length - 1]);
    const freeMiB = Number(parts[parts.length - 2]);
    const totalMiB = Number(parts[parts.length - 3]);
    const name = parts.slice(0, parts.length - 3).join(', ').trim();
    if (!name || !Number.isFinite(totalMiB) || totalMiB <= 0) continue;

    devices.push({
      name,
      memory_total_bytes: Math.round(totalMiB * MIB),
      memory_free_bytes: Number.isFinite(freeMiB) && freeMiB >= 0 ? Math.round(freeMiB * MIB) : 0,
      memory_used_bytes: Number.isFinite(usedMiB) && usedMiB >= 0 ? Math.round(usedMiB * MIB) : 0,
    });
  }
  return devices;
}

/**
 * Pure parser for `docker inspect --format '{{.HostConfig.Memory}}' <container>`.
 */
export function parseDockerMemoryLimit(
  raw: string
): { limit_bytes: number | null; unlimited: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const val = BigInt(trimmed);
  if (val === 0n) {
    return { limit_bytes: null, unlimited: true };
  }
  if (val >= UNLIMITED_MEMORY_BIGINT) {
    return { limit_bytes: null, unlimited: true };
  }
  return { limit_bytes: Number(val), unlimited: false };
}

function defaultReadFileSafe(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function isValidBoundedMemory(val: unknown): val is number {
  return (
    typeof val === 'number' &&
    Number.isFinite(val) &&
    Number.isSafeInteger(val) &&
    val > 0 &&
    val < HOST_RESOURCE_THRESHOLDS.UNLIMITED_MEMORY_BYTES
  );
}

/**
 * Reads the effective memory limit and available memory for the current process.
 *
 * Resolution order:
 * - Effective limit:
 *   1. Node 22+ `process.constrainedMemory()` (ignoring `0` and `UINT64_MAX` sentinels)
 *   2. Linux cgroup v2 `/sys/fs/cgroup/memory.max`
 *   3. Linux cgroup v1 `/sys/fs/cgroup/memory/memory.limit_in_bytes`
 *   4. Host total RAM (`os.totalmem()`, or `/proc/meminfo` `MemTotal`)
 * - Available memory:
 *   1. Node 22+ `process.availableMemory()`
 *   2. Linux `/proc/meminfo` `MemAvailable` (never `os.freemem()`)
 */
export function readMemoryLimit(deps?: MemoryReaderDeps): MemoryLimitResult {
  const readFile = deps?.readFile ?? defaultReadFileSafe;
  const getConstrained =
    deps?.constrainedMemory ??
    (() =>
      typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : undefined);
  const getAvailable =
    deps?.availableMemory ??
    (() =>
      typeof process.availableMemory === 'function' ? process.availableMemory() : undefined);
  const getTotalmem = deps?.totalmem ?? (() => os.totalmem());

  let procMeminfoCache: { memTotalBytes: number | null; memAvailableBytes: number | null } | null = null;
  const getProcMeminfo = () => {
    if (!procMeminfoCache) {
      const raw = readFile(PROC_MEMINFO_PATH);
      procMeminfoCache = raw
        ? parseProcMeminfo(raw)
        : { memTotalBytes: null, memAvailableBytes: null };
    }
    return procMeminfoCache;
  };

  const rawTotal = getTotalmem();
  const hostTotalBytes = isValidBoundedMemory(rawTotal)
    ? rawTotal
    : getProcMeminfo().memTotalBytes;

  // Available memory: Node 22+ process.availableMemory() first, then /proc/meminfo MemAvailable.
  let memAvailableBytes: number | null = null;
  try {
    const avail = getAvailable();
    if (isValidBoundedMemory(avail)) {
      memAvailableBytes = avail;
    }
  } catch {
    // fall through to /proc/meminfo
  }
  if (memAvailableBytes === null) {
    memAvailableBytes = getProcMeminfo().memAvailableBytes;
  }

  // 1. Node 22+ process.constrainedMemory()
  try {
    const constrained = getConstrained();
    if (isValidBoundedMemory(constrained)) {
      return {
        limit_bytes: constrained,
        limit_source: 'process_constrained',
        is_container_limit: true,
        mem_available_bytes: memAvailableBytes,
        host_total_bytes: hostTotalBytes,
      };
    }
  } catch {
    // fall through to cgroup files
  }

  // 2. cgroup v2 (/sys/fs/cgroup/memory.max)
  const v2Raw = readFile(CGROUP_V2_MEMORY_MAX_PATH);
  if (v2Raw !== null) {
    const v2Limit = parseCgroupV2MemoryMax(v2Raw);
    if (v2Limit !== null) {
      return {
        limit_bytes: v2Limit,
        limit_source: 'cgroup_v2',
        is_container_limit: true,
        mem_available_bytes: memAvailableBytes,
        host_total_bytes: hostTotalBytes,
      };
    }
  }

  // 3. cgroup v1 (/sys/fs/cgroup/memory/memory.limit_in_bytes)
  const v1Raw = readFile(CGROUP_V1_MEMORY_LIMIT_PATH);
  if (v1Raw !== null) {
    const v1Limit = parseCgroupV1MemoryLimit(v1Raw);
    if (v1Limit !== null) {
      return {
        limit_bytes: v1Limit,
        limit_source: 'cgroup_v1',
        is_container_limit: true,
        mem_available_bytes: memAvailableBytes,
        host_total_bytes: hostTotalBytes,
      };
    }
  }

  // 4. Standalone host total RAM
  if (hostTotalBytes !== null) {
    return {
      limit_bytes: hostTotalBytes,
      limit_source: 'host_total',
      is_container_limit: false,
      mem_available_bytes: memAvailableBytes,
      host_total_bytes: hostTotalBytes,
    };
  }

  return {
    limit_bytes: null,
    limit_source: 'unknown',
    is_container_limit: false,
    mem_available_bytes: memAvailableBytes,
    host_total_bytes: null,
  };
}

/**
 * Probes host NVIDIA GPUs via `nvidia-smi` with a strict timeout.
 * Reported strictly as GPU VRAM — callers must never fold VRAM into system RAM.
 */
export function detectNvidiaGpu(deps?: SubprocessDeps): NvidiaGpuInfo {
  const run = deps?.spawnSyncFn ?? spawnSync;
  const timeout = deps?.timeoutMs ?? HOST_RESOURCE_THRESHOLDS.NVIDIA_SMI_TIMEOUT_MS;

  const res = run(
    'nvidia-smi',
    ['--query-gpu=name,memory.total,memory.free,memory.used', '--format=csv,noheader,nounits'],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
    }
  );

  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    const reason =
      code === 'ENOENT'
        ? 'nvidia-smi not found'
        : code === 'ETIMEDOUT'
          ? `nvidia-smi timed out after ${timeout}ms`
          : res.error.message;
    return {
      available: false,
      gpus: [],
      max_vram_total_bytes: null,
      max_vram_free_bytes: null,
      error: reason,
    };
  }

  if (res.status !== 0) {
    const detail = (res.stderr || `exited with status ${res.status}`).trim();
    return {
      available: false,
      gpus: [],
      max_vram_total_bytes: null,
      max_vram_free_bytes: null,
      error: detail || 'nvidia-smi failed',
    };
  }

  const gpus = parseNvidiaSmiOutput(res.stdout || '');
  if (gpus.length === 0) {
    return {
      available: false,
      gpus: [],
      max_vram_total_bytes: null,
      max_vram_free_bytes: null,
      error: 'nvidia-smi returned no GPU entries',
    };
  }

  let maxTotal = 0;
  let maxFree = 0;
  for (const gpu of gpus) {
    if (gpu.memory_total_bytes > maxTotal) maxTotal = gpu.memory_total_bytes;
    if (gpu.memory_free_bytes > maxFree) maxFree = gpu.memory_free_bytes;
  }

  return {
    available: true,
    gpus,
    max_vram_total_bytes: maxTotal,
    max_vram_free_bytes: maxFree,
    error: null,
  };
}

/**
 * Checks whether the Docker Compose v2 plugin (`docker compose version`) is available.
 * Single canonical home moved from `src/cli.ts` for shared reuse across CLI, doctor, and install.
 */
export function hasDockerCompose(deps?: SubprocessDeps): boolean {
  const run = deps?.spawnSyncFn ?? spawnSync;
  const timeout = deps?.timeoutMs ?? HOST_RESOURCE_THRESHOLDS.DOCKER_CLI_TIMEOUT_MS;
  const res = run('docker', ['compose', 'version'], {
    stdio: 'ignore',
    timeout,
  });
  return res.status === 0;
}

/**
 * Inspects a Docker container's configured memory limit (`HostConfig.Memory`) from the host.
 * Used by `neuralbrain doctor --local` in `docker` mode so host RAM is never misreported
 * as the container limit.
 */
export function inspectDockerContainerMemoryLimit(
  containerName = 'neuralbrain',
  deps?: SubprocessDeps
): DockerMemoryLimitResult {
  const safeName = containerName.trim();
  if (!safeName || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(safeName)) {
    return { ok: false, limit_bytes: null, unlimited: false, error: 'invalid container name' };
  }

  const run = deps?.spawnSyncFn ?? spawnSync;
  const timeout = deps?.timeoutMs ?? HOST_RESOURCE_THRESHOLDS.DOCKER_CLI_TIMEOUT_MS;
  const res = run('docker', ['inspect', '--format', '{{.HostConfig.Memory}}', safeName], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
  });

  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    const reason =
      code === 'ENOENT'
        ? 'docker CLI not found'
        : code === 'ETIMEDOUT'
          ? `docker inspect timed out after ${timeout}ms`
          : res.error.message;
    return { ok: false, limit_bytes: null, unlimited: false, error: reason };
  }

  if (res.status !== 0) {
    const detail = (res.stderr || `exit ${res.status}`).trim();
    return { ok: false, limit_bytes: null, unlimited: false, error: detail || 'docker inspect failed' };
  }

  const parsed = parseDockerMemoryLimit(res.stdout || '');
  if (!parsed) {
    return { ok: false, limit_bytes: null, unlimited: false, error: 'unexpected docker inspect output' };
  }

  return {
    ok: true,
    limit_bytes: parsed.limit_bytes,
    unlimited: parsed.unlimited,
    error: null,
  };
}

/**
 * Detects whether the current Linux runtime is WSL2 (either host or Docker Desktop WSL2 backend).
 */
export function isWsl2(deps?: { release?: () => string; env?: NodeJS.ProcessEnv }): boolean {
  const env = deps?.env ?? process.env;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  const release = (deps?.release ?? os.release)();
  return /microsoft|wsl/i.test(release);
}

/**
 * Formats bytes into rounded MiB for operator-facing diagnostic messages.
 */
export function formatBytesAsMiB(bytes: number): string {
  return `${Math.round(bytes / MIB)} MiB`;
}

/**
 * Resolves `{ embed_tier, embed_model }` without throwing on invalid embedder
 * configurations (e.g. `EmbeddingConfigurationError` from `BRAIN_EMBED=vendor` +
 * `BRAIN_VENDOR=anthropic` or an invalid `BRAIN_EMBED` value), falling back to
 * raw env values so `/diagnostics/resources`, `/health`, and `doctor --local`
 * still report host/container memory telemetry cleanly.
 */
export function resolveSafeEmbedderIdentity(
  resolveRecipe: () => { embed_tier: string; embed_model: string },
  env: NodeJS.ProcessEnv = process.env
): { embed_tier: string; embed_model: string } {
  try {
    const recipe = resolveRecipe();
    return {
      embed_tier: recipe.embed_tier,
      embed_model: recipe.embed_model,
    };
  } catch {
    const embedTier = (env.BRAIN_EMBED || 'local').toLowerCase().trim() || 'none';
    const defaultModel =
      embedTier === 'local-gpu' ? 'qwen3' : embedTier === 'local' ? 'nomic' : embedTier;
    const embedModel = (env.BRAIN_EMBED_MODEL || defaultModel).trim() || defaultModel;
    return {
      embed_tier: embedTier,
      embed_model: embedModel,
    };
  }
}

/**
 * Returns the measured steady-state in-process RSS floor for the active embedder tier/model.
 * Only `local` (in-process ONNX) has measured empirical constants (`docs/EMBEDDER.md:91-103`).
 * Returns `null` for `none`, `remote`, `vendor`, and `local-gpu` (weights live in GPU sidecar).
 */
export function resolveSteadyStateBudgetBytes(embedTier: string, embedModel?: string): number | null {
  const tier = embedTier.toLowerCase().trim();
  if (tier !== 'local') {
    return null;
  }
  const model = (embedModel || 'nomic').toLowerCase().trim();
  if (model === 'minilm' || model.includes('minilm')) {
    return HOST_RESOURCE_THRESHOLDS.LOCAL_MINILM_RSS_FLOOR_BYTES;
  }
  return HOST_RESOURCE_THRESHOLDS.LOCAL_NOMIC_RSS_FLOOR_BYTES;
}

function buildMemoryRemediation(isContainerLimit: boolean, onWsl2: boolean): string {
  const wslHint = onWsl2
    ? ' Raise memory= in %USERPROFILE%\\.wslconfig on WSL2 as well.'
    : ' On WSL2, also check the memory= setting in .wslconfig.';
  if (isContainerLimit) {
    return (
      'Raise deploy.resources.limits.memory in docker-compose.yml (e.g. 2G) and restart, ' +
      'or set BRAIN_EMBED to remote, vendor, or none to avoid in-process ONNX memory overhead.' +
      wslHint
    );
  }
  return (
    'Set BRAIN_EMBED to remote, vendor, or none to avoid in-process ONNX memory overhead, ' +
    'or free host RAM.' +
    wslHint
  );
}

export interface EvaluateResourceDiagnosticsInput {
  embedTier: string;
  embedModel?: string;
  memory?: MemoryLimitResult;
  /**
   * Live process RSS in bytes. Omit to read `process.memoryUsage().rss`;
   * pass `null` for offline/static checks (e.g. `doctor --local` when the service is stopped).
   */
  rssBytes?: number | null;
  wsl2?: boolean;
}

/**
 * Evaluates the two core D26 memory checks against the active embedder configuration:
 * 1. Static steady-state floor: warns when `budget_bytes > 80%` of `limit_bytes`.
 * 2. Live runtime RSS: warns when `rss_bytes > 85%` of `limit_bytes` (when `rssBytes !== null`).
 */
export function evaluateResourceDiagnostics(
  input: EvaluateResourceDiagnosticsInput
): ResourceDiagnostics {
  const memory = input.memory ?? readMemoryLimit();
  const embedTier = input.embedTier.toLowerCase().trim() || 'none';
  const embedModel = (input.embedModel || (embedTier === 'local' ? 'nomic' : embedTier)).trim();
  const budgetBytes = resolveSteadyStateBudgetBytes(embedTier, embedModel);
  const rssBytes = input.rssBytes === undefined ? process.memoryUsage().rss : input.rssBytes;
  const onWsl2 = input.wsl2 ?? isWsl2();
  const warnings: ResourceWarning[] = [];

  const limitBytes = memory.limit_bytes;
  if (limitBytes !== null && limitBytes > 0) {
    const remediation = buildMemoryRemediation(memory.is_container_limit, onWsl2);

    if (
      budgetBytes !== null &&
      budgetBytes / limitBytes > HOST_RESOURCE_THRESHOLDS.STATIC_BUDGET_WARN_RATIO
    ) {
      const pct = Math.round((budgetBytes / limitBytes) * 100);
      warnings.push({
        code: 'MEMORY_BUDGET_TIGHT',
        severity: budgetBytes >= limitBytes ? 'critical' : 'warning',
        message:
          `Steady-state RSS floor for BRAIN_EMBED=${embedTier} (${embedModel}) is ~${formatBytesAsMiB(budgetBytes)} ` +
          `(${pct}% of the ${formatBytesAsMiB(limitBytes)} ${memory.limit_source} limit; threshold 80%).`,
        remediation,
      });
    }

    if (
      rssBytes !== null &&
      rssBytes / limitBytes > HOST_RESOURCE_THRESHOLDS.LIVE_RSS_WARN_RATIO
    ) {
      const pct = Math.round((rssBytes / limitBytes) * 100);
      warnings.push({
        code: 'MEMORY_RSS_HIGH',
        severity:
          rssBytes / limitBytes > HOST_RESOURCE_THRESHOLDS.LIVE_RSS_CRITICAL_RATIO
            ? 'critical'
            : 'warning',
        message:
          `Live process RSS is ${formatBytesAsMiB(rssBytes)} ` +
          `(${pct}% of the ${formatBytesAsMiB(limitBytes)} ${memory.limit_source} limit; threshold 85%).`,
        remediation,
      });
    }
  }

  return {
    limit_bytes: limitBytes,
    limit_source: memory.limit_source,
    mem_available_bytes: memory.mem_available_bytes,
    rss_bytes: rssBytes,
    embed_tier: embedTier,
    embed_model: embedModel,
    budget_bytes: budgetBytes,
    warnings,
  };
}

export interface EvaluateHostQdrantBudgetInput {
  runtimeMode: string | null;
  embedTier: string;
  embedModel?: string;
  hostMemory: MemoryLimitResult;
  brainBudgetBytes?: number | null;
  qdrantLimitBytes?: number;
  wsl2?: boolean;
}

/**
 * Host-side Qdrant mode budget check for `docker` and `qdrant-docker` modes.
 * Because the Brain container cannot see Qdrant's separate container cap (`1G`),
 * `doctor` runs this check on the host against host RAM.
 */
export function evaluateHostQdrantBudget(
  input: EvaluateHostQdrantBudgetInput
): ResourceWarning | null {
  if (input.runtimeMode !== 'docker' && input.runtimeMode !== 'qdrant-docker') {
    return null;
  }
  const tier = input.embedTier.toLowerCase().trim();
  if (tier === 'none') {
    return null;
  }
  const hostLimit = input.hostMemory.limit_bytes ?? input.hostMemory.host_total_bytes;
  if (hostLimit === null || hostLimit <= 0) {
    return null;
  }

  const brainBudget =
    input.brainBudgetBytes !== undefined
      ? input.brainBudgetBytes
      : resolveSteadyStateBudgetBytes(tier, input.embedModel);
  const qdrantLimit = input.qdrantLimitBytes ?? HOST_RESOURCE_THRESHOLDS.QDRANT_DEFAULT_LIMIT_BYTES;
  const combinedBudget = (brainBudget ?? 0) + qdrantLimit;

  if (combinedBudget / hostLimit <= HOST_RESOURCE_THRESHOLDS.STATIC_BUDGET_WARN_RATIO) {
    return null;
  }

  const pct = Math.round((combinedBudget / hostLimit) * 100);
  const onWsl2 = input.wsl2 ?? isWsl2();
  const wslHint = onWsl2
    ? ' Increase memory= in %USERPROFILE%\\.wslconfig on WSL2.'
    : ' On WSL2, adjust memory= in .wslconfig.';
  const breakdown =
    brainBudget !== null
      ? `combined Brain (${formatBytesAsMiB(brainBudget)}) + Qdrant (${formatBytesAsMiB(qdrantLimit)}) budget is ~${formatBytesAsMiB(combinedBudget)}`
      : `Qdrant (${formatBytesAsMiB(qdrantLimit)}) budget is ~${formatBytesAsMiB(combinedBudget)}`;

  return {
    code: 'HOST_QDRANT_BUDGET_TIGHT',
    severity: combinedBudget >= hostLimit ? 'critical' : 'warning',
    message: `Mode '${input.runtimeMode}' ${breakdown} (${pct}% of ${formatBytesAsMiB(hostLimit)} host RAM; threshold 80%).`,
    remediation:
      'Switch BRAIN_EMBED to remote, vendor, or none, reduce deploy.resources.limits.memory for qdrant in docker-compose.yml, ' +
      'or use local-only mode without Qdrant.' +
      wslHint,
  };
}

export interface EvaluateGpuVramOptions {
  /**
   * When true (running service / `doctor` service mode), `embedder-gpu` already
   * holds ~1.25 GiB of warm weights in VRAM, so only total GPU VRAM capacity
   * (`GPU_VRAM_TIGHT`) is checked; pre-start free VRAM headroom
   * (`GPU_VRAM_FREE_LOW`) is checked only when `serviceRunning` is false
   * (`doctor --local` / pre-start).
   */
  serviceRunning?: boolean;
}

/**
 * Evaluates NVIDIA GPU VRAM headroom for `BRAIN_EMBED=local-gpu`.
 * Strictly GPU VRAM — never folded into system RAM.
 */
export function evaluateGpuVram(
  gpuInfo: NvidiaGpuInfo,
  options?: EvaluateGpuVramOptions
): ResourceWarning[] {
  const warnings: ResourceWarning[] = [];

  if (!gpuInfo.available || gpuInfo.gpus.length === 0) {
    warnings.push({
      code: 'GPU_VRAM_UNAVAILABLE',
      severity: 'warning',
      message: `BRAIN_EMBED=local-gpu is configured, but no NVIDIA GPU was detected via nvidia-smi (${gpuInfo.error || 'unavailable'}).`,
      remediation:
        'Verify NVIDIA drivers and nvidia-container-toolkit on the host, or set BRAIN_EMBED to local, remote, vendor, or none.',
    });
    return warnings;
  }

  const requiredVram = HOST_RESOURCE_THRESHOLDS.LOCAL_GPU_VRAM_FLOOR_BYTES;
  const largestTotalGpu = gpuInfo.gpus.reduce((best, cur) =>
    cur.memory_total_bytes > best.memory_total_bytes ? cur : best
  );

  if (
    largestTotalGpu.memory_total_bytes > 0 &&
    requiredVram / largestTotalGpu.memory_total_bytes > HOST_RESOURCE_THRESHOLDS.STATIC_BUDGET_WARN_RATIO
  ) {
    const pct = Math.round((requiredVram / largestTotalGpu.memory_total_bytes) * 100);
    warnings.push({
      code: 'GPU_VRAM_TIGHT',
      severity: largestTotalGpu.memory_total_bytes < requiredVram ? 'critical' : 'warning',
      message:
        `GPU VRAM for ${largestTotalGpu.name} is ${formatBytesAsMiB(largestTotalGpu.memory_total_bytes)} total; ` +
        `local-gpu warm weights require ~${formatBytesAsMiB(requiredVram)} GPU VRAM (${pct}% of GPU VRAM).`,
      remediation:
        'Use a GPU with at least 2 GiB VRAM for local-gpu, or set BRAIN_EMBED to local, remote, vendor, or none.',
    });
  } else if (!options?.serviceRunning) {
    // Pre-start / offline check: select the device with the most free VRAM so name,
    // free VRAM, and total VRAM always refer to the same physical GPU.
    const largestFreeGpu = gpuInfo.gpus.reduce((best, cur) =>
      cur.memory_free_bytes > best.memory_free_bytes ? cur : best
    );
    if (largestFreeGpu.memory_free_bytes < requiredVram) {
      warnings.push({
        code: 'GPU_VRAM_FREE_LOW',
        severity: 'warning',
        message:
          `GPU VRAM free on ${largestFreeGpu.name} is ${formatBytesAsMiB(largestFreeGpu.memory_free_bytes)} ` +
          `(of ${formatBytesAsMiB(largestFreeGpu.memory_total_bytes)} GPU VRAM), ` +
          `below the ~${formatBytesAsMiB(requiredVram)} GPU VRAM warm footprint for local-gpu.`,
        remediation:
          'Free GPU VRAM used by other workloads, or set BRAIN_EMBED to local, remote, vendor, or none.',
      });
    }
  }

  return warnings;
}

type TestResourceSnapshotProvider = () => {
  memory: MemoryLimitResult;
  rssBytes: number;
  wsl2?: boolean;
};

let testResourceSnapshotProvider: TestResourceSnapshotProvider | null = null;

/**
 * Test-only hook to inject deterministic host/container memory snapshots into
 * `GET /diagnostics/resources` and `GET /health` without modifying system files.
 */
export function setResourceSnapshotProviderForTesting(
  provider: TestResourceSnapshotProvider | null
): void {
  testResourceSnapshotProvider = provider;
}

/**
 * Service-side diagnostics helper shared by `GET /diagnostics/resources` and `GET /health`.
 */
export function getServiceResourceDiagnostics(
  embedTier: string,
  embedModel?: string
): ResourceDiagnostics {
  if (testResourceSnapshotProvider) {
    const snap = testResourceSnapshotProvider();
    return evaluateResourceDiagnostics({
      embedTier,
      embedModel,
      memory: snap.memory,
      rssBytes: snap.rssBytes,
      wsl2: snap.wsl2,
    });
  }
  return evaluateResourceDiagnostics({
    embedTier,
    embedModel,
  });
}
