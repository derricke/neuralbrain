#!/usr/bin/env node
import crypto from 'crypto';
import fs from 'fs';
import https from 'https';
import os from 'os';
import path from 'path';
import readline from 'readline/promises';
import { spawn, spawnSync } from 'child_process';
import dotenv from 'dotenv';
import {
  getBrainDataDir,
  getBrainEnvPath,
  getBrainHomeDir,
  getDefaultModelCacheDir,
  getDefaultQdrantDir,
  getDefaultSpoolDir,
  loadBrainEnv,
} from './lib/brainHome';
import { createLocalTlsFetch, ensureLocalTlsCerts, getDefaultCertsDir } from './lib/tls';
import { findRepoRoot, resolveCanonicalProjectId, writeBrainRc } from './lib/projectSlug';
import { parseDurationMs, parseTimestampMs } from './lib/recurrence';
import { normalizeProjectId } from './lib/scope';
import { formatVersionSummary, getInstallInfo, readPackageVersion } from './lib/version';
import { hasDockerCompose } from './lib/hostResources';
import {
  formatCliConsolidateReport,
  parseConsolidateArgs,
  runCliConsolidate,
} from './consolidation/cliConsolidate';
import {
  LOCAL_RERANK_MODEL_ID,
  REMOTE_RERANK_MODEL_ID,
  VENDOR_RERANK_MODELS,
  type RerankVendor,
} from './learning/rerank';
import { normalizeBySource, parseFieldMapArg } from './import/adapters';
import {
  detectHostMemorySources,
  fetchJsonOrText,
  loadAgentMemorySource,
} from './import/detect';
import {
  FieldMap,
  IMPORT_SOURCES,
  ImportResult,
  ImportSourceType,
} from './import/types';
import {
  installAgentIntegration,
  parseCliArgs as parseInstallAgentArgs,
  printInstallAgentReport,
  resolveApiKey,
  resolveApiUrl,
} from './scripts/installAgent';
import {
  formatAgentsSummaryLine,
  inspectAgentIntegrations,
  runAgentCheckOrSyncCli,
} from './scripts/agentInspector';

export type RuntimeMode = 'docker' | 'qdrant-docker' | 'local-only';
export type ConfiguredMode = RuntimeMode | 'agents-only';

export type InteractiveEmbedTier = 'local' | 'local-gpu' | 'remote' | 'vendor';

export interface InitializeBrainHomeOptions {
  homeDir?: string;
  mode: RuntimeMode;
  port?: number;
  https?: boolean;
  gpu?: boolean;
  embedTier?: InteractiveEmbedTier;
  endpoint?: string;
  vendor?: RerankVendor;
  vendorApiKey?: string;
}

export interface InitializeBrainHomeResult {
  brainHome: string;
  dataDir: string;
  qdrantDir: string;
  envPath: string;
  modePath: string;
  apiKey: string;
  port: number;
  https: boolean;
  createdEnv: boolean;
}

export interface InstallCliOptions {
  mode?: RuntimeMode;
  agentsOnly?: boolean;
  apiUrl?: string;
  apiKey?: string;
  yes: boolean;
  global?: boolean;
  agents?: boolean;
  port?: number;
  https?: boolean;
  gpu?: boolean;
}

export interface InitializeAgentClientHomeOptions {
  homeDir?: string;
  apiUrl?: string;
  apiKey?: string;
  packageRoot?: string;
  cwd?: string;
}

export interface InitializeAgentClientHomeResult {
  brainHome: string;
  envPath: string;
  modePath: string;
  apiUrl: string;
  apiKey?: string;
  createdEnv: boolean;
}

export const COMPOSE_PROJECT_NAME = 'neuralbrain';

function getPackageRoot(): string {
  return path.resolve(__dirname, '..');
}

function getModeFilePath(homeDir?: string): string {
  return path.join(getBrainHomeDir(homeDir), 'mode');
}

export function getPidFilePath(homeDir?: string): string {
  return path.join(getBrainHomeDir(homeDir), 'brain.pid');
}

function getLogFilePath(homeDir?: string): string {
  return path.join(getBrainHomeDir(homeDir), 'brain.log');
}

export function readRuntimeMode(homeDir?: string): ConfiguredMode | null {
  const modePath = getModeFilePath(homeDir);
  if (!fs.existsSync(modePath)) return null;
  const raw = fs.readFileSync(modePath, 'utf8').trim();
  if (raw === 'docker' || raw === 'qdrant-docker' || raw === 'local-only' || raw === 'agents-only') {
    return raw;
  }
  return null;
}

/**
 * Updates or appends key=value pairs in an existing .env string while preserving
 * unrelated lines and comments.
 */
export function upsertEnvContent(
  existing: string,
  updates: Record<string, string>,
  removals?: Iterable<string>
): string {
  const lines = existing ? existing.split(/\r?\n/) : [];
  const remaining = new Map<string, string>(Object.entries(updates));
  const toRemove = new Set<string>(removals ?? []);
  const out: string[] = [];

  for (const line of lines) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (match) {
      const key = match[1];
      if (remaining.has(key)) {
        out.push(`${key}=${remaining.get(key)}`);
        remaining.delete(key);
        continue;
      }
      if (toRemove.has(key)) {
        continue;
      }
    }
    out.push(line);
  }

  // Trim trailing empty lines before appending new keys
  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop();
  }

  for (const [key, value] of remaining.entries()) {
    out.push(`${key}=${value}`);
  }

  return out.join('\n') + '\n';
}

/**
 * Initializes ~/.neuralbrain/ directories, mode file, and ~/.neuralbrain/.env.
 */
export function initializeBrainHome(options: InitializeBrainHomeOptions): InitializeBrainHomeResult {
  const brainHome = getBrainHomeDir(options.homeDir);
  const dataDir = getBrainDataDir(options.homeDir);
  const modelsDir = getDefaultModelCacheDir(options.homeDir);
  const qdrantDir = getDefaultQdrantDir(options.homeDir);
  const spoolDir = getDefaultSpoolDir(options.homeDir);
  const envPath = getBrainEnvPath(options.homeDir);
  const modePath = getModeFilePath(options.homeDir);

  for (const dir of [brainHome, dataDir, modelsDir, qdrantDir, spoolDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(modePath, `${options.mode}\n`, 'utf8');

  const existingRaw = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const parsed = existingRaw ? dotenv.parse(existingRaw) : {};
  const createdEnv = !fs.existsSync(envPath);

  const port = options.port || (parsed.PORT ? parseInt(parsed.PORT, 10) : 3737) || 3737;
  const apiKey = parsed.BRAIN_API_KEY?.trim() || crypto.randomBytes(32).toString('hex');
  const useHttps =
    options.https ?? (parsed.BRAIN_HTTPS?.trim() === '1' || parsed.BRAIN_HTTPS?.trim() === 'true');

  const updates: Record<string, string> = {
    PORT: String(port),
    HOST: parsed.HOST?.trim() || '127.0.0.1',
    BRAIN_HOME: brainHome,
    BRAIN_DATA_DIR: dataDir,
    BRAIN_QDRANT_DIR: qdrantDir,
    BRAIN_REQUIRE_API_KEY: parsed.BRAIN_REQUIRE_API_KEY?.trim() || '1',
    BRAIN_API_KEY: apiKey,
    BRAIN_AI: parsed.BRAIN_AI?.trim() || 'agent',
  };

  if (useHttps) {
    updates.BRAIN_HTTPS = '1';
    updates.BRAIN_API_URL = `https://127.0.0.1:${port}`;
    ensureLocalTlsCerts({ homeDir: options.homeDir });
  }

  if (options.gpu && options.mode === 'local-only') {
    throw new Error('--gpu requires --mode docker or --mode qdrant-docker (spawns the Docker Compose gpu profile).');
  }

  const removals: string[] = [];

  if (options.mode === 'local-only') {
    updates.BRAIN_EMBED = 'none';
  } else {
    const embedTier: InteractiveEmbedTier = options.embedTier ?? (options.gpu ? 'local-gpu' : 'local');
    const prevEmbedTier = (parsed.BRAIN_EMBED?.trim() || '').toLowerCase();
    const prevEmbedModel = (parsed.BRAIN_EMBED_MODEL?.trim() || '').toLowerCase();
    updates.BRAIN_EMBED = embedTier;
    if (embedTier === 'local' || embedTier === 'local-gpu') {
      updates.BRAIN_EMBED_MODEL = parsed.BRAIN_EMBED_MODEL?.trim() || 'nomic';
      updates.BRAIN_EMBED_DIM = parsed.BRAIN_EMBED_DIM?.trim() || '512';
    } else if (embedTier === 'remote') {
      if (prevEmbedTier !== 'remote' || prevEmbedModel === 'nomic' || prevEmbedModel === 'minilm') {
        removals.push('BRAIN_EMBED_MODEL', 'BRAIN_EMBED_DIM');
      }
      const ep = options.endpoint?.trim() || parsed.BRAIN_ENDPOINT?.trim();
      if (ep) {
        updates.BRAIN_ENDPOINT = ep.replace(/\/+$/, '');
      }
    } else if (embedTier === 'vendor') {
      const prevVendorRaw = (parsed.BRAIN_VENDOR?.trim() || '').toLowerCase();
      const prevVendor: RerankVendor = prevVendorRaw === 'openai' ? 'openai' : 'google';
      const vendor = options.vendor || prevVendor;
      if (
        prevEmbedTier !== 'vendor' ||
        prevVendor !== vendor ||
        prevEmbedModel === 'nomic' ||
        prevEmbedModel === 'minilm'
      ) {
        removals.push('BRAIN_EMBED_MODEL', 'BRAIN_EMBED_DIM');
      }
      updates.BRAIN_VENDOR = vendor;
      const keyVal = options.vendorApiKey?.trim();
      if (keyVal) {
        const keyEnv = vendor === 'openai' ? 'OPENAI_API_KEY' : 'GOOGLE_API_KEY';
        updates[keyEnv] = keyVal;
      }
    }
    if (options.mode === 'qdrant-docker') {
      updates.QDRANT_URL = parsed.QDRANT_URL?.trim() || 'http://127.0.0.1:6333';
    }
  }

  const nextContent = createdEnv
    ? [
        '# neuralbrain user configuration (~/.neuralbrain/.env)',
        upsertEnvContent('', updates, removals).trimEnd(),
        '',
      ].join('\n')
    : upsertEnvContent(existingRaw, updates, removals);

  fs.writeFileSync(envPath, nextContent, { mode: 0o600, encoding: 'utf8' });

  return {
    brainHome,
    dataDir,
    qdrantDir,
    envPath,
    modePath,
    apiKey,
    port,
    https: useHttps,
    createdEnv,
  };
}

/**
 * Initializes a lightweight client-only ~/.neuralbrain/ setup (no local DB,
 * Qdrant, or daemon). Resolves BRAIN_API_URL / BRAIN_API_KEY from explicit
 * options, existing .env files, or defaults (http://127.0.0.1:3737).
 */
export function initializeAgentClientHome(
  options: InitializeAgentClientHomeOptions = {}
): InitializeAgentClientHomeResult {
  const brainHome = getBrainHomeDir(options.homeDir);
  const spoolDir = getDefaultSpoolDir(options.homeDir);
  const envPath = getBrainEnvPath(options.homeDir);
  const modePath = getModeFilePath(options.homeDir);
  const packageRoot = options.packageRoot ?? getPackageRoot();
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();

  for (const dir of [brainHome, spoolDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(modePath, 'agents-only\n', 'utf8');

  const createdEnv = !fs.existsSync(envPath);
  const existingRaw = createdEnv ? '' : fs.readFileSync(envPath, 'utf8');
  const parsed = existingRaw ? dotenv.parse(existingRaw) : {};

  const resolvedUrl = (
    options.apiUrl?.trim() ||
    parsed.BRAIN_API_URL?.trim() ||
    resolveApiUrl({}, packageRoot, cwd, homeDir)
  ).replace(/\/+$/, '');

  const resolvedKey =
    options.apiKey?.trim() ||
    parsed.BRAIN_API_KEY?.trim() ||
    resolveApiKey({}, packageRoot, cwd, homeDir) ||
    undefined;

  const updates: Record<string, string> = {
    BRAIN_API_URL: resolvedUrl,
  };
  if (resolvedKey) {
    updates.BRAIN_API_KEY = resolvedKey;
  }

  const nextContent = createdEnv
    ? [
        '# neuralbrain agent client configuration (~/.neuralbrain/.env)',
        upsertEnvContent('', updates).trimEnd(),
        '',
      ].join('\n')
    : upsertEnvContent(existingRaw, updates);

  fs.writeFileSync(envPath, nextContent, { mode: 0o600, encoding: 'utf8' });

  return {
    brainHome,
    envPath,
    modePath,
    apiUrl: resolvedUrl,
    apiKey: resolvedKey,
    createdEnv,
  };
}

export function parseInstallArgs(argv: string[]): InstallCliOptions {
  const opts: InstallCliOptions = { yes: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--yes' || arg === '-y') {
      opts.yes = true;
    } else if (arg === '--agents-only') {
      opts.agentsOnly = true;
    } else if (arg === '--api-url' || arg.startsWith('--api-url=')) {
      const val = arg.startsWith('--api-url=') ? arg.slice('--api-url='.length) : argv[++i];
      if (!val || val.startsWith('--')) {
        throw new Error('Missing value for --api-url');
      }
      if (!/^https?:\/\//i.test(val.trim())) {
        throw new Error(`Invalid --api-url '${val}': must start with http:// or https://`);
      }
      opts.apiUrl = val.trim().replace(/\/+$/, '');
    } else if (arg === '--api-key' || arg.startsWith('--api-key=')) {
      const val = arg.startsWith('--api-key=') ? arg.slice('--api-key='.length) : argv[++i];
      if (!val || val.startsWith('--')) {
        throw new Error('Missing value for --api-key');
      }
      opts.apiKey = val.trim();
    } else if (arg === '--mode') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) {
        throw new Error('Missing value for --mode. Expected: docker | qdrant-docker | local-only');
      }
      if (val === 'docker' || val === 'qdrant-docker' || val === 'local-only') {
        opts.mode = val;
      } else {
        throw new Error(`Invalid --mode '${val}'. Expected: docker | qdrant-docker | local-only`);
      }
    } else if (arg === '--no-global') {
      opts.global = false;
    } else if (arg === '--global') {
      opts.global = true;
    } else if (arg === '--no-agents') {
      opts.agents = false;
    } else if (arg === '--agents') {
      opts.agents = true;
    } else if (arg === '--port') {
      const rawPort = argv[++i];
      if (!rawPort || rawPort.startsWith('--')) {
        throw new Error('Missing value for --port');
      }
      const p = parseInt(rawPort, 10);
      if (Number.isNaN(p) || p <= 0) {
        throw new Error(`Invalid --port value`);
      }
      opts.port = p;
    } else if (arg === '--https') {
      opts.https = true;
    } else if (arg === '--gpu') {
      opts.gpu = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function runCompose(
  args: string[],
  envPath: string,
  packageRoot: string,
  extraComposeFiles: string[] = []
): number {
  const composeFile = path.join(packageRoot, 'docker-compose.yml');
  const fileFlags = [composeFile, ...extraComposeFiles].flatMap((file) => ['-f', file]);
  const version = process.env.NEURALBRAIN_VERSION || readPackageVersion(packageRoot) || '0.3.2';
  const res = spawnSync(
    'docker',
    ['compose', '-p', COMPOSE_PROJECT_NAME, ...fileFlags, '--env-file', envPath, ...args],
    {
      cwd: packageRoot,
      stdio: 'inherit',
      env: { ...process.env, HOME: os.homedir(), NEURALBRAIN_VERSION: version },
    }
  );
  return res.status ?? 1;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function startHostDaemon(packageRoot: string, envPath: string): number {
  const pidFile = getPidFilePath();
  if (fs.existsSync(pidFile)) {
    const existingPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    if (!Number.isNaN(existingPid) && isPidAlive(existingPid)) {
      console.log(`  Brain daemon already running (pid ${existingPid})`);
      return existingPid;
    }
  }

  const logPath = getLogFilePath();
  const out = fs.openSync(logPath, 'a', 0o600);
  try {
    fs.chmodSync(logPath, 0o600);
  } catch {
    // ignore chmod errors on unsupported platforms
  }
  const entryJs = path.join(packageRoot, 'dist', 'index.js');

  const parsedEnv = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
  const child = spawn(process.execPath, [entryJs], {
    cwd: getBrainHomeDir(),
    detached: true,
    stdio: ['ignore', out, out],
    env: {
      ...parsedEnv,
      ...process.env,
      NODE_ENV: process.env.NODE_ENV || parsedEnv.NODE_ENV || 'production',
    },
  });

  child.unref();
  if (child.pid) {
    fs.writeFileSync(pidFile, `${child.pid}\n`, { encoding: 'utf8', mode: 0o600 });
  }
  return child.pid ?? 0;
}

function stopHostDaemon(): boolean {
  const pidFile = getPidFilePath();
  if (!fs.existsSync(pidFile)) return false;

  const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  if (Number.isNaN(pid) || pid <= 0) {
    fs.rmSync(pidFile, { force: true });
    return false;
  }

  try {
    process.kill(pid, 'SIGTERM');
    fs.rmSync(pidFile, { force: true });
    return true;
  } catch (err: any) {
    if (err?.code === 'ESRCH') {
      fs.rmSync(pidFile, { force: true });
    }
    return false;
  }
}

export function isHttpsEnabled(): boolean {
  return (
    process.env.BRAIN_HTTPS === '1' ||
    process.env.BRAIN_HTTPS === 'true' ||
    Boolean(process.env.BRAIN_TLS_CERT && process.env.BRAIN_TLS_KEY)
  );
}

export async function checkHealth(
  port: number,
  useHttps: boolean,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: boolean; status: number } | null> {
  if (!useHttps) {
    try {
      const res = await fetchFn(`http://127.0.0.1:${port}/health`);
      return { ok: res.ok, status: res.status };
    } catch {
      return null;
    }
  }

  const certPath =
    process.env.BRAIN_TLS_CERT?.trim() || path.join(getDefaultCertsDir(), 'server.crt');
  const ca = fs.existsSync(certPath) ? fs.readFileSync(certPath) : undefined;

  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/health',
        method: 'GET',
        ca,
        timeout: 3000,
      },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, status });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => {
      resolve(null);
    });
    req.end();
  });
}

async function waitForHealth(
  port: number,
  timeoutMs = 45000,
  useHttps = isHttpsEnabled()
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await checkHealth(port, useHttps);
    if (res?.ok) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function promptMode(rl: readline.Interface): Promise<RuntimeMode | 'agents-only'> {
  console.log('\nChoose how to run neuralbrain:');
  console.log('  1) Full Docker stack (Brain + Qdrant in Docker)');
  console.log('  2) Qdrant in Docker + Brain on host (Node.js)');
  console.log('  3) Brain only on host, no Qdrant (SQLite + BM25, 0 MB vector RAM)');
  console.log('  4) Agents only (connect to a remote or WSL Brain — no local DB or Docker)');

  while (true) {
    const answer = (await rl.question('\nSelect mode [1/2/3/4] (default: 1): ')).trim();
    if (!answer || answer === '1') return 'docker';
    if (answer === '2') return 'qdrant-docker';
    if (answer === '3') return 'local-only';
    if (answer === '4') return 'agents-only';
    console.log('Please enter 1, 2, 3, or 4.');
  }
}

async function promptYesNo(rl: readline.Interface, question: string, defaultYes = true): Promise<boolean> {
  const suffix = defaultYes ? '[Y/n]' : '[y/N]';
  const answer = (await rl.question(`${question} ${suffix}: `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

async function promptEmbedTier(rl: readline.Interface): Promise<InteractiveEmbedTier> {
  console.log('\nChoose embedding & search reranker tier (BRAIN_EMBED):');
  console.log(`  1) local      — In-process CPU ONNX (nomic + ${LOCAL_RERANK_MODEL_ID} reranker)`);
  console.log(`  2) local-gpu  — Local NVIDIA GPU container (nomic + ${REMOTE_RERANK_MODEL_ID} reranker)`);
  console.log(`  3) remote     — Remote/LAN OpenAI-compatible + /rerank endpoint`);
  console.log('  4) vendor     — Cloud API (OpenAI or Google, 0 MB local model RAM)');

  while (true) {
    const answer = (await rl.question('\nSelect embedder tier [1/2/3/4] (default: 1): ')).trim().toLowerCase();
    if (!answer || answer === '1' || answer === 'local') return 'local';
    if (answer === '2' || answer === 'local-gpu') return 'local-gpu';
    if (answer === '3' || answer === 'remote') return 'remote';
    if (answer === '4' || answer === 'vendor') return 'vendor';
    console.log('Please enter 1, 2, 3, or 4.');
  }
}

async function promptEmbedVendor(rl: readline.Interface): Promise<RerankVendor> {
  console.log('\nChoose cloud vendor for embeddings & reranking (BRAIN_VENDOR):');
  console.log(`  1) openai — text-embedding-3-small + ${VENDOR_RERANK_MODELS.openai} reranker`);
  console.log(`  2) google — gemini-embedding-001 + ${VENDOR_RERANK_MODELS.google} reranker`);

  while (true) {
    const answer = (await rl.question('\nSelect vendor [1/2] (default: 1): ')).trim().toLowerCase();
    if (!answer || answer === '1' || answer === 'openai') return 'openai';
    if (answer === '2' || answer === 'google') return 'google';
    console.log('Please enter 1 (openai) or 2 (google).');
  }
}

function isLocalGpuEmbed(parsedEnv: Record<string, string>): boolean {
  return (parsedEnv.BRAIN_EMBED || '').toLowerCase().trim() === 'local-gpu';
}

/**
 * True when the brain runs on this host (not inside the docker image) with the
 * in-process `local` embedder, the only setup that needs the optional
 * @huggingface/transformers dependency on the host. BRAIN_EMBED defaults to
 * `local` when unset.
 */
export function hostNeedsLocalEmbedder(mode: ConfiguredMode, parsedEnv: Record<string, string>): boolean {
  if (mode === 'docker' || mode === 'agents-only') return false;
  const tier = (parsedEnv.BRAIN_EMBED || 'local').toLowerCase().trim();
  return tier === 'local';
}

export interface EnsureLocalEmbedderResult {
  ok: boolean;
  /** True when it was missing and has just been installed. */
  installed: boolean;
  error?: string;
}

/**
 * Checked in a child process: Node caches module lookups for the life of a
 * process, so an in-process require.resolve() keeps failing after the package
 * has just been installed.
 */
function canResolve(id: string, packageRoot: string): boolean {
  const res = spawnSync(
    process.execPath,
    ['-e', `require.resolve(${JSON.stringify(id)}, { paths: [${JSON.stringify(packageRoot)}] })`],
    { stdio: 'ignore' }
  );
  return res.status === 0;
}

/**
 * Makes sure the optional local embedder is installed in packageRoot,
 * installing it if npm dropped it.
 *
 * npm drops it during `npm install -g neuralbrain` on Linux x64, where
 * onnxruntime-node@1.20.1's install script tries to download a CUDA 11 build
 * that no longer exists. Here we control the environment, so that download is
 * skipped (onnxruntime-node ships its CPU binaries in the package).
 */
export function ensureLocalEmbedder(
  packageRoot: string,
  run: SpawnFn = spawnSync as unknown as SpawnFn,
  resolves: (id: string, root: string) => boolean = canResolve
): EnsureLocalEmbedderResult {
  const id = '@huggingface/transformers';
  if (resolves(id, packageRoot)) return { ok: true, installed: false };

  let spec = id;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    const version = pkg?.optionalDependencies?.[id] || pkg?.dependencies?.[id];
    if (typeof version === 'string' && version) spec = `${id}@${version}`;
  } catch {
    // fall back to the unversioned spec
  }

  const res = run('npm', ['install', spec, '--no-save', '--no-audit', '--no-fund'], {
    cwd: packageRoot,
    stdio: 'inherit',
    env: { ...process.env, ONNXRUNTIME_NODE_INSTALL_CUDA: 'skip' },
  });
  if (res.status !== 0) {
    return { ok: false, installed: false, error: `\`npm install ${spec}\` failed in ${packageRoot}` };
  }
  if (!resolves(id, packageRoot)) {
    return { ok: false, installed: false, error: `${id} is still not resolvable from ${packageRoot}` };
  }
  return { ok: true, installed: true };
}

function startForMode(mode: RuntimeMode, envPath: string, packageRoot: string): void {
  const parsedEnv = fs.existsSync(envPath) ? dotenv.parse(fs.readFileSync(envPath, 'utf8')) : {};
  if (hostNeedsLocalEmbedder(mode, parsedEnv)) {
    const embedder = ensureLocalEmbedder(packageRoot);
    if (embedder.installed) {
      console.log('  Installed the local embedder (@huggingface/transformers).');
    } else if (!embedder.ok) {
      console.warn(
        `  Warning: the local embedder is not installed (${embedder.error}). ` +
          'The brain will start, but embedding stays queued until it is installed ' +
          '(re-run `neuralbrain start`) or BRAIN_EMBED is changed to none, remote, vendor or local-gpu.'
      );
    }
  }
  const useGpuProfile = isLocalGpuEmbed(parsedEnv);
  if (parsedEnv.BRAIN_HTTPS === '1' || parsedEnv.BRAIN_HTTPS === 'true') {
    ensureLocalTlsCerts({
      certPath: parsedEnv.BRAIN_TLS_CERT,
      keyPath: parsedEnv.BRAIN_TLS_KEY,
    });
  }

  if (mode === 'docker') {
    if (!hasDockerCompose()) {
      throw new Error('Docker Compose is required for mode "docker" but was not found.');
    }
    const composeArgs = useGpuProfile ? ['--profile', 'gpu', 'up', '-d', '--build'] : ['up', '-d', '--build'];
    const code = runCompose(composeArgs, envPath, packageRoot);
    if (code !== 0) {
      throw new Error(`docker compose up failed with exit code ${code}`);
    }
  } else if (mode === 'qdrant-docker') {
    if (!hasDockerCompose()) {
      throw new Error('Docker Compose is required for mode "qdrant-docker" but was not found.');
    }
    const qdrantPortFile = path.join(packageRoot, 'docker-compose.qdrant-port.yml');
    const composeArgs = useGpuProfile
      ? ['--profile', 'gpu', 'up', '-d', 'qdrant', 'embedder-gpu']
      : ['up', '-d', 'qdrant'];
    const code = runCompose(composeArgs, envPath, packageRoot, [qdrantPortFile]);
    if (code !== 0) {
      throw new Error(`docker compose up ${useGpuProfile ? 'qdrant embedder-gpu' : 'qdrant'} failed with exit code ${code}`);
    }
    const pid = startHostDaemon(packageRoot, envPath);
    console.log(`  Brain daemon started (pid ${pid})`);
  } else {
    if (useGpuProfile && !parsedEnv.BRAIN_GPU_ENDPOINT?.trim()) {
      console.warn(
        '  Warning: BRAIN_EMBED=local-gpu in local-only mode does not start Docker. Set BRAIN_GPU_ENDPOINT or use --mode docker | qdrant-docker.'
      );
    }
    const pid = startHostDaemon(packageRoot, envPath);
    console.log(`  Brain daemon started (pid ${pid})`);
  }
}

type SpawnFn = (
  command: string,
  args: string[],
  options: { cwd?: string; encoding?: 'utf8'; stdio?: 'inherit' | 'pipe'; env?: NodeJS.ProcessEnv }
) => { status: number | null; stdout?: string | Buffer | null };

export interface GlobalInstallResult {
  ok: boolean;
  /** Root of the installed copy (inside `npm root -g`), or null when the install failed. */
  installedRoot: string | null;
  /** True when this CLI is already running from an installed copy, so nothing was reinstalled. */
  alreadyInstalled: boolean;
  error?: string;
}

/**
 * Installs neuralbrain globally as a real copy, not a link.
 *
 * `npm install -g .` on a folder creates a symlink back to that folder (the same
 * as `npm link`), so the CLI, the host daemon and the docker build would keep
 * running out of the checkout, and moving or deleting it would break the install.
 * Packing first and installing the tarball copies the package into npm's global
 * root, exactly as a registry install would.
 */
/**
 * True when packageRoot is inside npm's npx cache (`~/.npm/_npx/<hash>/...`).
 * npm may delete that cache at any time, so it is never a lasting install.
 */
export function isNpxCacheCopy(packageRoot: string): boolean {
  let real: string;
  try {
    real = fs.realpathSync(packageRoot);
  } catch {
    real = path.resolve(packageRoot);
  }
  return real.split(path.sep).includes('_npx');
}

/**
 * True when packageRoot is a real installed copy (it sits directly inside a
 * node_modules folder once symlinks are resolved). A linked checkout resolves
 * back to the checkout, so it is not an installed copy. A copy in the npx cache
 * is not one either: the daemon and the docker build must not run from a cache
 * that npm may clear.
 */
export function isInstalledCopy(packageRoot: string): boolean {
  let real: string;
  try {
    real = fs.realpathSync(packageRoot);
  } catch {
    return false;
  }
  if (isNpxCacheCopy(real)) return false;
  return path.basename(path.dirname(real)) === 'node_modules';
}

export function getCliVersion(packageRoot: string = getPackageRoot()): string {
  return readPackageVersion(packageRoot) ?? 'unknown';
}

export function formatCliVersion(packageRoot: string = getPackageRoot()): string {
  return formatVersionSummary(getInstallInfo(packageRoot));
}

/**
 * Finds the globally installed copy on disk.
 *
 * `npm root -g` alone is not trusted: npm masks anything that looks like a
 * UUID in its output (legacy npm tokens were UUIDs), so a global folder whose
 * path contains one is printed with `***` and points nowhere. Candidates, first
 * existing one wins: npm's answer (unless masked), the configured global
 * prefix, then the folder next to the running node binary (nvm and standard
 * installs).
 */
export function locateInstalledCopy(
  reportedRoot: string,
  exists: (p: string) => boolean = fs.existsSync
): string | null {
  const roots: string[] = [];
  if (reportedRoot && !reportedRoot.includes('***')) roots.push(reportedRoot);
  const prefix = process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX;
  if (prefix) {
    roots.push(process.platform === 'win32' ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules'));
  }
  const binDir = path.dirname(process.execPath);
  roots.push(
    process.platform === 'win32' ? path.join(binDir, 'node_modules') : path.join(path.dirname(binDir), 'lib', 'node_modules')
  );
  for (const root of roots) {
    const candidate = path.join(root, 'neuralbrain');
    if (exists(path.join(candidate, 'package.json'))) return candidate;
  }
  return null;
}

export function installGlobalPackage(
  packageRoot: string,
  run: SpawnFn = spawnSync as unknown as SpawnFn
): GlobalInstallResult {
  if (isInstalledCopy(packageRoot)) {
    return { ok: true, installedRoot: packageRoot, alreadyInstalled: true };
  }

  const rootRes = run('npm', ['root', '-g'], { encoding: 'utf8', stdio: 'pipe' });
  const reportedRoot = rootRes.status === 0 ? String(rootRes.stdout || '').trim() : '';
  // The real location is confirmed on disk after installing (see locateInstalledCopy).
  const located = (): GlobalInstallResult => {
    const root = locateInstalledCopy(reportedRoot);
    return root
      ? { ok: true, installedRoot: root, alreadyInstalled: false }
      : {
          ok: false,
          installedRoot: null,
          alreadyInstalled: false,
          error: 'installed, but could not find the global copy (check `npm root -g`)',
        };
  };
  // onnxruntime-node's script only fetches the CUDA add-on, which the host never
  // uses; with CUDA present it can 404 and fail the whole install. Skip it in
  // case npm runs the script anyway (npm 10 and older run every script).
  const installOptions: Parameters<SpawnFn>[2] = { stdio: 'inherit', env: { ...process.env, ONNXRUNTIME_NODE_INSTALL_CUDA: 'skip' } };

  // From `npx neuralbrain`: the npx cache copy has no dev dependencies, so
  // `npm pack` (whose prepack runs tsc) would fail there. Install the same
  // version from the registry instead.
  if (isNpxCacheCopy(packageRoot)) {
    const version = readPackageVersion(packageRoot);
    if (!version) {
      return { ok: false, installedRoot: null, alreadyInstalled: false, error: 'could not read package version' };
    }
    const installRes = run('npm', ['install', '-g', `neuralbrain@${version}`, '--no-audit', '--no-fund'], installOptions);
    if (installRes.status !== 0) {
      return { ok: false, installedRoot: null, alreadyInstalled: false, error: '`npm install -g` failed' };
    }
    return located();
  }

  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neuralbrain-pack-'));
  try {
    const packRes = run('npm', ['pack', '--json', '--pack-destination', packDir], {
      cwd: packageRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    if (packRes.status !== 0) {
      return { ok: false, installedRoot: null, alreadyInstalled: false, error: '`npm pack` failed' };
    }
    let filename: string | undefined;
    try {
      // `npm pack --json` prints lifecycle output (e.g. the prepack build) before the JSON array.
      const out = String(packRes.stdout || '');
      const parsed = JSON.parse(out.slice(out.indexOf('[')));
      filename = parsed?.[0]?.filename;
    } catch {
      filename = undefined;
    }
    if (!filename) {
      return { ok: false, installedRoot: null, alreadyInstalled: false, error: 'could not read `npm pack` output' };
    }

    const tarball = path.join(packDir, path.basename(filename));
    // No dependency needs its install script: SQLite is built into Node, and sharp
    // and onnxruntime-node ship prebuilt binaries. npm 11+ skips those scripts by
    // default and says so; that is expected.
    const installRes = run('npm', ['install', '-g', tarball, '--no-audit', '--no-fund'], installOptions);
    if (installRes.status !== 0) {
      return { ok: false, installedRoot: null, alreadyInstalled: false, error: '`npm install -g` failed' };
    }
    return located();
  } finally {
    fs.rmSync(packDir, { recursive: true, force: true });
  }
}

async function cmdInstall(argv: string[]): Promise<void> {
  const opts = parseInstallArgs(argv);
  const packageRoot = getPackageRoot();
  const isInteractive = !opts.yes && process.stdin.isTTY;

  let agentsOnly = Boolean(opts.agentsOnly);
  let mode: RuntimeMode = opts.mode || 'docker';
  let installGlobal = opts.global ?? true;
  let installAgents = opts.agents ?? true;
  let clientApiUrl = opts.apiUrl;
  let clientApiKey = opts.apiKey;
  let embedTier: InteractiveEmbedTier | undefined = opts.gpu ? 'local-gpu' : undefined;
  let embedEndpoint: string | undefined;
  let embedVendor: RerankVendor | undefined;
  let embedVendorApiKey: string | undefined;

  if (isInteractive) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!agentsOnly && !opts.mode) {
        const picked = await promptMode(rl);
        if (picked === 'agents-only') {
          agentsOnly = true;
        } else {
          mode = picked;
        }
      }

      if (agentsOnly) {
        const defaultUrl = resolveApiUrl({}, packageRoot, process.cwd(), os.homedir()).replace(/\/+$/, '');
        const existingKey = resolveApiKey({}, packageRoot, process.cwd(), os.homedir());
        if (!clientApiUrl) {
          const urlAnswer = (await rl.question(`\nBrain API URL [${defaultUrl}]: `)).trim();
          clientApiUrl = (urlAnswer || defaultUrl).replace(/\/+$/, '');
        }
        if (!clientApiKey) {
          const keyPrompt = existingKey
            ? 'Brain API key [keep existing from .env]: '
            : 'Brain API key (optional, press Enter to skip): ';
          const keyAnswer = (await rl.question(keyPrompt)).trim();
          if (keyAnswer) clientApiKey = keyAnswer;
        }
      } else {
        if ((mode === 'docker' || mode === 'qdrant-docker') && !opts.gpu) {
          embedTier = await promptEmbedTier(rl);
          if (embedTier === 'remote') {
            const defaultEndpoint = process.env.BRAIN_ENDPOINT?.trim() || 'http://localhost:7997';
            const epAnswer = (await rl.question(`\nRemote endpoint URL (BRAIN_ENDPOINT) [${defaultEndpoint}]: `)).trim();
            embedEndpoint = (epAnswer || defaultEndpoint).replace(/\/+$/, '');
            console.log(
              `\n  Note: For cross-encoder search reranking on your remote endpoint, load this secondary model:\n` +
                `    ${REMOTE_RERANK_MODEL_ID}\n` +
                `  alongside your embedding model so ${embedEndpoint}/rerank is served (e.g. Infinity: --model-id ${REMOTE_RERANK_MODEL_ID}).`
            );
          } else if (embedTier === 'vendor') {
            embedVendor = await promptEmbedVendor(rl);
            const keyEnv = embedVendor === 'openai' ? 'OPENAI_API_KEY' : 'GOOGLE_API_KEY';
            const existingKey = process.env[keyEnv]?.trim();
            const keyPrompt = existingKey
              ? `${keyEnv} [keep existing from environment]: `
              : `${keyEnv} (press Enter to configure later in .env): `;
            const keyAnswer = (await rl.question(keyPrompt)).trim();
            if (keyAnswer) {
              embedVendorApiKey = keyAnswer;
            }
            console.log(
              `\n  Note: Search reranking will use the pinned fast ${embedVendor} model (${VENDOR_RERANK_MODELS[embedVendor]}) with structured JSON scoring.`
            );
          }
        }
        if (opts.global === undefined) {
          installGlobal = await promptYesNo(
            rl,
            '\nInstall `neuralbrain` globally so it works in any shell?',
            true
          );
        }
        if (opts.agents === undefined) {
          installAgents = await promptYesNo(
            rl,
            'Configure coding agents (Antigravity, Claude Code, Cursor)?',
            true
          );
        }
      }
    } finally {
      rl.close();
    }
  }

  if (agentsOnly) {
    console.log(`\nConfiguring neuralbrain agent client in ${getBrainHomeDir()}...`);
    const clientInit = initializeAgentClientHome({
      apiUrl: clientApiUrl,
      apiKey: clientApiKey,
      packageRoot,
    });
    console.log(`  Config: ${clientInit.envPath}${clientInit.createdEnv ? ' (created)' : ' (updated)'}`);
    console.log(`  API:    ${clientInit.apiUrl}`);

    console.log('\nInstalling `neuralbrain` globally...');
    let runtimeRoot = packageRoot;
    const res = installGlobalPackage(packageRoot);
    if (res.ok && res.installedRoot) {
      runtimeRoot = res.installedRoot;
      console.log(
        res.alreadyInstalled
          ? `  Already running from the installed copy at ${res.installedRoot}`
          : `  Installed to ${res.installedRoot}`
      );
    } else {
      console.warn(
        `  Warning: global install failed (${res.error}). You may need to fix npm permissions. Using ${packageRoot} for now.`
      );
    }

    console.log('\nConfiguring coding agents...');
    const report = installAgentIntegration({
      homeDir: os.homedir(),
      brainRepoDir: runtimeRoot,
      apiUrl: clientInit.apiUrl,
      apiKey: clientInit.apiKey,
    });
    console.log(`  Configured targets: ${report.configuredTargets.join(', ') || 'none'}`);

    let healthLabel = 'unreachable';
    try {
      const tlsFetch = createLocalTlsFetch();
      const healthRes = await tlsFetch(`${clientInit.apiUrl}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      healthLabel = healthRes.ok ? `healthy (${healthRes.status})` : `unhealthy (${healthRes.status})`;
    } catch {
      healthLabel = 'unreachable (ensure the remote Brain service is running)';
    }

    console.log('\n┌──────────────────────────────────────────────────────────────┐');
    console.log('│  neuralbrain agent client ready                              │');
    console.log(`│  Home       ${clientInit.brainHome.padEnd(48)} │`);
    console.log(`│  Mode       ${'agents-only (remote client)'.padEnd(48)} │`);
    console.log(`│  REST API   ${clientInit.apiUrl.padEnd(48)} │`);
    console.log(`│  Health     ${healthLabel.slice(0, 48).padEnd(48)} │`);
    console.log('└──────────────────────────────────────────────────────────────┘\n');
    return;
  }

  console.log(`\nInitializing ${getBrainHomeDir()} (mode: ${mode})...`);
  const init = initializeBrainHome({
    mode,
    port: opts.port,
    https: opts.https,
    gpu: opts.gpu,
    embedTier,
    endpoint: embedEndpoint,
    vendor: embedVendor,
    vendorApiKey: embedVendorApiKey,
  });
  const protocol = init.https ? 'https' : 'http';
  console.log(`  Config: ${init.envPath}${init.createdEnv ? ' (created)' : ' (updated)'}`);

  // Install the global copy first, so the daemon and the docker build run from
  // it rather than from this checkout.
  let runtimeRoot = packageRoot;
  if (installGlobal) {
    console.log('\nInstalling `neuralbrain` globally...');
    const res = installGlobalPackage(packageRoot);
    if (res.ok && res.installedRoot) {
      runtimeRoot = res.installedRoot;
      console.log(
        res.alreadyInstalled
          ? `  Already running from the installed copy at ${res.installedRoot}`
          : `  Installed to ${res.installedRoot}`
      );
      if (!res.alreadyInstalled) {
        console.log(
          '  (If npm listed skipped install scripts for onnxruntime-node, sharp or protobufjs above, that is expected: they are not needed.)'
        );
      }
    } else {
      console.warn(
        `  Warning: global install failed (${res.error}). You may need to fix npm permissions. Running from ${packageRoot} for now.`
      );
    }
  }

  console.log('\nStarting neuralbrain...');
  startForMode(mode, init.envPath, runtimeRoot);

  process.stdout.write(`  Waiting for ${protocol}://127.0.0.1:${init.port}/health...`);
  const healthy = await waitForHealth(init.port, mode === 'docker' ? 90000 : 30000, init.https);
  console.log(healthy ? ' ready!' : ' timed out (check `neuralbrain logs` or `neuralbrain status`).');

  if (installAgents) {
    console.log('\nConfiguring coding agents...');
    const report = installAgentIntegration({
      homeDir: os.homedir(),
      brainRepoDir: runtimeRoot,
    });
    console.log(`  Configured targets: ${report.configuredTargets.join(', ') || 'none'}`);
  }

  console.log('\n┌──────────────────────────────────────────────────────────────┐');
  console.log('│  neuralbrain ready                                           │');
  console.log(`│  Home       ${init.brainHome.padEnd(48)} │`);
  console.log(`│  Mode       ${mode.padEnd(48)} │`);
  console.log(`│  REST API   ${`${protocol}://127.0.0.1:${init.port}`.padEnd(48)} │`);
  console.log(`│  Dashboard  ${`${protocol}://127.0.0.1:${init.port}/dashboard`.padEnd(48)} │`);
  console.log('├──────────────────────────────────────────────────────────────┤');
  console.log('│  Commands: neuralbrain status | stop | start | logs | doctor │');
  console.log('└──────────────────────────────────────────────────────────────┘\n');
}

async function cmdStart(): Promise<void> {
  loadBrainEnv();
  const packageRoot = getPackageRoot();
  const mode = readRuntimeMode() || 'local-only';
  if (mode === 'agents-only') {
    const apiUrl = resolveApiUrl({}, packageRoot, process.cwd(), os.homedir()).replace(/\/+$/, '');
    console.log(
      `Configured in agents-only mode (remote client: ${apiUrl}). Start the Brain service on the host machine, or run \`neuralbrain install\` to switch modes.`
    );
    return;
  }
  const envPath = getBrainEnvPath();
  if (!fs.existsSync(envPath)) {
    throw new Error(`Not initialized. Run \`neuralbrain install\` first (missing ${envPath}).`);
  }
  const port = parseInt(process.env.PORT || '3737', 10);
  const useHttps = isHttpsEnabled();
  const protocol = useHttps ? 'https' : 'http';
  console.log(`Starting neuralbrain (mode: ${mode})...`);
  startForMode(mode, envPath, packageRoot);
  // Docker mode builds the image first (`up --build`), so give it the same
  // headroom install does.
  const healthy = await waitForHealth(port, mode === 'docker' ? 90000 : 30000, useHttps);
  console.log(healthy ? `Ready at ${protocol}://127.0.0.1:${port}` : 'Started, waiting for health check...');
}

/**
 * Whether this BRAIN_HOME's mode runs Docker Compose, and so whether `stop`
 * may touch it. The compose project name is fixed ("neuralbrain"), so stopping
 * compose from a `local-only` home would stop some other install's containers.
 * Only modes that start compose stop it; an unknown mode stops nothing in Docker.
 */
export function modeUsesCompose(mode: ConfiguredMode | null): boolean {
  return mode === 'docker' || mode === 'qdrant-docker';
}

function cmdStop(): void {
  const mode = readRuntimeMode();
  if (mode === 'agents-only') {
    console.log('Configured in agents-only mode (remote client). No local Brain service is managed here.');
    return;
  }
  const packageRoot = getPackageRoot();
  const envPath = getBrainEnvPath();
  const stoppedHost = stopHostDaemon();
  if (stoppedHost) {
    console.log('Stopped host Brain daemon.');
  }
  if (fs.existsSync(envPath) && modeUsesCompose(mode) && hasDockerCompose()) {
    const extraFiles =
      mode === 'qdrant-docker' ? [path.join(packageRoot, 'docker-compose.qdrant-port.yml')] : [];
    runCompose(['--profile', 'gpu', 'stop'], envPath, packageRoot, extraFiles);
  }
  if (!stoppedHost && !fs.existsSync(envPath)) {
    console.log('Nothing running.');
  }
}

/**
 * Polls `isUp` until it reports false (the old service has let go of its port)
 * or `timeoutMs` passes. Returns true once the service is down.
 *
 * `stop` returns as soon as SIGTERM is sent to a host daemon, which then takes
 * a moment to drain and exit. Starting before it has gone would either fail on
 * the port or, worse, let the new start's health wait be answered by the old
 * process.
 */
export async function waitForShutdown(
  isUp: () => Promise<boolean>,
  timeoutMs = 15000,
  intervalMs = 250
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (!(await isUp())) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function cmdRestart(): Promise<void> {
  loadBrainEnv();
  if (readRuntimeMode() === 'agents-only') {
    const apiUrl = resolveApiUrl({}, getPackageRoot(), process.cwd(), os.homedir()).replace(/\/+$/, '');
    console.log(
      `Configured in agents-only mode (remote client: ${apiUrl}). Restart the Brain service on the host machine, or run \`neuralbrain install\` to switch modes.`
    );
    return;
  }
  const envPath = getBrainEnvPath();
  if (!fs.existsSync(envPath)) {
    throw new Error(`Not initialized. Run \`neuralbrain install\` first (missing ${envPath}).`);
  }
  const port = parseInt(process.env.PORT || '3737', 10);
  const useHttps = isHttpsEnabled();

  console.log('Stopping neuralbrain...');
  cmdStop();

  const down = await waitForShutdown(async () => (await checkHealth(port, useHttps)) !== null);
  if (!down) {
    throw new Error(
      `Something is still answering on port ${port} after stopping. ` +
        'Not starting a second copy; check `neuralbrain status`.'
    );
  }

  await cmdStart();
}

export interface StatusOptions {
  homeDir?: string;
  brainRepoDir?: string;
  apiUrl?: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
  mode?: ConfiguredMode | 'unconfigured';
}

export async function cmdStatus(options: StatusOptions = {}): Promise<void> {
  loadBrainEnv(options.homeDir ? { homeDir: options.homeDir } : undefined);
  const homeDir = options.homeDir ?? os.homedir();
  const brainRepoDir = options.brainRepoDir ?? getPackageRoot();
  const brainHome = getBrainHomeDir(options.homeDir);
  const mode = options.mode ?? readRuntimeMode(options.homeDir) ?? 'unconfigured';

  const agentReport = inspectAgentIntegrations({
    homeDir,
    brainRepoDir,
    apiUrl: options.apiUrl,
    apiKey: options.apiKey,
  });
  const agentsLine = formatAgentsSummaryLine(agentReport);

  if (mode === 'agents-only') {
    const apiUrl = (
      options.apiUrl ?? resolveApiUrl({}, brainRepoDir, process.cwd(), homeDir)
    ).replace(/\/+$/, '');
    let healthStatus = 'unreachable';
    try {
      const tlsFetch = options.fetchFn ?? createLocalTlsFetch();
      const res = await tlsFetch(`${apiUrl}/health`, { signal: AbortSignal.timeout(3000) });
      healthStatus = res.ok ? `healthy (${res.status})` : `unhealthy (${res.status})`;
    } catch {
      healthStatus = 'unreachable';
    }
    console.log(`Home:   ${brainHome}`);
    console.log('Mode:   agents-only (remote client)');
    console.log('Daemon: n/a (remote client)');
    console.log(`API:    ${apiUrl} (${healthStatus})`);
    console.log(agentsLine);
    return;
  }

  const port = parseInt(process.env.PORT || '3737', 10);
  const pidFile = getPidFilePath(options.homeDir);
  let pidStatus = 'not running';
  if (fs.existsSync(pidFile)) {
    const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    pidStatus = !Number.isNaN(pid) && isPidAlive(pid) ? `running (pid ${pid})` : 'stale pid';
  }

  const useHttps = isHttpsEnabled();
  const protocol = useHttps ? 'https' : 'http';
  const health = await checkHealth(port, useHttps, options.fetchFn);
  const healthStatus = health
    ? health.ok
      ? `healthy (${health.status})`
      : `unhealthy (${health.status})`
    : 'unreachable';

  console.log(`Home:   ${brainHome}`);
  console.log(`Mode:   ${mode}`);
  console.log(`Daemon: ${pidStatus}`);
  console.log(`API:    ${protocol}://127.0.0.1:${port} (${healthStatus})`);
  console.log(agentsLine);
}

function cmdLogs(): void {
  const mode = readRuntimeMode();
  if (mode === 'agents-only') {
    console.log('Configured in agents-only mode (remote client). Check logs on the host running the Brain service.');
    return;
  }
  const envPath = getBrainEnvPath();
  const packageRoot = getPackageRoot();
  if (mode === 'docker' && fs.existsSync(envPath) && hasDockerCompose()) {
    const parsedEnv = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
    const logArgs = isLocalGpuEmbed(parsedEnv)
      ? ['--profile', 'gpu', 'logs', '-f', '--tail=100']
      : ['logs', '-f', '--tail=100'];
    runCompose(logArgs, envPath, packageRoot);
    return;
  }
  const logPath = getLogFilePath();
  if (!fs.existsSync(logPath)) {
    console.log(`No log file found at ${logPath}`);
    return;
  }
  spawnSync('tail', ['-n', '100', '-f', logPath], { stdio: 'inherit' });
}

export interface InitResult {
  filePath: string;
  projectId: string;
  /** False when a .brainrc was already there and was left alone. */
  written: boolean;
  /** The project this folder belonged to before, when it differs (parent .brainrc or git root). */
  enclosingProjectId: string | null;
}

/**
 * `neuralbrain init [project-id] [--force] [--auto-subproject] [--max-depth <n>]`:
 * writes .brainrc in `cwd` so every agent working anywhere below it records the same project_id.
 *
 * Defaults to the folder's own name. An existing .brainrc is kept unless
 * `force` is set. An explicit id that is not a valid project_id is an error,
 * never silently replaced.
 */
export function runInit(options: {
  cwd: string;
  projectId?: string;
  force?: boolean;
  autoSubproject?: boolean;
  maxDepth?: number;
}): InitResult {
  const cwd = path.resolve(options.cwd);
  const filePath = path.join(cwd, '.brainrc');

  if (
    options.maxDepth !== undefined &&
    (!Number.isInteger(options.maxDepth) || options.maxDepth <= 0)
  ) {
    throw new Error('--max-depth must be a positive integer');
  }

  let explicit: string | undefined;
  if (options.projectId !== undefined) {
    const norm = normalizeProjectId(options.projectId);
    if (!norm.ok) {
      throw new Error(`'${options.projectId}' is not a valid project id: ${norm.error}`);
    }
    explicit = norm.projectId;
  }

  // What this folder resolves to today, from a parent .brainrc or the git root.
  const parentDir = path.dirname(cwd);
  const enclosing =
    parentDir !== cwd ? resolveCanonicalProjectId({ cwd: parentDir, fallbackToDirname: false }) : null;
  const gitOrParent = enclosing ?? resolveCanonicalProjectId({ cwd, fallbackToDirname: true });

  if (fs.existsSync(filePath) && !options.force) {
    const existing = resolveCanonicalProjectId({ cwd, fallbackToDirname: false });
    return { filePath, projectId: existing ?? '', written: false, enclosingProjectId: null };
  }

  const written = writeBrainRc(cwd, explicit, {
    autoSubproject: options.autoSubproject,
    maxDepth: options.maxDepth,
  });
  const enclosingProjectId = gitOrParent && gitOrParent !== written.projectId ? gitOrParent : null;
  return { filePath: written.filePath, projectId: written.projectId, written: true, enclosingProjectId };
}

function cmdInit(argv: string[]): void {
  let force = false;
  let autoSubproject = false;
  let maxDepth: number | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force' || arg === '-f') {
      force = true;
    } else if (arg === '--auto-subproject') {
      autoSubproject = true;
    } else if (arg === '--max-depth' || arg.startsWith('--max-depth=')) {
      const raw = arg.startsWith('--max-depth=') ? arg.slice('--max-depth='.length) : argv[++i];
      if (!raw || raw.startsWith('-')) {
        console.error('Missing value for --max-depth');
        process.exit(1);
      }
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        console.error(`Invalid --max-depth '${raw}': must be a positive integer`);
        process.exit(1);
      }
      maxDepth = parsed;
    } else if (arg.startsWith('-')) {
      console.error(`Unknown option for init: ${arg}`);
      process.exit(1);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length > 1) {
    console.error('Usage: neuralbrain init [project-id] [--force] [--auto-subproject] [--max-depth <n>]');
    process.exit(1);
  }
  let result: InitResult;
  try {
    result = runInit({
      cwd: process.cwd(),
      projectId: positional[0],
      force,
      autoSubproject,
      maxDepth,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  if (!result.written) {
    console.log(`${result.filePath} already exists (project_id: ${result.projectId || 'unreadable'}).`);
    console.log('Run `neuralbrain init [project-id] --force` to replace it.');
    return;
  }
  console.log(`Wrote ${result.filePath}`);
  console.log(`project_id: ${result.projectId}`);
  if (autoSubproject) {
    console.log(
      `auto_subproject: true${maxDepth !== undefined ? ` (max_depth: ${maxDepth})` : ''}`
    );
  }
  if (result.enclosingProjectId) {
    console.log(
      `Note: this folder was part of project "${result.enclosingProjectId}". ` +
        `Work here will now be recorded as "${result.projectId}". ` +
        'If that was not intended, delete the file or run init in the project root.'
    );
  }
}

export interface RemindersCheckOptions {
  json?: boolean;
  webhookUrl?: string;
  webhook?: string;
  projectId?: string;
  project?: string;
  includeAncestors?: boolean;
  includeChildren?: boolean;
  includeGlobal?: boolean;
  cooldownMs?: number;
  cooldown?: string;
  dryRun?: boolean;
  limit?: number;
  apiUrl?: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
}

export interface RemindersCheckResult {
  checked_at: string;
  reminders: any[];
  marked_count: number;
  acked_count?: number;
  webhook_delivered?: boolean;
  webhook_status?: number;
  output: string;
}

function validateWebhookUrl(raw: string): string {
  const val = raw.trim();
  if (!/^https?:\/\//i.test(val)) {
    throw new Error(`Invalid --webhook URL '${val}': must start with http:// or https://`);
  }
  try {
    new URL(val);
  } catch {
    throw new Error(`Invalid --webhook URL '${val}'`);
  }
  return val;
}

export function parseRemindersArgs(argv: string[]): RemindersCheckOptions {
  const opts: RemindersCheckOptions = {
    json: false,
    includeAncestors: true,
    includeChildren: false,
    includeGlobal: true,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eqIdx = arg.indexOf('=');
    const flag = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx !== -1 ? arg.slice(eqIdx + 1) : undefined;

    const takeValue = (name: string): string => {
      if (inlineVal !== undefined) {
        if (!inlineVal) throw new Error(`Missing value for ${name}`);
        return inlineVal;
      }
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing value for ${name}`);
      }
      return next;
    };

    if (flag === '--json') {
      opts.json = true;
    } else if (flag === '--include-children') {
      opts.includeChildren = true;
    } else if (flag === '--no-ancestors') {
      opts.includeAncestors = false;
    } else if (flag === '--no-global') {
      opts.includeGlobal = false;
    } else if (flag === '--dry-run') {
      opts.dryRun = true;
    } else if (flag === '--webhook') {
      opts.webhookUrl = validateWebhookUrl(takeValue('--webhook'));
    } else if (flag === '--project') {
      const val = takeValue('--project').trim();
      const norm = normalizeProjectId(val);
      if (!norm.ok) {
        throw new Error(`Invalid --project '${val}': ${norm.error}`);
      }
      opts.projectId = norm.projectId;
    } else if (flag === '--cooldown') {
      const val = takeValue('--cooldown').trim();
      const ms = parseDurationMs(val);
      if (ms === null) {
        throw new Error(`Invalid --cooldown duration '${val}' (examples: 30m, 2h, 1d, PT15M)`);
      }
      opts.cooldownMs = ms;
      opts.cooldown = val;
    } else if (flag === '--limit') {
      const val = takeValue('--limit').trim();
      const parsed = Number(val);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --limit '${val}': must be a positive integer`);
      }
      opts.limit = parsed;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function formatRemindersHuman(result: Omit<RemindersCheckResult, 'output'>): string {
  if (result.reminders.length === 0) {
    return `No due reminders (checked at ${result.checked_at}).`;
  }
  const lines = [`Due reminders (${result.reminders.length}, checked at ${result.checked_at}):`];
  for (const r of result.reminders) {
    const overdueTag = r.overdue ? '[OVERDUE] ' : '';
    const prio = r.priority ? `[${String(r.priority).toUpperCase()}] ` : '';
    const when = r.due_at ? `due ${r.due_at}` : r.remind_at ? `remind ${r.remind_at}` : '';
    const loc = r.project_id ? `${r.scope}:${r.project_id}` : r.scope;
    const tier = r.match_tier ? ` [${r.match_tier}]` : '';
    lines.push(`- ${overdueTag}${prio}${r.title} (${r.id}, ${loc}${tier}${when ? `, ${when}` : ''})`);
  }
  const statusBits = [`marked=${result.marked_count}`];
  if (result.webhook_delivered !== undefined) {
    statusBits.push(`webhook_delivered=${result.webhook_delivered}`);
  }
  if (result.acked_count !== undefined) {
    statusBits.push(`acked=${result.acked_count}`);
  }
  lines.push(`Summary: ${statusBits.join(', ')}`);
  return lines.join('\n');
}

export async function runRemindersCheck(
  options: RemindersCheckOptions = {}
): Promise<RemindersCheckResult> {
  const rawWebhook = options.webhookUrl !== undefined ? options.webhookUrl : options.webhook;
  const webhookUrl = rawWebhook !== undefined && rawWebhook !== null ? validateWebhookUrl(rawWebhook) : undefined;

  let projectId: string | undefined;
  const rawProject = options.projectId !== undefined ? options.projectId : options.project;
  if (rawProject !== undefined && rawProject !== null && rawProject.trim() !== '') {
    const norm = normalizeProjectId(rawProject.trim());
    if (!norm.ok) {
      throw new Error(`Invalid project_id '${rawProject}': ${norm.error}`);
    }
    projectId = norm.projectId;
  }

  let cooldownMs: number | undefined = options.cooldownMs;
  if (cooldownMs !== undefined) {
    if (typeof cooldownMs !== 'number' || !Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new Error('cooldownMs must be a non-negative finite number');
    }
  } else if (options.cooldown !== undefined) {
    const parsed = parseDurationMs(options.cooldown);
    if (parsed === null) {
      throw new Error(`Invalid --cooldown duration '${options.cooldown}'`);
    }
    cooldownMs = parsed;
  }

  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit <= 0)) {
    throw new Error('limit must be a positive integer');
  }

  const packageRoot = getPackageRoot();
  const apiUrl = (
    options.apiUrl || resolveApiUrl({}, packageRoot, process.cwd(), os.homedir())
  ).replace(/\/+$/, '');
  const apiKey =
    options.apiKey !== undefined
      ? options.apiKey
      : resolveApiKey({}, packageRoot, process.cwd(), os.homedir());
  const fetchFn = options.fetchFn || createLocalTlsFetch();

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const dryRun = Boolean(options.dryRun);
  const checkPayload: Record<string, unknown> = {
    include_ancestors: options.includeAncestors ?? true,
    include_children: options.includeChildren ?? false,
    include_global: options.includeGlobal ?? true,
    dry_run: webhookUrl ? true : dryRun,
  };
  if (projectId) checkPayload.project_id = projectId;
  if (cooldownMs !== undefined) checkPayload.cooldown_ms = cooldownMs;
  if (options.limit !== undefined) checkPayload.limit = options.limit;

  const checkRes = await fetchFn(`${apiUrl}/actions/reminders/check`, {
    method: 'POST',
    headers,
    body: JSON.stringify(checkPayload),
  });

  const checkData = (await checkRes.json().catch(() => ({}))) as any;
  if (!checkRes.ok) {
    throw new Error(
      `Reminders check failed (${checkRes.status}): ${checkData?.error?.message || JSON.stringify(checkData)}`
    );
  }

  const checkedAt = typeof checkData.checked_at === 'string' ? checkData.checked_at : new Date().toISOString();
  const reminders = Array.isArray(checkData.reminders) ? checkData.reminders : [];
  let markedCount = typeof checkData.marked_count === 'number' ? checkData.marked_count : 0;
  let ackedCount: number | undefined;
  let webhookDelivered: boolean | undefined;
  let webhookStatus: number | undefined;

  if (webhookUrl && reminders.length > 0) {
    const webhookRes = await fetchFn(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'neuralbrain.reminders.due',
        checked_at: checkedAt,
        count: reminders.length,
        reminders,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    webhookStatus = webhookRes.status;
    if (!webhookRes.ok) {
      throw new Error(`Webhook delivery failed with status ${webhookRes.status}`);
    }
    webhookDelivered = true;

    if (!dryRun) {
      const ackRes = await fetchFn(`${apiUrl}/actions/reminders/ack`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ids: reminders.map((r: any) => r.id) }),
      });
      const ackData = (await ackRes.json().catch(() => ({}))) as any;
      if (!ackRes.ok) {
        throw new Error(
          `Reminders ack failed (${ackRes.status}): ${ackData?.error?.message || JSON.stringify(ackData)}`
        );
      }
      ackedCount = typeof ackData.updated === 'number' ? ackData.updated : reminders.length;
      markedCount = ackedCount ?? reminders.length;
    }
  } else if (webhookUrl) {
    webhookDelivered = false;
  }

  const summaryData: Omit<RemindersCheckResult, 'output'> = {
    checked_at: checkedAt,
    reminders,
    marked_count: markedCount,
    ...(ackedCount !== undefined ? { acked_count: ackedCount } : {}),
    ...(webhookDelivered !== undefined ? { webhook_delivered: webhookDelivered } : {}),
    ...(webhookStatus !== undefined ? { webhook_status: webhookStatus } : {}),
  };

  const output = options.json
    ? JSON.stringify(summaryData, null, 2)
    : formatRemindersHuman(summaryData);

  return {
    ...summaryData,
    output,
  };
}

async function cmdConsolidate(argv: string[]): Promise<void> {
  if (argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') {
    printHelp();
    return;
  }
  loadBrainEnv();
  const opts = parseConsolidateArgs(argv);
  const packageRoot = getPackageRoot();
  const apiUrl = resolveApiUrl({}, packageRoot, process.cwd(), os.homedir());
  const apiKey = resolveApiKey({}, packageRoot, process.cwd(), os.homedir());
  const report = await runCliConsolidate({
    ...opts,
    apiUrl,
    apiKey,
    fetchFn: createLocalTlsFetch(),
    onProgress: opts.json ? undefined : (line) => console.error(line),
  });
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatCliConsolidateReport(report));
  }
  if (report.status === 'unavailable') {
    process.exit(1);
  }
}

async function cmdReminders(argv: string[]): Promise<void> {
  const action = argv[0];
  if (!action || action === '-h' || action === '--help' || action === 'help') {
    printHelp();
    return;
  }
  if (action !== 'check') {
    console.error(`Unknown reminders subcommand '${action}'. Expected: check`);
    process.exit(1);
  }
  loadBrainEnv();
  const opts = parseRemindersArgs(argv.slice(1));
  const result = await runRemindersCheck(opts);
  console.log(result.output);
}

const HYGIENE_PAGE_SIZE = 200;
const HYGIENE_MAX_PAGES = 500;
const HYGIENE_MAX_SYMLINK_HOPS = 16;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;

export interface HygieneCheckOptions {
  projectId?: string;
  project?: string;
  json?: boolean;
  cwd?: string;
  apiUrl?: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
}

export type HygieneFileIssueReason = 'missing' | 'path_escape' | 'symlink_escape';

export interface HygieneFileIssue {
  note_id: string;
  title: string;
  type: string;
  file_path: string;
  reason: HygieneFileIssueReason;
}

export interface HygieneCheckResult {
  checked_at: string;
  project_id: string;
  repo_root: string;
  notes_scanned: number;
  notes_skipped_expired: number;
  files_checked: number;
  missing_count: number;
  rejected_count: number;
  issues: HygieneFileIssue[];
  exit_code: number;
  output: string;
}

export function parseHygieneArgs(argv: string[]): HygieneCheckOptions {
  const opts: HygieneCheckOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eqIdx = arg.indexOf('=');
    const flag = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx > 0 ? arg.slice(eqIdx + 1) : undefined;

    const takeValue = (name: string): string => {
      if (inlineVal !== undefined) {
        if (inlineVal.trim() === '') throw new Error(`Missing value for ${name}`);
        return inlineVal;
      }
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing value for ${name}`);
      }
      return next;
    };

    if (flag === '--json') {
      opts.json = true;
    } else if (flag === '--project') {
      const val = takeValue('--project').trim();
      const norm = normalizeProjectId(val);
      if (!norm.ok) {
        throw new Error(`Invalid --project '${val}': ${norm.error}`);
      }
      opts.projectId = norm.projectId;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function isWithinRoot(targetPath: string, realRoot: string, rootPrefix: string): boolean {
  return targetPath === realRoot || targetPath.startsWith(rootPrefix);
}

/**
 * Validates and checks a note's `file_path` against an explicit resolved `realRepoRoot`.
 * Rejects absolute paths, `..` traversal segments, and symlinks (leaf, intermediate, or broken)
 * resolving outside `realRepoRoot`.
 */
export function checkRepoFilePath(
  realRepoRoot: string,
  rawFilePath: string
): { status: 'ok' | HygieneFileIssueReason; normalizedPath: string } {
  const trimmed = String(rawFilePath ?? '').trim();
  if (!trimmed || trimmed.includes('\0')) {
    return { status: 'path_escape', normalizedPath: trimmed };
  }

  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    WINDOWS_DRIVE_RE.test(trimmed) ||
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\')
  ) {
    return { status: 'path_escape', normalizedPath: trimmed };
  }

  const unified = trimmed.replace(/\\/g, '/');
  const rawSegments = unified.split('/');
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      return { status: 'path_escape', normalizedPath: unified };
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    return { status: 'path_escape', normalizedPath: unified };
  }

  const normalizedRel = cleanSegments.join('/');
  const rootPrefix = realRepoRoot.endsWith(path.sep) ? realRepoRoot : realRepoRoot + path.sep;
  const candidate = path.resolve(realRepoRoot, ...cleanSegments);

  if (!isWithinRoot(candidate, realRepoRoot, rootPrefix)) {
    return { status: 'path_escape', normalizedPath: normalizedRel };
  }

  // Walk each segment to catch intermediate and leaf symlink escapes before reporting missing
  let current = realRepoRoot;
  for (const seg of cleanSegments) {
    current = path.join(current, seg);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(current);
    } catch (err: any) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return { status: 'missing', normalizedPath: normalizedRel };
      }
      return { status: 'missing', normalizedPath: normalizedRel };
    }

    if (lstat.isSymbolicLink()) {
      try {
        const realCurrent = fs.realpathSync(current);
        if (!isWithinRoot(realCurrent, realRepoRoot, rootPrefix)) {
          return { status: 'symlink_escape', normalizedPath: normalizedRel };
        }
        // Advance relative to the resolved internal symlink target
        current = realCurrent;
      } catch {
        // Broken symlink (possibly chained: a -> b -> ../outside/missing):
        // walk link hops up to HYGIENE_MAX_SYMLINK_HOPS and verify every hop stays inside repo root.
        let hopPath = current;
        for (let hop = 0; hop < HYGIENE_MAX_SYMLINK_HOPS; hop++) {
          let linkTarget: string;
          try {
            linkTarget = fs.readlinkSync(hopPath);
          } catch {
            break;
          }
          const resolvedLink = path.resolve(path.dirname(hopPath), linkTarget);
          if (!isWithinRoot(resolvedLink, realRepoRoot, rootPrefix)) {
            return { status: 'symlink_escape', normalizedPath: normalizedRel };
          }
          // Check nearest existing ancestor of the link target
          let probe = path.dirname(resolvedLink);
          while (probe && probe !== path.dirname(probe)) {
            try {
              const realProbe = fs.realpathSync(probe);
              if (!isWithinRoot(realProbe, realRepoRoot, rootPrefix)) {
                return { status: 'symlink_escape', normalizedPath: normalizedRel };
              }
              break;
            } catch {
              probe = path.dirname(probe);
            }
          }
          try {
            const nextLstat = fs.lstatSync(resolvedLink);
            if (!nextLstat.isSymbolicLink()) {
              break;
            }
            hopPath = resolvedLink;
          } catch {
            // Reached the final missing target inside realRepoRoot
            break;
          }
        }
        return { status: 'missing', normalizedPath: normalizedRel };
      }
    }
  }

  try {
    const realTarget = fs.realpathSync(candidate);
    if (!isWithinRoot(realTarget, realRepoRoot, rootPrefix)) {
      return { status: 'symlink_escape', normalizedPath: normalizedRel };
    }
    return { status: 'ok', normalizedPath: normalizedRel };
  } catch {
    return { status: 'missing', normalizedPath: normalizedRel };
  }
}

function formatHygieneHuman(result: Omit<HygieneCheckResult, 'output'>): string {
  const header = `Note hygiene file check for project "${result.project_id}" (root: ${result.repo_root})`;
  if (result.issues.length === 0) {
    return `${header}\nOK — scanned ${result.notes_scanned} active note(s) (${result.notes_skipped_expired} expired skipped), verified ${result.files_checked} file path(s), 0 issues.`;
  }
  const lines = [
    header,
    `Found ${result.issues.length} issue(s) across ${result.notes_scanned} active note(s) (${result.missing_count} missing, ${result.rejected_count} unsafe paths rejected; ${result.notes_skipped_expired} expired skipped):`,
  ];
  for (const issue of result.issues) {
    const tag =
      issue.reason === 'missing'
        ? '[MISSING]'
        : issue.reason === 'symlink_escape'
          ? '[SYMLINK ESCAPE]'
          : '[PATH ESCAPE]';
    lines.push(`- ${tag} ${issue.file_path} — ${issue.note_id} [${issue.type}] "${issue.title}"`);
  }
  lines.push('Read-only check: retire or supersede stale notes in the Operator Dashboard.');
  return lines.join('\n');
}

export async function runHygieneCheck(
  options: HygieneCheckOptions = {}
): Promise<HygieneCheckResult> {
  const cwd = path.resolve(options.cwd || process.cwd());
  const repoRoot = findRepoRoot(cwd);
  if (!repoRoot) {
    throw new Error(
      `Cannot resolve explicit repository root from '${cwd}': run inside a git repository or a folder containing .brainrc / .brain.json`
    );
  }
  const realRepoRoot = fs.realpathSync(repoRoot);

  let projectId: string | null = null;
  const rawProject = options.projectId !== undefined ? options.projectId : options.project;
  if (rawProject !== undefined && rawProject !== null && rawProject.trim() !== '') {
    const norm = normalizeProjectId(rawProject.trim());
    if (!norm.ok) {
      throw new Error(`Invalid project_id '${rawProject}': ${norm.error}`);
    }
    projectId = norm.projectId;
  } else {
    projectId = resolveCanonicalProjectId({ cwd, fallbackToDirname: true });
  }

  if (!projectId) {
    throw new Error(
      'Unable to resolve project_id. Pass --project <id> or run `neuralbrain init` in the repository root.'
    );
  }

  const packageRoot = getPackageRoot();
  const apiUrl = (
    options.apiUrl || resolveApiUrl({}, packageRoot, cwd, os.homedir())
  ).replace(/\/+$/, '');
  const apiKey =
    options.apiKey !== undefined
      ? options.apiKey
      : resolveApiKey({}, packageRoot, cwd, os.homedir());
  const fetchFn = options.fetchFn || createLocalTlsFetch();

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  // Paginate past the 200-row API limit with strict exact-project matching (no global/ancestors/children)
  const seenIds = new Set<string>();
  const allNotes: Array<{
    id: string;
    scope: string;
    project_id: string | null;
    type: string;
    title: string;
    valid_until?: string | null;
    files?: string[];
  }> = [];

  for (let pageIdx = 0; pageIdx < HYGIENE_MAX_PAGES; pageIdx++) {
    const offset = pageIdx * HYGIENE_PAGE_SIZE;
    const params = new URLSearchParams({
      scope: 'project',
      project_id: projectId,
      include_ancestors: 'false',
      include_children: 'false',
      include_global: 'false',
      limit: String(HYGIENE_PAGE_SIZE),
      offset: String(offset),
    });

    const res = await fetchFn(`${apiUrl}/notes?${params.toString()}`, {
      method: 'GET',
      headers,
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      throw new Error(
        `Hygiene check failed fetching notes (${res.status}): ${data?.error?.message || JSON.stringify(data)}`
      );
    }
    if (!Array.isArray(data)) {
      throw new Error('Unexpected response from GET /notes: expected JSON array');
    }

    for (const note of data) {
      if (!note || typeof note.id !== 'string' || seenIds.has(note.id)) continue;
      seenIds.add(note.id);
      allNotes.push(note);
    }

    if (data.length < HYGIENE_PAGE_SIZE) {
      break;
    }
  }

  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  let notesScanned = 0;
  let notesSkippedExpired = 0;
  let filesChecked = 0;
  let missingCount = 0;
  let rejectedCount = 0;
  const issues: HygieneFileIssue[] = [];

  for (const note of allNotes) {
    // Enforce exact project match defensively
    if (note.scope !== 'project' || note.project_id !== projectId) {
      continue;
    }

    // Skip already-expired notes
    if (note.valid_until) {
      const validUntilMs = parseTimestampMs(note.valid_until);
      if (validUntilMs !== null && validUntilMs <= nowMs) {
        notesSkippedExpired++;
        continue;
      }
    }

    notesScanned++;
    const files = Array.isArray(note.files) ? note.files : [];
    for (const filePath of files) {
      filesChecked++;
      const check = checkRepoFilePath(realRepoRoot, filePath);
      if (check.status !== 'ok') {
        if (check.status === 'missing') {
          missingCount++;
        } else {
          rejectedCount++;
        }
        issues.push({
          note_id: note.id,
          title: note.title || '',
          type: note.type || 'fact',
          file_path: filePath,
          reason: check.status,
        });
      }
    }
  }

  const summaryData: Omit<HygieneCheckResult, 'output'> = {
    checked_at: checkedAt,
    project_id: projectId,
    repo_root: realRepoRoot,
    notes_scanned: notesScanned,
    notes_skipped_expired: notesSkippedExpired,
    files_checked: filesChecked,
    missing_count: missingCount,
    rejected_count: rejectedCount,
    issues,
    exit_code: issues.length > 0 ? 1 : 0,
  };

  const output = options.json
    ? JSON.stringify(summaryData, null, 2)
    : formatHygieneHuman(summaryData);

  return {
    ...summaryData,
    output,
  };
}

export async function cmdImport(argv: string[]): Promise<void> {
  loadBrainEnv();
  const action = argv[0];
  const rest = argv.slice(1);

  if (!action || action === '-h' || action === '--help') {
    console.log(
      [
        'Usage:',
        '  neuralbrain import detect [--url <agentmemory-url>] [--json]',
        '  neuralbrain import preview --source <agentmemory|mcp-memory-json|generic> [--file <path> | --url <url>] [--api-url <url>] [--map k=v,...] [--scope <project|global|unknown>] [--project <id>] [--no-entities] [--json]',
        '  neuralbrain import run --source <agentmemory|mcp-memory-json|generic> [--file <path> | --url <url>] [--api-url <url>] [--map k=v,...] [--scope <project|global|unknown>] [--project <id>] [--no-entities] [--yes] [--batch-size <n>] [--json]',
      ].join('\n')
    );
    return;
  }

  const getFlag = (name: string): string | undefined => {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === name && i + 1 < rest.length) return rest[i + 1];
      if (rest[i].startsWith(`${name}=`)) return rest[i].slice(name.length + 1);
    }
    return undefined;
  };
  const hasFlag = (...names: string[]): boolean => rest.some((a) => names.includes(a));
  const jsonOutput = hasFlag('--json');

  if (action === 'detect') {
    const sources = await detectHostMemorySources({
      agentMemoryUrl: getFlag('--url'),
    });
    if (jsonOutput) {
      console.log(JSON.stringify({ sources }, null, 2));
      return;
    }
    if (sources.length === 0) {
      console.log('No known external memory stores detected on this host.');
      console.log('Tip: pass --file <path> with --source generic --map k=v,... to import any JSON/JSONL export.');
      return;
    }
    console.log(`Detected ${sources.length} external memory source(s):`);
    for (const s of sources) {
      const countText = s.estimated_count !== undefined ? ` (~${s.estimated_count} records)` : '';
      console.log(`  - [${s.source}] ${s.label}: ${s.location}${countText}`);
    }
    return;
  }

  if (action !== 'preview' && action !== 'run') {
    console.error(`Unknown import subcommand '${action}'. Expected: detect, preview, or run`);
    process.exit(1);
  }

  const rawSource = (getFlag('--source') || 'agentmemory').trim().toLowerCase();
  if (!(IMPORT_SOURCES as readonly string[]).includes(rawSource)) {
    console.error(`Invalid --source '${rawSource}'. Expected: ${IMPORT_SOURCES.join(' | ')}`);
    process.exit(1);
  }
  const source = rawSource as ImportSourceType;

  const filePath = getFlag('--file');
  const sourceUrl = getFlag('--url');
  const rawMap = getFlag('--map');
  const defaultScope = getFlag('--scope');
  const defaultProject = getFlag('--project');
  const importEntities = !hasFlag('--no-entities');
  const applyWrites = action === 'run' && hasFlag('--yes', '-y');
  const rawBatchSize = getFlag('--batch-size');
  const batchSize = rawBatchSize ? Math.max(1, Math.min(500, Number.parseInt(rawBatchSize, 10) || 200)) : 200;

  let map: FieldMap | undefined;
  if (rawMap) {
    map = parseFieldMapArg(rawMap);
  }

  // Load raw source text on the host
  let rawText: string;
  let originLabel: string;
  if (filePath) {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      console.error(`Import file not found: ${resolved}`);
      process.exit(1);
    }
    rawText = fs.readFileSync(resolved, 'utf-8');
    originLabel = resolved;
  } else if (sourceUrl) {
    rawText = await fetchJsonOrText(sourceUrl, 10000);
    originLabel = sourceUrl;
  } else if (source === 'agentmemory') {
    const loaded = await loadAgentMemorySource();
    rawText = loaded.raw;
    originLabel = loaded.origin;
  } else {
    console.error(`Source '${source}' requires --file <path> or --url <url>`);
    process.exit(1);
  }

  const normalized = normalizeBySource(source, rawText, map);
  const apiUrlOverride = getFlag('--api-url');
  const apiUrl = (
    apiUrlOverride || resolveApiUrl({}, getPackageRoot(), process.cwd(), os.homedir())
  ).replace(/\/+$/, '');
  const apiKey = resolveApiKey({}, getPackageRoot(), process.cwd(), os.homedir());
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const tlsFetch = createLocalTlsFetch();

  // Aggregate results across chunks so large files never exceed Express 10MB body limit
  const aggregate: ImportResult = {
    dry_run: !applyWrites,
    source,
    total_read: normalized.total_read,
    imported: 0,
    would_import: 0,
    skipped_duplicate: 0,
    skipped_legacy: 0,
    failed: 0,
    entities_imported: 0,
    edges_imported: 0,
    project_scoped: 0,
    global_scoped: 0,
    unknown_scoped: 0,
    preview: [],
    errors: [],
  };

  const totalChunks = Math.max(1, Math.ceil(normalized.notes.length / batchSize));
  for (let i = 0; i < totalChunks; i++) {
    const noteChunk = normalized.notes.slice(i * batchSize, (i + 1) * batchSize);
    const isFirst = i === 0;
    const isLast = i === totalChunks - 1;
    const body = {
      source,
      dry_run: !applyWrites,
      ...(defaultScope ? { default_scope: defaultScope } : {}),
      ...(defaultProject ? { default_project: defaultProject } : {}),
      import_entities: importEntities,
      records: noteChunk,
      ...(isFirst && normalized.malformed.length > 0 ? { malformed: normalized.malformed } : {}),
      ...(isLast && normalized.entities.length > 0 ? { entities: normalized.entities } : {}),
      ...(isLast && normalized.edges.length > 0 ? { edges: normalized.edges } : {}),
    };

    let resp!: Response;
    let data: any = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      resp = await tlsFetch(`${apiUrl}/maintenance/import`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      data = await resp.json();
      if (resp.status !== 429) break;
      const headerRetry = Number(resp.headers.get('retry-after'));
      const bodyRetry = Number(data?.retryAfter);
      const retryAfterSec =
        Number.isFinite(headerRetry) && headerRetry > 0
          ? headerRetry
          : Number.isFinite(bodyRetry) && bodyRetry > 0
            ? bodyRetry
            : NaN;
      const waitMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(retryAfterSec * 1000, 65_000)
          : Math.min(1000 * 2 ** attempt, 30_000);
      await new Promise((r) => setTimeout(r, waitMs));
    }
    if (!resp.ok) {
      console.error(`Import request failed (${resp.status}): ${data?.error?.message || JSON.stringify(data)}`);
      process.exit(1);
    }

    aggregate.imported += Number(data.imported || 0);
    aggregate.would_import += Number(data.would_import || 0);
    aggregate.skipped_duplicate += Number(data.skipped_duplicate || 0);
    aggregate.skipped_legacy += Number(data.skipped_legacy || 0);
    aggregate.failed += Number(data.failed || 0);
    aggregate.entities_imported += Number(data.entities_imported || 0);
    aggregate.edges_imported += Number(data.edges_imported || 0);
    aggregate.project_scoped += Number(data.project_scoped || 0);
    aggregate.global_scoped += Number(data.global_scoped || 0);
    aggregate.unknown_scoped += Number(data.unknown_scoped || 0);
    if (Array.isArray(data.preview) && aggregate.preview.length < 100) {
      aggregate.preview.push(...data.preview.slice(0, 100 - aggregate.preview.length));
    }
    if (Array.isArray(data.errors)) {
      aggregate.errors.push(...data.errors);
    }
  }

  if (jsonOutput) {
    console.log(JSON.stringify({ origin: originLabel, ...aggregate }, null, 2));
    return;
  }

  const modeLabel = aggregate.dry_run ? 'PREVIEW (dry-run, no writes)' : 'APPLIED';
  console.log(`Import ${modeLabel} — source=${source}, origin=${originLabel}`);
  console.log(
    `  total_read=${aggregate.total_read} imported=${aggregate.imported} would_import=${aggregate.would_import} skipped_duplicate=${aggregate.skipped_duplicate} skipped_legacy=${aggregate.skipped_legacy} failed=${aggregate.failed}`
  );
  console.log(
    `  scopes: project=${aggregate.project_scoped} global=${aggregate.global_scoped} unknown=${aggregate.unknown_scoped}`
  );
  if (aggregate.entities_imported > 0 || aggregate.edges_imported > 0) {
    console.log(
      `  graph: entities_imported=${aggregate.entities_imported} edges_imported=${aggregate.edges_imported}`
    );
  }
  if (aggregate.dry_run && action === 'run') {
    console.log('Re-run with --yes to write these records to Neuralbrain.');
  }
}

async function cmdHygiene(argv: string[]): Promise<void> {
  const action = argv[0];
  if (!action || action === '-h' || action === '--help' || action === 'help') {
    printHelp();
    return;
  }
  if (action !== 'check') {
    console.error(`Unknown hygiene subcommand '${action}'. Expected: check`);
    process.exit(2);
  }
  loadBrainEnv();
  try {
    const opts = parseHygieneArgs(argv.slice(1));
    const result = await runHygieneCheck(opts);
    console.log(result.output);
    if (result.exit_code !== 0) {
      process.exit(result.exit_code);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
}

function printHelp(): void {
  console.log(`
Usage: neuralbrain <command> [options]

Commands:
  install         Interactive setup in ~/.neuralbrain/ (default)
    --mode <m>      docker | qdrant-docker | local-only
    --agents-only   Install CLI globally & configure agents for a remote/WSL Brain (no local DB/Docker)
    --api-url <url> Remote Brain URL for --agents-only (defaults to .env or http://127.0.0.1:3737)
    --port <n>      API port (default: 3737)
    --https         Enable local HTTPS with self-signed cert
    --gpu           Use BRAIN_EMBED=local-gpu (spawns Docker Compose gpu profile)
    --yes, -y       Non-interactive defaults
    --no-global     Skip global npm install
    --no-agents     Skip configuring coding agents
  start           Start the configured Brain service
  stop            Stop running Brain / Docker containers
  restart         Stop, wait for the port to free, then start (docker mode rebuilds the image)
  status          Show service and health status
  logs            Tail Brain service logs
  doctor          Run health and AI conformance diagnostics
  install-agent   Configure Antigravity, Claude Code, Cursor, or project rules
  init            Write .brainrc here so agents use one project_id for this folder
    [project-id]    Defaults to this folder's name (supports hierarchical a/b/c)
    --force, -f     Replace an existing .brainrc
    --auto-subproject Derive subproject segments from subfolder path below .brainrc
    --max-depth <n> Limit auto-subproject depth below .brainrc
  consolidate     Run session consolidation via vendor/remote server or host CLI (HTTP-only)
    --provider <p>  Provider: vendor | remote | claude | gemini | codex (alias: --cli)
    --model <name>  Model override for host CLI (claude defaults to haiku)
    --effort <lvl>  Claude effort level: low|medium|high|xhigh|max (default: low)
    --project <id>  Consolidate only sessions for project_id
    --limit <n>     Max sessions to consolidate (default: 5, max: 50)
    --if-enabled    Exit immediately unless BRAIN_AUTO_CONSOLIDATE=1|true in .env
    --json          Print machine-readable JSON output
  reminders check Check due/overdue action reminders via Brain HTTP API
    --json          Print machine-readable JSON output
    --webhook <url> POST due reminders payload to http(s) webhook before acking
    --project <id>  Filter reminders to project_id
    --include-children Include child subprojects under --project
    --no-ancestors  Exclude ancestor projects when --project is set
    --no-global     Exclude global-scoped actions
    --cooldown <d>  Minimum interval before re-notifying (e.g. 30m, 2h, PT15M)
    --dry-run       Evaluate without stamping last_reminded_at
    --limit <n>     Max reminders to return
  hygiene check   Check curated notes for missing host files (read-only)
    --project <id>  Check notes for exact project_id (defaults to .brainrc / git root)
    --json          Print machine-readable JSON output
  import          Detect, preview, and import external memory stores over HTTP
    detect          Scan host for AgentMemory / MCP memory.json sources (read-only)
    preview         Normalize and preview records via POST /maintenance/import (dry-run)
    run             Import records via POST /maintenance/import (dry-run unless --yes)
    --source <s>    agentmemory | mcp-memory-json | generic
    --file <path>   Local JSON/JSONL file to import
    --url <url>     Live HTTP source URL (e.g. AgentMemory REST endpoint)
    --api-url <url> Target Brain HTTP API URL (defaults to BRAIN_API_URL or http://127.0.0.1:3737)
    --map <k=v,...> Field mapping for generic source (e.g. content=memory,project=meta.proj)
    --scope <s>     Explicit fallback scope: project | global | unknown (Rule 4)
    --project <id>  Explicit fallback project_id when --scope project
    --no-entities   Skip importing MCP memory.json entities/entity_edges
    --yes, -y       Apply writes (dry_run: false)
    --json          Print machine-readable JSON output
  rename-project  Rename a project_id across SQLite and Qdrant (<from> <to>)
  restore <path>  Offline SQLite restore (service must be stopped first)
    --target <path> Override target brain.db path
  dashboard       Serve the Operator Dashboard locally, proxying to a local or remote Brain
    --target <url>  Upstream Brain URL (default: BRAIN_API_URL or http://127.0.0.1:3737)
    --host <addr>   Bind address (default: 127.0.0.1; use 0.0.0.0 for Windows/WSL/LAN)
    --port <n>      Local port to listen on (default: 3738)
    --ca <path>     Custom CA certificate for an HTTPS target
    --insecure      Skip TLS cert verification for self-signed remote HTTPS targets
  mcp             Start the stdio MCP server
  version         Show CLI version (also -v, --version)

Options:
  -v, --version   Show CLI version
  -h, --help      Show this help message
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0];

  if (sub === '-h' || sub === '--help' || sub === 'help') {
    printHelp();
    return;
  }

  if (sub === '-v' || sub === '--version' || sub === 'version') {
    console.log(formatCliVersion());
    return;
  }

  if (!sub || sub === 'install') {
    await cmdInstall(sub === 'install' ? args.slice(1) : args);
    return;
  }
  if (sub === 'start') {
    await cmdStart();
    return;
  }
  if (sub === 'stop') {
    cmdStop();
    return;
  }
  if (sub === 'restart') {
    await cmdRestart();
    return;
  }
  if (sub === 'status') {
    await cmdStatus();
    return;
  }
  if (sub === 'logs') {
    cmdLogs();
    return;
  }
  if (sub === 'doctor') {
    loadBrainEnv();
    const doctorPath = path.join(getPackageRoot(), 'dist', 'scripts', 'doctor.js');
    const res = spawnSync(process.execPath, [doctorPath, ...args.slice(1)], { stdio: 'inherit' });
    process.exit(res.status ?? 0);
  }
  if (sub === 'install-agent') {
    loadBrainEnv();
    const parsed = parseInstallAgentArgs(args.slice(1));
    if (parsed.check || parsed.sync) {
      const exitCode = runAgentCheckOrSyncCli({
        mode: parsed.check ? 'check' : 'sync',
        homeDir: parsed.homeDir,
        brainRepoDir: getPackageRoot(),
        apiUrl: parsed.apiUrl,
        apiKey: parsed.apiKey,
        dryRun: parsed.dryRun,
      });
      if (exitCode !== 0) {
        process.exit(exitCode);
      }
      return;
    }
    const report = installAgentIntegration({
      ...parsed,
      brainRepoDir: getPackageRoot(),
    });
    printInstallAgentReport(report);
    return;
  }
  if (sub === 'init') {
    cmdInit(args.slice(1));
    return;
  }
  if (sub === 'consolidate') {
    await cmdConsolidate(args.slice(1));
    return;
  }
  if (sub === 'reminders') {
    await cmdReminders(args.slice(1));
    return;
  }
  if (sub === 'hygiene') {
    await cmdHygiene(args.slice(1));
    return;
  }
  if (sub === 'import') {
    await cmdImport(args.slice(1));
    return;
  }
  if (sub === 'rename-project') {
    loadBrainEnv();
    const [fromId, toId] = args.slice(1);
    if (!fromId || !toId) {
      console.error('Usage: neuralbrain rename-project <from_project_id> <to_project_id>');
      process.exit(1);
    }
    const apiUrl = resolveApiUrl({}, getPackageRoot(), process.cwd(), os.homedir()).replace(/\/+$/, '');
    const apiKey = resolveApiKey({}, getPackageRoot(), process.cwd(), os.homedir());
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const tlsFetch = createLocalTlsFetch();
    const res = await tlsFetch(`${apiUrl}/maintenance/rename-project`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ from_project_id: fromId, to_project_id: toId }),
    });
    const data = (await res.json()) as any;
    if (!res.ok) {
      console.error(`Rename failed (${res.status}): ${data?.error?.message || JSON.stringify(data)}`);
      process.exit(1);
    }
    console.log(
      `Renamed project "${data.from_project_id}" -> "${data.to_project_id}" (${data.total_updated} SQLite rows, qdrant_updated=${data.qdrant_updated})`
    );
    if (data.updated_counts) {
      for (const [table, count] of Object.entries(data.updated_counts)) {
        if (Number(count) > 0) {
          console.log(`  - ${table}: ${count}`);
        }
      }
    }
    if (data.qdrant_error) {
      console.warn(`Warning: Qdrant payload update failed: ${data.qdrant_error}`);
    }
    return;
  }
  if (sub === 'restore') {
    loadBrainEnv({ includeCwd: false });
    const restorePath = path.join(getPackageRoot(), 'dist', 'scripts', 'restore.js');
    const res = spawnSync(process.execPath, [restorePath, ...args.slice(1)], { stdio: 'inherit' });
    process.exit(res.status ?? 0);
  }
  if (sub === 'dashboard') {
    loadBrainEnv();
    const dashPath = path.join(getPackageRoot(), 'dist', 'scripts', 'dashboardDevServer.js');
    const res = spawnSync(process.execPath, [dashPath, ...args.slice(1)], { stdio: 'inherit' });
    process.exit(res.status ?? 0);
  }
  if (sub === 'mcp') {
    loadBrainEnv();
    const mcpPath = path.join(getPackageRoot(), 'dist', 'mcp', 'server.js');
    const res = spawnSync(process.execPath, [mcpPath, ...args.slice(1)], { stdio: 'inherit' });
    process.exit(res.status ?? 0);
  }

  console.error(`Unknown command: ${sub}`);
  printHelp();
  process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    const cause = err?.cause?.message || err?.cause?.code;
    const msg = err?.message || String(err);
    console.error('[ERROR]', cause ? `${msg} (${cause})` : msg);
    process.exit(1);
  });
}
