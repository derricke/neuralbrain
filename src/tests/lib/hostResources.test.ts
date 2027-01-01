import type { spawnSync } from 'child_process';
import {
  CGROUP_V1_MEMORY_LIMIT_PATH,
  CGROUP_V2_MEMORY_MAX_PATH,
  HOST_RESOURCE_THRESHOLDS,
  PROC_MEMINFO_PATH,
  detectNvidiaGpu,
  evaluateGpuVram,
  evaluateHostQdrantBudget,
  evaluateResourceDiagnostics,
  hasDockerCompose,
  inspectDockerContainerMemoryLimit,
  parseCgroupV1MemoryLimit,
  parseCgroupV2MemoryMax,
  parseDockerMemoryLimit,
  parseNvidiaSmiOutput,
  parseProcMeminfo,
  readMemoryLimit,
  resolveSafeEmbedderIdentity,
  resolveSteadyStateBudgetBytes,
  type MemoryLimitResult,
} from '../../lib/hostResources';

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

describe('hostResources parsers', () => {
  describe('parseCgroupV2MemoryMax', () => {
    it('parses a numeric container byte limit', () => {
      expect(parseCgroupV2MemoryMax('1610612736\n')).toBe(1536 * MIB);
    });

    it('treats "max" (any case) and empty/malformed values as unlimited (null)', () => {
      expect(parseCgroupV2MemoryMax('max\n')).toBeNull();
      expect(parseCgroupV2MemoryMax('MAX')).toBeNull();
      expect(parseCgroupV2MemoryMax('')).toBeNull();
      expect(parseCgroupV2MemoryMax('0')).toBeNull();
      expect(parseCgroupV2MemoryMax('-1024')).toBeNull();
      expect(parseCgroupV2MemoryMax('not-a-number')).toBeNull();
    });
  });

  describe('parseCgroupV1MemoryLimit', () => {
    it('parses a numeric container byte limit', () => {
      expect(parseCgroupV1MemoryLimit('1073741824\n')).toBe(1 * GIB);
    });

    it('treats PAGE_COUNTER_MAX (~2^63) and UINT64_MAX sentinels as unlimited (null)', () => {
      expect(parseCgroupV1MemoryLimit('9223372036854771712\n')).toBeNull(); // 2^63 - 4096
      expect(parseCgroupV1MemoryLimit('9223372036854775807')).toBeNull(); // 2^63 - 1
      expect(parseCgroupV1MemoryLimit('18446744073709551615')).toBeNull(); // 2^64 - 1
      expect(parseCgroupV1MemoryLimit('0')).toBeNull();
      expect(parseCgroupV1MemoryLimit('garbage')).toBeNull();
    });
  });

  describe('parseProcMeminfo', () => {
    it('extracts MemTotal and MemAvailable (ignoring MemFree)', () => {
      const sample = [
        'MemTotal:       16384000 kB',
        'MemFree:          512000 kB',
        'MemAvailable:    8192000 kB',
        'Buffers:          256000 kB',
      ].join('\n');

      const parsed = parseProcMeminfo(sample);
      expect(parsed.memTotalBytes).toBe(16384000 * 1024);
      expect(parsed.memAvailableBytes).toBe(8192000 * 1024);
    });

    it('returns null fields when entries are missing or malformed', () => {
      const sample = 'MemFree: 512000 kB\nBuffers: 100 kB\n';
      expect(parseProcMeminfo(sample)).toEqual({
        memTotalBytes: null,
        memAvailableBytes: null,
      });
    });
  });

  describe('parseDockerMemoryLimit', () => {
    it('parses configured limits and treats 0 as unlimited', () => {
      expect(parseDockerMemoryLimit('1610612736\n')).toEqual({
        limit_bytes: 1536 * MIB,
        unlimited: false,
      });
      expect(parseDockerMemoryLimit('0\n')).toEqual({
        limit_bytes: null,
        unlimited: true,
      });
      expect(parseDockerMemoryLimit('invalid')).toBeNull();
    });
  });

  describe('parseNvidiaSmiOutput', () => {
    it('parses single and multi-GPU CSV rows into MiB-converted byte counts', () => {
      const stdout = [
        'NVIDIA GeForce RTX 4070, 12282, 10500, 1782',
        'Tesla T4, 15360, 14000, 1360',
      ].join('\n');

      expect(parseNvidiaSmiOutput(stdout)).toEqual([
        {
          name: 'NVIDIA GeForce RTX 4070',
          memory_total_bytes: 12282 * MIB,
          memory_free_bytes: 10500 * MIB,
          memory_used_bytes: 1782 * MIB,
        },
        {
          name: 'Tesla T4',
          memory_total_bytes: 15360 * MIB,
          memory_free_bytes: 14000 * MIB,
          memory_used_bytes: 1360 * MIB,
        },
      ]);
    });
  });
});

describe('readMemoryLimit resolution order', () => {
  it('prefers Node process.constrainedMemory() and process.availableMemory() first', () => {
    const readFile = jest.fn<string | null, [string]>((p) => {
      if (p === CGROUP_V2_MEMORY_MAX_PATH || p === CGROUP_V1_MEMORY_LIMIT_PATH) {
        throw new Error('should not read cgroup files when process.constrainedMemory() is bounded');
      }
      return null;
    });

    const res = readMemoryLimit({
      constrainedMemory: () => 1536 * MIB,
      availableMemory: () => 900 * MIB,
      totalmem: () => 32 * GIB,
      readFile,
    });

    expect(res).toEqual({
      limit_bytes: 1536 * MIB,
      limit_source: 'process_constrained',
      is_container_limit: true,
      mem_available_bytes: 900 * MIB,
      host_total_bytes: 32 * GIB,
    });
    expect(readFile).not.toHaveBeenCalledWith(CGROUP_V2_MEMORY_MAX_PATH);
    expect(readFile).not.toHaveBeenCalledWith(CGROUP_V1_MEMORY_LIMIT_PATH);
  });

  it('ignores UINT64_MAX / 0 from process.constrainedMemory() and falls back to cgroup v2 then /proc/meminfo', () => {
    const files: Record<string, string> = {
      [CGROUP_V2_MEMORY_MAX_PATH]: `${1536 * MIB}\n`,
      [PROC_MEMINFO_PATH]: 'MemTotal: 16384000 kB\nMemAvailable: 4096000 kB\n',
    };

    const res = readMemoryLimit({
      constrainedMemory: () => 18446744073709552000, // UINT64_MAX as returned by Node 24 unconstrained Linux
      availableMemory: () => 0,
      totalmem: () => 16 * GIB,
      readFile: (p) => files[p] ?? null,
    });

    expect(res.limit_bytes).toBe(1536 * MIB);
    expect(res.limit_source).toBe('cgroup_v2');
    expect(res.is_container_limit).toBe(true);
    expect(res.mem_available_bytes).toBe(4096000 * 1024);
  });

  it('falls back to cgroup v1 when cgroup v2 is "max" or absent', () => {
    const files: Record<string, string> = {
      [CGROUP_V2_MEMORY_MAX_PATH]: 'max\n',
      [CGROUP_V1_MEMORY_LIMIT_PATH]: `${1024 * MIB}\n`,
    };

    const res = readMemoryLimit({
      constrainedMemory: () => 0,
      availableMemory: () => 512 * MIB,
      totalmem: () => 16 * GIB,
      readFile: (p) => files[p] ?? null,
    });

    expect(res.limit_bytes).toBe(1024 * MIB);
    expect(res.limit_source).toBe('cgroup_v1');
    expect(res.is_container_limit).toBe(true);
  });

  it('falls back to host_total when cgroup v1 reports ~2^63 unlimited', () => {
    const files: Record<string, string> = {
      [CGROUP_V1_MEMORY_LIMIT_PATH]: '9223372036854771712\n',
      [PROC_MEMINFO_PATH]: 'MemTotal: 16777216 kB\nMemAvailable: 10485760 kB\n',
    };

    const res = readMemoryLimit({
      constrainedMemory: () => 0,
      availableMemory: () => undefined,
      totalmem: () => 16 * GIB,
      readFile: (p) => files[p] ?? null,
    });

    expect(res.limit_bytes).toBe(16 * GIB);
    expect(res.limit_source).toBe('host_total');
    expect(res.is_container_limit).toBe(false);
    expect(res.mem_available_bytes).toBe(10485760 * 1024);
  });
});

describe('subprocess probes (nvidia-smi & docker)', () => {
  it('detectNvidiaGpu parses valid output and handles missing/timeout errors cleanly', () => {
    const okSpawn = (() => ({
      status: 0,
      stdout: 'NVIDIA RTX 4070, 12282, 11000, 1282\n',
      stderr: '',
    })) as unknown as typeof spawnSync;

    const ok = detectNvidiaGpu({ spawnSyncFn: okSpawn });
    expect(ok.available).toBe(true);
    expect(ok.max_vram_total_bytes).toBe(12282 * MIB);
    expect(ok.max_vram_free_bytes).toBe(11000 * MIB);
    expect(ok.error).toBeNull();

    const timeoutErr = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const timeoutSpawn = (() => ({
      status: null,
      error: timeoutErr,
      stdout: '',
      stderr: '',
    })) as unknown as typeof spawnSync;

    const timedOut = detectNvidiaGpu({ spawnSyncFn: timeoutSpawn, timeoutMs: 2500 });
    expect(timedOut.available).toBe(false);
    expect(timedOut.error).toContain('timed out');
  });

  it('hasDockerCompose returns true on exit 0 and false otherwise', () => {
    const ok = (() => ({ status: 0 })) as unknown as typeof spawnSync;
    const fail = (() => ({ status: 1 })) as unknown as typeof spawnSync;
    expect(hasDockerCompose({ spawnSyncFn: ok })).toBe(true);
    expect(hasDockerCompose({ spawnSyncFn: fail })).toBe(false);
  });

  it('inspectDockerContainerMemoryLimit returns container byte cap or failure', () => {
    const ok = (() => ({ status: 0, stdout: '1610612736\n', stderr: '' })) as unknown as typeof spawnSync;
    expect(inspectDockerContainerMemoryLimit('neuralbrain', { spawnSyncFn: ok })).toEqual({
      ok: true,
      limit_bytes: 1536 * MIB,
      unlimited: false,
      error: null,
    });

    const missing = (() => ({
      status: 1,
      stdout: '',
      stderr: 'Error: No such object: neuralbrain',
    })) as unknown as typeof spawnSync;
    const res = inspectDockerContainerMemoryLimit('neuralbrain', { spawnSyncFn: missing });
    expect(res.ok).toBe(false);
    expect(res.limit_bytes).toBeNull();
    expect(res.error).toContain('No such object');
  });
});

describe('D26 threshold matrix', () => {
  function makeMemory(limitBytes: number, isContainer = true): MemoryLimitResult {
    return {
      limit_bytes: limitBytes,
      limit_source: isContainer ? 'process_constrained' : 'host_total',
      is_container_limit: isContainer,
      mem_available_bytes: Math.round(limitBytes * 0.5),
      host_total_bytes: isContainer ? 16 * GIB : limitBytes,
    };
  }

  it('produces NO warnings on default docker-compose 1536M + local nomic (~860 MB = ~56%)', () => {
    const diag = evaluateResourceDiagnostics({
      embedTier: 'local',
      embedModel: 'nomic',
      memory: makeMemory(HOST_RESOURCE_THRESHOLDS.BRAIN_COMPOSE_DEFAULT_LIMIT_BYTES, true),
      rssBytes: HOST_RESOURCE_THRESHOLDS.LOCAL_NOMIC_RSS_FLOOR_BYTES,
      wsl2: false,
    });

    expect(diag.budget_bytes).toBe(860 * MIB);
    expect(diag.limit_bytes).toBe(1536 * MIB);
    expect(diag.warnings).toEqual([]);
  });

  it('warns when static steady-state floor exceeds 80% of container limit (1024M + nomic = 84%)', () => {
    const diag = evaluateResourceDiagnostics({
      embedTier: 'local',
      embedModel: 'nomic',
      memory: makeMemory(1024 * MIB, true),
      rssBytes: 600 * MIB,
      wsl2: true,
    });

    expect(diag.warnings).toHaveLength(1);
    expect(diag.warnings[0].code).toBe('MEMORY_BUDGET_TIGHT');
    expect(diag.warnings[0].severity).toBe('warning');
    expect(diag.warnings[0].remediation).toContain('deploy.resources.limits.memory');
    expect(diag.warnings[0].remediation).toContain('docker-compose.yml');
    expect(diag.warnings[0].remediation).toContain('BRAIN_EMBED');
    expect(diag.warnings[0].remediation).toContain('.wslconfig');
  });

  it('escalates static floor warning to critical when budget_bytes >= limit_bytes (768M + nomic)', () => {
    const diag = evaluateResourceDiagnostics({
      embedTier: 'local',
      embedModel: 'nomic',
      memory: makeMemory(768 * MIB, true),
      rssBytes: null,
    });

    expect(diag.warnings).toHaveLength(1);
    expect(diag.warnings[0].code).toBe('MEMORY_BUDGET_TIGHT');
    expect(diag.warnings[0].severity).toBe('critical');
  });

  it('uses MiniLM 700 MB floor cleanly: silent at 1024M (68%), warning at 768M (91%)', () => {
    expect(resolveSteadyStateBudgetBytes('local', 'minilm')).toBe(700 * MIB);

    const okDiag = evaluateResourceDiagnostics({
      embedTier: 'local',
      embedModel: 'minilm',
      memory: makeMemory(1024 * MIB, true),
      rssBytes: null,
    });
    expect(okDiag.warnings).toEqual([]);

    const tightDiag = evaluateResourceDiagnostics({
      embedTier: 'local',
      embedModel: 'minilm',
      memory: makeMemory(768 * MIB, true),
      rssBytes: null,
    });
    expect(tightDiag.warnings.map((w) => w.code)).toEqual(['MEMORY_BUDGET_TIGHT']);
  });

  it('never fabricates steady-state budgets for none, remote, vendor, or local-gpu', () => {
    for (const tier of ['none', 'remote', 'vendor', 'local-gpu']) {
      expect(resolveSteadyStateBudgetBytes(tier)).toBeNull();
      const diag = evaluateResourceDiagnostics({
        embedTier: tier,
        memory: makeMemory(512 * MIB, true),
        rssBytes: 200 * MIB,
      });
      expect(diag.budget_bytes).toBeNull();
      expect(diag.warnings).toEqual([]);
    }
  });

  it('warns when live RSS exceeds 85% of limit (and critical above 95%)', () => {
    const warnDiag = evaluateResourceDiagnostics({
      embedTier: 'local',
      embedModel: 'nomic',
      memory: makeMemory(1536 * MIB, true),
      rssBytes: 1350 * MIB, // ~88%
    });
    expect(warnDiag.warnings).toHaveLength(1);
    expect(warnDiag.warnings[0].code).toBe('MEMORY_RSS_HIGH');
    expect(warnDiag.warnings[0].severity).toBe('warning');

    const critDiag = evaluateResourceDiagnostics({
      embedTier: 'local',
      embedModel: 'nomic',
      memory: makeMemory(1536 * MIB, true),
      rssBytes: 1490 * MIB, // ~97%
    });
    expect(critDiag.warnings).toHaveLength(1);
    expect(critDiag.warnings[0].code).toBe('MEMORY_RSS_HIGH');
    expect(critDiag.warnings[0].severity).toBe('critical');
  });

  it('evaluates host-side Qdrant budget only in docker / qdrant-docker modes', () => {
    const tightHost = makeMemory(2048 * MIB, false); // 2 GiB host; 860 + 1024 = 1884 MiB (92%)
    const roomyHost = makeMemory(8192 * MIB, false);

    expect(
      evaluateHostQdrantBudget({
        runtimeMode: 'qdrant-docker',
        embedTier: 'local',
        embedModel: 'nomic',
        hostMemory: tightHost,
      })?.code
    ).toBe('HOST_QDRANT_BUDGET_TIGHT');

    expect(
      evaluateHostQdrantBudget({
        runtimeMode: 'qdrant-docker',
        embedTier: 'local',
        embedModel: 'nomic',
        hostMemory: roomyHost,
      })
    ).toBeNull();

    expect(
      evaluateHostQdrantBudget({
        runtimeMode: 'local-only',
        embedTier: 'local',
        embedModel: 'nomic',
        hostMemory: tightHost,
      })
    ).toBeNull();

    // When brainBudget is null (e.g. remote/vendor), never claim "Brain (0 MiB)".
    const qdrantOnly = evaluateHostQdrantBudget({
      runtimeMode: 'docker',
      embedTier: 'remote',
      hostMemory: makeMemory(1024 * MIB, false),
      brainBudgetBytes: null,
    });
    expect(qdrantOnly?.code).toBe('HOST_QDRANT_BUDGET_TIGHT');
    expect(qdrantOnly?.message).not.toContain('Brain (0 MiB)');
    expect(qdrantOnly?.message).toContain('Qdrant (1024 MiB)');
  });

  it('evaluates GPU VRAM strictly as GPU VRAM with service-running vs offline differentiation and multi-GPU attribution', () => {
    // Healthy 2 GiB GPU with embedder-gpu already loaded (~700 MiB free left):
    // silent in service mode (no double-counting loaded ~1.25 GiB weights).
    const healthy2GibRunning = {
      available: true,
      gpus: [
        {
          name: 'NVIDIA MX550',
          memory_total_bytes: 2048 * MIB,
          memory_free_bytes: 700 * MIB,
          memory_used_bytes: 1348 * MIB,
        },
      ],
      max_vram_total_bytes: 2048 * MIB,
      max_vram_free_bytes: 700 * MIB,
      error: null,
    };
    expect(evaluateGpuVram(healthy2GibRunning, { serviceRunning: true })).toEqual([]);
    // Same free VRAM pre-start (service stopped) triggers GPU_VRAM_FREE_LOW.
    expect(
      evaluateGpuVram(healthy2GibRunning, { serviceRunning: false }).map((w) => w.code)
    ).toEqual(['GPU_VRAM_FREE_LOW']);

    // Undersized total VRAM (<1600 MiB) triggers GPU_VRAM_TIGHT even when serviceRunning=true.
    const tightTotal = evaluateGpuVram(
      {
        available: true,
        gpus: [
          {
            name: 'Small GPU',
            memory_total_bytes: 1536 * MIB,
            memory_free_bytes: 400 * MIB,
            memory_used_bytes: 1136 * MIB,
          },
        ],
        max_vram_total_bytes: 1536 * MIB,
        max_vram_free_bytes: 400 * MIB,
        error: null,
      },
      { serviceRunning: true }
    );
    expect(tightTotal.map((w) => w.code)).toEqual(['GPU_VRAM_TIGHT']);
    expect(tightTotal[0].severity).toBe('warning');

    // Heterogeneous multi-GPU host: GPU B has the most free VRAM (900 MiB of 4096 MiB),
    // while GPU A has the largest total VRAM (12288 MiB, only 200 MiB free).
    // GPU_VRAM_FREE_LOW must attribute GPU B's free and total VRAM to GPU B, never GPU A.
    const multiGpu = evaluateGpuVram(
      {
        available: true,
        gpus: [
          {
            name: 'GPU-A-Large',
            memory_total_bytes: 12288 * MIB,
            memory_free_bytes: 200 * MIB,
            memory_used_bytes: 12088 * MIB,
          },
          {
            name: 'GPU-B-Free',
            memory_total_bytes: 4096 * MIB,
            memory_free_bytes: 900 * MIB,
            memory_used_bytes: 3196 * MIB,
          },
        ],
        max_vram_total_bytes: 12288 * MIB,
        max_vram_free_bytes: 900 * MIB,
        error: null,
      },
      { serviceRunning: false }
    );
    expect(multiGpu.map((w) => w.code)).toEqual(['GPU_VRAM_FREE_LOW']);
    expect(multiGpu[0].message).toContain('GPU-B-Free');
    expect(multiGpu[0].message).toContain('900 MiB');
    expect(multiGpu[0].message).toContain('4096 MiB');
    expect(multiGpu[0].message).not.toContain('GPU-A-Large');
    expect(multiGpu[0].message).not.toContain('12288 MiB');

    const missing = evaluateGpuVram({
      available: false,
      gpus: [],
      max_vram_total_bytes: null,
      max_vram_free_bytes: null,
      error: 'nvidia-smi not found',
    });
    expect(missing.map((w) => w.code)).toEqual(['GPU_VRAM_UNAVAILABLE']);
  });

  it('resolveSafeEmbedderIdentity falls back to env when resolveRecipe throws', () => {
    const resolved = resolveSafeEmbedderIdentity(
      () => {
        throw new Error('EmbeddingConfigurationError: anthropic has no embedding model');
      },
      { BRAIN_EMBED: 'vendor', BRAIN_VENDOR: 'anthropic' } as NodeJS.ProcessEnv
    );
    expect(resolved).toEqual({ embed_tier: 'vendor', embed_model: 'vendor' });
  });
});
