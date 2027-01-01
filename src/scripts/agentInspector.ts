import fs from 'fs';
import os from 'os';
import path from 'path';
import { getBrainHooksDir, getBrainMcpDir } from '../lib/brainHome';
import { getAppVersion } from '../lib/version';
import {
  BRAIN_BLOCK_REGEX,
  CLAUDE_HOOK_EVENTS,
  findClaudeHookIndex,
  formatNodeHookCommand,
  generateBrainRuleBlock,
  getAgentsMarkerPath,
  installAgentIntegration,
  parseCodexNeuralbrainMcp,
  readAgentsMarker,
  resolveApiKey,
  resolveApiUrl,
  type GlobalAgentTarget,
} from './installAgent';

export const GLOBAL_AGENT_TARGETS: readonly GlobalAgentTarget[] = [
  'antigravity',
  'claude',
  'cursor',
  'codex',
] as const;

export type AgentStatus = 'not_installed' | 'not_configured' | 'ok' | 'drifted';

export type DriftReason =
  | 'version-bump'
  | 'hooks-stale'
  | 'runtime-stale'
  | 'skills-stale'
  | 'rules-stale'
  | 'api-key-changed'
  | 'missing-config';

export interface AgentDriftItem {
  path: string;
  reason: DriftReason;
  detail: string;
}

export interface AgentInspectionEntry {
  target: GlobalAgentTarget;
  status: AgentStatus;
  enableHooks: boolean;
  enableHooksSource: 'marker' | 'fallback' | 'default';
  installedVersion: string | null;
  reasons: DriftReason[];
  items: AgentDriftItem[];
  apiKeyRemovalWarning: boolean;
}

export interface RuntimeInspectionEntry {
  target: 'runtime';
  status: 'ok' | 'not_configured' | 'drifted';
  reasons: DriftReason[];
  items: AgentDriftItem[];
}

export interface AgentInspectionReport {
  appVersion: string;
  homeDir: string;
  agents: Record<GlobalAgentTarget, AgentInspectionEntry>;
  runtime: RuntimeInspectionEntry;
  hasDrift: boolean;
  warnings: string[];
}

export interface InspectAgentOptions {
  homeDir?: string;
  brainRepoDir?: string;
  apiUrl?: string;
  apiKey?: string;
}

export interface SyncAgentOptions extends InspectAgentOptions {
  /** When true, computes targets and warnings without writing any files. */
  dryRun?: boolean;
  /** Invoked immediately before writing files (not called on dryRun or no-op). */
  onBeforeWrite?: (warnings: string[], targets: GlobalAgentTarget[]) => void;
}

export interface SyncAgentResult {
  before: AgentInspectionReport;
  after: AgentInspectionReport;
  syncedTargets: GlobalAgentTarget[];
  warnings: string[];
  dryRun: boolean;
  ok: boolean;
  refused?: boolean;
}

const API_KEY_REMOVAL_WARNING =
  'Installed config contains an API key, but no BRAIN_API_KEY is currently resolved; running sync would remove the key.';

const CLOSE_EDITORS_WARNING =
  'Close Claude Code / Cursor before syncing (sync rewrites ~/.claude.json and MCP config files).';

function readJsonSafe(filePath: string): any | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!deepEqual(objA[key], objB[key])) return false;
  }
  return true;
}

function isDirNonEmpty(dirPath: string): boolean {
  try {
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
      return false;
    }
    return fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

function fileMatchesRuleBlockRegex(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    return BRAIN_BLOCK_REGEX.test(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return false;
  }
}

function pathExistsOrSymlink(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function listClaudeHookList(settings: any, event: string): any[] {
  return settings && settings.hooks && Array.isArray(settings.hooks[event])
    ? settings.hooks[event]
    : [];
}

function hasAnyClaudeBrainHook(settings: any): boolean {
  if (!settings || typeof settings !== 'object') return false;
  for (const { event, script } of CLAUDE_HOOK_EVENTS) {
    if (findClaudeHookIndex(listClaudeHookList(settings, event), script) >= 0) {
      return true;
    }
  }
  return false;
}

function buildExpectedAntigravityHooks(hooksDir: string, enableHooks: boolean) {
  return {
    enabled: enableHooks,
    SessionStart: [
      {
        type: 'command',
        command: formatNodeHookCommand(path.join(hooksDir, 'sessionStart.js')),
        timeout: 30,
      },
    ],
    PostToolUse: [
      {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command: formatNodeHookCommand(path.join(hooksDir, 'postToolUse.js')),
            timeout: 30,
          },
        ],
      },
    ],
    Stop: [
      {
        type: 'command',
        command: formatNodeHookCommand(path.join(hooksDir, 'sessionStop.js')),
        timeout: 30,
      },
    ],
  };
}

function detectPresence(homeDir: string): Record<GlobalAgentTarget, { dirPresent: boolean; configured: boolean }> {
  const geminiDir = path.join(homeDir, '.gemini');
  const pluginDir = path.join(geminiDir, 'config', 'plugins', 'neuralbrain');
  const geminiMd = path.join(geminiDir, 'GEMINI.md');
  const antigravityDirPresent = fs.existsSync(geminiDir);
  const antigravityConfigured =
    fs.existsSync(pluginDir) || fileMatchesRuleBlockRegex(geminiMd);

  const claudeDir = path.join(homeDir, '.claude');
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const claudeSettingsPath = path.join(claudeDir, 'settings.json');
  const claudeMd = path.join(claudeDir, 'CLAUDE.md');
  const claudeJson = readJsonSafe(claudeJsonPath);
  const claudeSettings = readJsonSafe(claudeSettingsPath);
  const claudeDirPresent = fs.existsSync(claudeDir) || fs.existsSync(claudeJsonPath);
  const claudeConfigured =
    Boolean(claudeJson?.mcpServers?.neuralbrain) ||
    hasAnyClaudeBrainHook(claudeSettings) ||
    fileMatchesRuleBlockRegex(claudeMd) ||
    pathExistsOrSymlink(path.join(claudeDir, 'skills', 'brain-memory'));

  const cursorDir = path.join(homeDir, '.cursor');
  const cursorMcpPath = path.join(cursorDir, 'mcp.json');
  const cursorJson = readJsonSafe(cursorMcpPath);
  const cursorDirPresent = fs.existsSync(cursorDir);
  const cursorConfigured = Boolean(cursorJson?.mcpServers?.neuralbrain);

  const codexDir = path.join(homeDir, '.codex');
  const codexConfigPath = path.join(codexDir, 'config.toml');
  const codexAgentsMd = path.join(codexDir, 'AGENTS.md');
  const codexDirPresent = fs.existsSync(codexDir);
  const codexToml = fs.existsSync(codexConfigPath)
    ? fs.readFileSync(codexConfigPath, 'utf8')
    : '';
  const codexConfigured =
    Boolean(parseCodexNeuralbrainMcp(codexToml)) || fileMatchesRuleBlockRegex(codexAgentsMd);

  return {
    antigravity: { dirPresent: antigravityDirPresent, configured: antigravityConfigured },
    claude: { dirPresent: claudeDirPresent, configured: claudeConfigured },
    cursor: { dirPresent: cursorDirPresent, configured: cursorConfigured },
    codex: { dirPresent: codexDirPresent, configured: codexConfigured },
  };
}

function resolveEnableHooks(
  target: GlobalAgentTarget,
  homeDir: string,
  marker: ReturnType<typeof readAgentsMarker>
): { enableHooks: boolean; source: 'marker' | 'fallback' | 'default' } {
  const markerEntry = marker?.agents[target];
  if (markerEntry) {
    return { enableHooks: markerEntry.enableHooks, source: 'marker' };
  }

  const hooksDir = getBrainHooksDir(homeDir);
  if (target === 'antigravity') {
    const hooksPath = path.join(homeDir, '.gemini', 'config', 'plugins', 'neuralbrain', 'hooks.json');
    const parsed = readJsonSafe(hooksPath);
    if (parsed?.neuralbrain?.enabled === false) {
      return { enableHooks: false, source: 'fallback' };
    }
    return { enableHooks: true, source: 'default' };
  }

  if (target === 'claude') {
    const settingsPath = path.join(homeDir, '.claude', 'settings.json');
    const settings = readJsonSafe(settingsPath);
    if (!hasAnyClaudeBrainHook(settings) && !isDirNonEmpty(hooksDir)) {
      return { enableHooks: false, source: 'fallback' };
    }
    return { enableHooks: true, source: 'default' };
  }

  // Cursor does not store hooks in ~/.cursor/mcp.json; infer false only when hooks dir is absent/empty.
  if (!isDirNonEmpty(hooksDir)) {
    return { enableHooks: false, source: 'fallback' };
  }
  return { enableHooks: true, source: 'default' };
}

function classifyRuleBlockFile(filePath: string, isCreated: boolean): AgentDriftItem | null {
  if (isCreated || !fs.existsSync(filePath)) {
    return { path: filePath, reason: 'rules-stale', detail: 'missing neuralbrain rule block' };
  }
  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { path: filePath, reason: 'rules-stale', detail: 'unreadable rule file' };
  }
  const match = content.match(BRAIN_BLOCK_REGEX);
  const expectedBlock = generateBrainRuleBlock();
  if (!match) {
    return { path: filePath, reason: 'rules-stale', detail: 'missing neuralbrain rule block' };
  }
  if (match[0] !== expectedBlock) {
    return { path: filePath, reason: 'rules-stale', detail: 'rule block content differs' };
  }
  return null;
}

function classifyStdioMcpFile(
  filePath: string,
  expectedApiUrl: string,
  expectedApiKey: string | undefined,
  isCreated: boolean
): { items: AgentDriftItem[]; apiKeyRemovalWarning: boolean } {
  if (isCreated || !fs.existsSync(filePath)) {
    return {
      items: [{ path: filePath, reason: 'missing-config', detail: 'missing MCP configuration file' }],
      apiKeyRemovalWarning: false,
    };
  }
  const parsed = readJsonSafe(filePath);
  const existing = parsed?.mcpServers?.neuralbrain;
  if (!existing || typeof existing !== 'object') {
    return {
      items: [{ path: filePath, reason: 'missing-config', detail: 'missing neuralbrain MCP entry' }],
      apiKeyRemovalWarning: false,
    };
  }
  const expected = {
    command: 'neuralbrain',
    args: ['mcp'],
    env: {
      BRAIN_API_URL: expectedApiUrl,
      ...(expectedApiKey ? { BRAIN_API_KEY: expectedApiKey } : {}),
    },
  };
  if (deepEqual(existing, expected)) {
    return { items: [], apiKeyRemovalWarning: false };
  }

  const existingEnv = existing.env && typeof existing.env === 'object' ? { ...existing.env } : {};
  const expectedEnv = { ...expected.env } as Record<string, string>;
  const existingKey =
    typeof existingEnv.BRAIN_API_KEY === 'string' && existingEnv.BRAIN_API_KEY.trim().length > 0
      ? existingEnv.BRAIN_API_KEY
      : undefined;
  const expectedKey = expectedApiKey && expectedApiKey.trim().length > 0 ? expectedApiKey : undefined;

  delete existingEnv.BRAIN_API_KEY;
  delete expectedEnv.BRAIN_API_KEY;

  const existingWithoutKey = { ...existing, env: existingEnv };
  const expectedWithoutKey = { ...expected, env: expectedEnv };

  const items: AgentDriftItem[] = [];
  let apiKeyRemovalWarning = false;

  if (!deepEqual(existingWithoutKey, expectedWithoutKey)) {
    items.push({ path: filePath, reason: 'missing-config', detail: 'neuralbrain MCP entry differs' });
  }

  if (existingKey !== expectedKey) {
    apiKeyRemovalWarning = Boolean(existingKey && !expectedKey);
    items.push({
      path: filePath,
      reason: 'api-key-changed',
      detail: apiKeyRemovalWarning
        ? 'API key present in config but absent from current environment'
        : 'API key differs from current environment',
    });
  }

  return { items, apiKeyRemovalWarning };
}

function classifyAntigravityMcpFile(
  filePath: string,
  expectedApiUrl: string,
  expectedApiKey: string | undefined,
  isCreated: boolean
): { items: AgentDriftItem[]; apiKeyRemovalWarning: boolean } {
  if (isCreated || !fs.existsSync(filePath)) {
    return {
      items: [{ path: filePath, reason: 'missing-config', detail: 'missing Antigravity MCP config' }],
      apiKeyRemovalWarning: false,
    };
  }
  const parsed = readJsonSafe(filePath);
  const existing = parsed?.mcpServers?.neuralbrain;
  if (!existing || typeof existing !== 'object') {
    return {
      items: [{ path: filePath, reason: 'missing-config', detail: 'missing neuralbrain MCP entry' }],
      apiKeyRemovalWarning: false,
    };
  }
  const expectedMcpUrl = `${expectedApiUrl.replace(/\/+$/, '')}/mcp`;
  const expected = {
    serverUrl: expectedMcpUrl,
    ...(expectedApiKey ? { headers: { Authorization: `Bearer ${expectedApiKey}` } } : {}),
  };
  if (deepEqual(existing, expected)) {
    return { items: [], apiKeyRemovalWarning: false };
  }

  const existingAuth =
    existing.headers && typeof existing.headers === 'object' && typeof existing.headers.Authorization === 'string'
      ? existing.headers.Authorization
      : undefined;
  const expectedAuth = expectedApiKey ? `Bearer ${expectedApiKey}` : undefined;

  const existingWithoutAuth = { ...existing };
  if (existingWithoutAuth.headers && typeof existingWithoutAuth.headers === 'object') {
    const restHeaders = { ...existingWithoutAuth.headers };
    delete restHeaders.Authorization;
    if (Object.keys(restHeaders).length === 0) {
      delete existingWithoutAuth.headers;
    } else {
      existingWithoutAuth.headers = restHeaders;
    }
  }
  const expectedWithoutAuth = { serverUrl: expectedMcpUrl };

  const items: AgentDriftItem[] = [];
  let apiKeyRemovalWarning = false;

  if (!deepEqual(existingWithoutAuth, expectedWithoutAuth)) {
    items.push({ path: filePath, reason: 'missing-config', detail: 'neuralbrain MCP entry differs' });
  }

  if (existingAuth !== expectedAuth) {
    apiKeyRemovalWarning = Boolean(existingAuth && !expectedAuth);
    items.push({
      path: filePath,
      reason: 'api-key-changed',
      detail: apiKeyRemovalWarning
        ? 'API key present in config but absent from current environment'
        : 'API key differs from current environment',
    });
  }

  return { items, apiKeyRemovalWarning };
}

function classifyAntigravityPluginManifest(
  filePath: string,
  expectedVersion: string,
  isCreated: boolean
): AgentDriftItem | null {
  if (isCreated || !fs.existsSync(filePath)) {
    return { path: filePath, reason: 'missing-config', detail: 'missing Antigravity plugin.json' };
  }
  const existing = readJsonSafe(filePath);
  if (!existing || typeof existing !== 'object') {
    return { path: filePath, reason: 'missing-config', detail: 'unreadable plugin.json' };
  }
  const expected = {
    name: 'neuralbrain',
    displayName: 'neuralbrain',
    version: expectedVersion,
    description: 'neuralbrain persistent memory service integration for Antigravity',
  };
  if (deepEqual(existing, expected)) {
    return null;
  }
  const { version: existingVersion, ...existingRest } = existing;
  const { version: _expectedVer, ...expectedRest } = expected;
  if (deepEqual(existingRest, expectedRest) && existingVersion !== expectedVersion) {
    return {
      path: filePath,
      reason: 'version-bump',
      detail: `plugin version ${String(existingVersion ?? 'unknown')} -> ${expectedVersion}`,
    };
  }
  return { path: filePath, reason: 'missing-config', detail: 'plugin.json manifest differs' };
}

function classifyAntigravityHooksFile(
  filePath: string,
  hooksDir: string,
  enableHooks: boolean,
  isCreated: boolean
): AgentDriftItem | null {
  if (isCreated || !fs.existsSync(filePath)) {
    return { path: filePath, reason: 'hooks-stale', detail: 'missing Antigravity hooks.json' };
  }
  const parsed = readJsonSafe(filePath);
  const existing = parsed?.neuralbrain;
  const expected = buildExpectedAntigravityHooks(hooksDir, enableHooks);
  if (deepEqual(existing, expected)) {
    return null;
  }
  return { path: filePath, reason: 'hooks-stale', detail: 'Antigravity hooks configuration differs' };
}

function classifyClaudeSettingsFile(
  filePath: string,
  hooksDir: string,
  isCreated: boolean
): AgentDriftItem | null {
  if (isCreated || !fs.existsSync(filePath)) {
    return { path: filePath, reason: 'hooks-stale', detail: 'missing Claude settings.json hooks' };
  }
  const settings = readJsonSafe(filePath);
  if (!settings || typeof settings !== 'object') {
    return { path: filePath, reason: 'hooks-stale', detail: 'unreadable Claude settings.json' };
  }
  for (const { event, script, matcher } of CLAUDE_HOOK_EVENTS) {
    const list = listClaudeHookList(settings, event);
    const idx = findClaudeHookIndex(list, script);
    const expectedEntry = {
      matcher,
      hooks: [
        {
          type: 'command',
          command: formatNodeHookCommand(path.join(hooksDir, script)),
          timeout: 30,
        },
      ],
    };
    if (idx < 0 || !deepEqual(list[idx], expectedEntry)) {
      return {
        path: filePath,
        reason: 'hooks-stale',
        detail: `Claude hook entry for ${event} (${script}) missing or outdated`,
      };
    }
  }
  return null;
}

function addUniqueReason(list: DriftReason[], reason: DriftReason): void {
  if (!list.includes(reason)) {
    list.push(reason);
  }
}

function isWithinDir(filePath: string, dirPath: string): boolean {
  const rel = path.relative(path.resolve(dirPath), path.resolve(filePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function classifyCodexConfigFile(
  filePath: string,
  expectedApiUrl: string,
  expectedApiKey: string | undefined,
  isCreated: boolean
): { items: AgentDriftItem[]; apiKeyRemovalWarning: boolean } {
  const items: AgentDriftItem[] = [];
  if (isCreated) {
    return {
      items: [
        {
          path: filePath,
          reason: 'missing-config',
          detail: 'Codex config.toml missing [mcp_servers.neuralbrain]',
        },
      ],
      apiKeyRemovalWarning: false,
    };
  }
  const content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const parsed = parseCodexNeuralbrainMcp(content);
  if (!parsed) {
    return {
      items: [
        {
          path: filePath,
          reason: 'missing-config',
          detail: 'Codex config.toml missing [mcp_servers.neuralbrain] section',
        },
      ],
      apiKeyRemovalWarning: false,
    };
  }

  const installedUrl = parsed.env.BRAIN_API_URL;
  if (installedUrl !== expectedApiUrl) {
    items.push({
      path: filePath,
      reason: 'missing-config',
      detail: `BRAIN_API_URL changed from '${installedUrl ?? ''}' to '${expectedApiUrl}'`,
    });
  }

  const installedKey = parsed.env.BRAIN_API_KEY;
  let apiKeyRemovalWarning = false;
  if (installedKey && !expectedApiKey) {
    apiKeyRemovalWarning = true;
    items.push({
      path: filePath,
      reason: 'api-key-changed',
      detail: 'BRAIN_API_KEY would be removed from Codex config.toml',
    });
  } else if ((installedKey ?? '') !== (expectedApiKey ?? '')) {
    items.push({
      path: filePath,
      reason: 'api-key-changed',
      detail: 'BRAIN_API_KEY in Codex config.toml differs from resolved key',
    });
  }

  if (parsed.command !== 'node' || !Array.isArray(parsed.args) || parsed.args.length === 0) {
    items.push({
      path: filePath,
      reason: 'runtime-stale',
      detail: 'Codex MCP server command/args differ from expected runtime',
    });
  }

  return { items, apiKeyRemovalWarning };
}

/**
 * Inspects global coding-agent integrations (Antigravity, Claude Code, Cursor, Codex)
 * and shared runtime files (~/.neuralbrain/hooks, mcp/server.js, ~/.agents/skills)
 * using zero-mutation dry-runs plus semantic JSON comparison.
 */
export function inspectAgentIntegrations(options: InspectAgentOptions = {}): AgentInspectionReport {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const brainRepoDir = path.resolve(options.brainRepoDir || path.resolve(__dirname, '../..'));
  const appVersion = getAppVersion();
  const apiUrl = resolveApiUrl(
    { apiUrl: options.apiUrl },
    brainRepoDir,
    undefined,
    homeDir
  );
  const apiKey = resolveApiKey(
    { apiKey: options.apiKey },
    brainRepoDir,
    undefined,
    homeDir
  );
  const marker = readAgentsMarker(homeDir);
  const presence = detectPresence(homeDir);
  const hooksDir = getBrainHooksDir(homeDir);
  const mcpDir = getBrainMcpDir(homeDir);
  const canonicalSkillsDir = path.join(homeDir, '.agents', 'skills');
  const markerPath = path.resolve(getAgentsMarkerPath(homeDir));

  const agents: Record<GlobalAgentTarget, AgentInspectionEntry> = {
    antigravity: {
      target: 'antigravity',
      status: presence.antigravity.dirPresent ? 'not_configured' : 'not_installed',
      enableHooks: true,
      enableHooksSource: 'default',
      installedVersion: marker?.agents.antigravity?.installedVersion ?? null,
      reasons: [],
      items: [],
      apiKeyRemovalWarning: false,
    },
    claude: {
      target: 'claude',
      status: presence.claude.dirPresent ? 'not_configured' : 'not_installed',
      enableHooks: true,
      enableHooksSource: 'default',
      installedVersion: marker?.agents.claude?.installedVersion ?? null,
      reasons: [],
      items: [],
      apiKeyRemovalWarning: false,
    },
    cursor: {
      target: 'cursor',
      status: presence.cursor.dirPresent ? 'not_configured' : 'not_installed',
      enableHooks: true,
      enableHooksSource: 'default',
      installedVersion: marker?.agents.cursor?.installedVersion ?? null,
      reasons: [],
      items: [],
      apiKeyRemovalWarning: false,
    },
    codex: {
      target: 'codex',
      status: presence.codex.dirPresent ? 'not_configured' : 'not_installed',
      enableHooks: true,
      enableHooksSource: 'default',
      installedVersion: marker?.agents.codex?.installedVersion ?? null,
      reasons: [],
      items: [],
      apiKeyRemovalWarning: false,
    },
  };

  const configuredTargets: GlobalAgentTarget[] = [];
  for (const target of GLOBAL_AGENT_TARGETS) {
    const resolvedHooks = resolveEnableHooks(target, homeDir, marker);
    agents[target].enableHooks = resolvedHooks.enableHooks;
    agents[target].enableHooksSource = resolvedHooks.source;
    if (presence[target].configured) {
      configuredTargets.push(target);
      agents[target].status = 'ok';
    }
  }

  const runtime: RuntimeInspectionEntry = {
    target: 'runtime',
    status: configuredTargets.length > 0 ? 'ok' : 'not_configured',
    reasons: [],
    items: [],
  };

  const warnings: string[] = [];

  if (configuredTargets.length === 0) {
    return {
      appVersion,
      homeDir,
      agents,
      runtime,
      hasDrift: false,
      warnings,
    };
  }

  // Group configured targets by resolved enableHooks so mixed --no-hooks setups
  // never cause false drift. In the common case (all match), only one dry-run executes.
  const hooksTrueTargets = configuredTargets.filter((t) => agents[t].enableHooks);
  const hooksFalseTargets = configuredTargets.filter((t) => !agents[t].enableHooks);

  const createdSet = new Set<string>();
  const modifiedSet = new Set<string>();
  const runDry = (targets: GlobalAgentTarget[], enableHooks: boolean) => {
    const dryReport = installAgentIntegration({
      homeDir,
      brainRepoDir,
      apiUrl,
      apiKey,
      targets,
      enableHooks,
      replaceAgentMemory: false,
      dryRun: true,
    });
    for (const p of dryReport.createdFiles) createdSet.add(path.resolve(p));
    for (const p of dryReport.modifiedFiles) modifiedSet.add(path.resolve(p));
  };

  if (hooksTrueTargets.length > 0) {
    runDry(hooksTrueTargets, true);
  }
  if (hooksFalseTargets.length > 0) {
    runDry(hooksFalseTargets, false);
  }

  // Normalize sets so a file is never classified twice.
  for (const p of createdSet) {
    modifiedSet.delete(p);
  }

  const allChanged = new Set<string>([...createdSet, ...modifiedSet]);
  allChanged.delete(markerPath);

  const geminiDir = path.join(homeDir, '.gemini');
  const pluginDir = path.join(geminiDir, 'config', 'plugins', 'neuralbrain');
  const pluginManifestPath = path.resolve(path.join(pluginDir, 'plugin.json'));
  const pluginMcpPath = path.resolve(path.join(pluginDir, 'mcp_config.json'));
  const pluginHooksPath = path.resolve(path.join(pluginDir, 'hooks.json'));
  const pluginRulesPath = path.resolve(path.join(pluginDir, 'rules', 'AGENTS.md'));
  const pluginSkillsDir = path.join(pluginDir, 'skills');
  const geminiMdPath = path.resolve(path.join(geminiDir, 'GEMINI.md'));

  const claudeDir = path.join(homeDir, '.claude');
  const claudeJsonPath = path.resolve(path.join(homeDir, '.claude.json'));
  const claudeSettingsPath = path.resolve(path.join(claudeDir, 'settings.json'));
  const claudeMdPath = path.resolve(path.join(claudeDir, 'CLAUDE.md'));
  const claudeSkillsDir = path.join(claudeDir, 'skills');

  const cursorDir = path.join(homeDir, '.cursor');
  const cursorMcpPath = path.resolve(path.join(cursorDir, 'mcp.json'));

  const codexDir = path.join(homeDir, '.codex');
  const codexConfigPath = path.resolve(path.join(codexDir, 'config.toml'));
  const codexAgentsMdPath = path.resolve(path.join(codexDir, 'AGENTS.md'));

  const recordAgentItem = (target: GlobalAgentTarget, item: AgentDriftItem) => {
    const entry = agents[target];
    entry.items.push(item);
    addUniqueReason(entry.reasons, item.reason);
    entry.status = 'drifted';
  };

  const recordRuntimeItem = (item: AgentDriftItem) => {
    runtime.items.push(item);
    addUniqueReason(runtime.reasons, item.reason);
    runtime.status = 'drifted';
  };

  for (const filePath of [...allChanged].sort()) {
    const isCreated = createdSet.has(filePath);

    // Shared runtime files (~/.neuralbrain/hooks/*, mcp/server.js, ~/.agents/skills/*)
    if (isWithinDir(filePath, hooksDir) || isWithinDir(filePath, mcpDir)) {
      recordRuntimeItem({
        path: filePath,
        reason: 'runtime-stale',
        detail: isCreated ? 'missing shared runtime file' : 'shared runtime file outdated',
      });
      continue;
    }
    if (isWithinDir(filePath, canonicalSkillsDir)) {
      recordRuntimeItem({
        path: filePath,
        reason: 'skills-stale',
        detail: isCreated ? 'missing canonical skill file' : 'canonical skill file outdated',
      });
      continue;
    }

    // Antigravity
    if (isWithinDir(filePath, geminiDir)) {
      if (filePath === pluginManifestPath) {
        const item = classifyAntigravityPluginManifest(filePath, appVersion, isCreated);
        if (item) recordAgentItem('antigravity', item);
      } else if (filePath === pluginMcpPath) {
        const res = classifyAntigravityMcpFile(filePath, apiUrl, apiKey, isCreated);
        for (const item of res.items) recordAgentItem('antigravity', item);
        if (res.apiKeyRemovalWarning) {
          agents.antigravity.apiKeyRemovalWarning = true;
          warnings.push(`antigravity: ${API_KEY_REMOVAL_WARNING}`);
        }
      } else if (filePath === pluginHooksPath) {
        const item = classifyAntigravityHooksFile(
          filePath,
          hooksDir,
          agents.antigravity.enableHooks,
          isCreated
        );
        if (item) recordAgentItem('antigravity', item);
      } else if (filePath === pluginRulesPath || filePath === geminiMdPath) {
        const item = classifyRuleBlockFile(filePath, isCreated);
        if (item) recordAgentItem('antigravity', item);
      } else if (isWithinDir(filePath, pluginSkillsDir)) {
        recordAgentItem('antigravity', {
          path: filePath,
          reason: 'skills-stale',
          detail: isCreated ? 'missing Antigravity skill link' : 'Antigravity skill link outdated',
        });
      } else {
        recordAgentItem('antigravity', {
          path: filePath,
          reason: 'missing-config',
          detail: isCreated ? 'missing Antigravity config file' : 'Antigravity config file differs',
        });
      }
      continue;
    }

    // Claude Code
    if (filePath === claudeJsonPath) {
      const res = classifyStdioMcpFile(filePath, apiUrl, apiKey, isCreated);
      for (const item of res.items) recordAgentItem('claude', item);
      if (res.apiKeyRemovalWarning) {
        agents.claude.apiKeyRemovalWarning = true;
        warnings.push(`claude: ${API_KEY_REMOVAL_WARNING}`);
      }
      continue;
    }
    if (isWithinDir(filePath, claudeDir)) {
      if (filePath === claudeSettingsPath) {
        const item = classifyClaudeSettingsFile(filePath, hooksDir, isCreated);
        if (item) recordAgentItem('claude', item);
      } else if (filePath === claudeMdPath) {
        const item = classifyRuleBlockFile(filePath, isCreated);
        if (item) recordAgentItem('claude', item);
      } else if (isWithinDir(filePath, claudeSkillsDir)) {
        recordAgentItem('claude', {
          path: filePath,
          reason: 'skills-stale',
          detail: isCreated ? 'missing Claude skill link' : 'Claude skill link outdated',
        });
      } else {
        recordAgentItem('claude', {
          path: filePath,
          reason: 'missing-config',
          detail: isCreated ? 'missing Claude config file' : 'Claude config file differs',
        });
      }
      continue;
    }

    // Cursor
    if (filePath === cursorMcpPath || isWithinDir(filePath, cursorDir)) {
      const res = classifyStdioMcpFile(filePath, apiUrl, apiKey, isCreated);
      for (const item of res.items) recordAgentItem('cursor', item);
      if (res.apiKeyRemovalWarning) {
        agents.cursor.apiKeyRemovalWarning = true;
        warnings.push(`cursor: ${API_KEY_REMOVAL_WARNING}`);
      }
      continue;
    }

    // Codex
    if (filePath === codexConfigPath) {
      const res = classifyCodexConfigFile(filePath, apiUrl, apiKey, isCreated);
      for (const item of res.items) recordAgentItem('codex', item);
      if (res.apiKeyRemovalWarning) {
        agents.codex.apiKeyRemovalWarning = true;
        warnings.push(`codex: ${API_KEY_REMOVAL_WARNING}`);
      }
      continue;
    }
    if (filePath === codexAgentsMdPath) {
      const item = classifyRuleBlockFile(filePath, isCreated);
      if (item) recordAgentItem('codex', item);
      continue;
    }
  }

  const hasDrift =
    GLOBAL_AGENT_TARGETS.some((t) => agents[t].status === 'drifted') ||
    runtime.status === 'drifted';

  return {
    appVersion,
    homeDir,
    agents,
    runtime,
    hasDrift,
    warnings,
  };
}

function formatStatusLabel(status: AgentStatus, reasons: DriftReason[]): string {
  if (status === 'not_installed') return 'not installed';
  if (status === 'not_configured') return 'not configured';
  if (status === 'drifted') {
    return reasons.length > 0 ? `drifted (${reasons.join(', ')})` : 'drifted';
  }
  return 'ok';
}

/**
 * Formats a concise single-line summary for `neuralbrain status`:
 * e.g. `Agents: claude ok, antigravity drifted (version-bump), cursor not configured`
 */
export function formatAgentsSummaryLine(report: AgentInspectionReport): string {
  const parts = GLOBAL_AGENT_TARGETS.map((target) => {
    const entry = report.agents[target];
    return `${target} ${formatStatusLabel(entry.status, entry.reasons)}`;
  });
  if (report.runtime.status === 'drifted') {
    parts.push(`runtime ${formatStatusLabel('drifted', report.runtime.reasons)}`);
  }
  return `Agents: ${parts.join(', ')}`;
}

/**
 * Selectively syncs drifted global agent integrations (and shared runtime files),
 * preserving unrelated MCP servers and rule content (`replaceAgentMemory: false`),
 * then re-inspects to verify everything is `ok`.
 */
export function syncAgentIntegrations(options: SyncAgentOptions = {}): SyncAgentResult {
  const dryRun = Boolean(options.dryRun);
  const before = inspectAgentIntegrations(options);
  const warnings = [...before.warnings];

  const targetsToSync = new Set<GlobalAgentTarget>();
  for (const target of GLOBAL_AGENT_TARGETS) {
    if (before.agents[target].status === 'drifted') {
      targetsToSync.add(target);
    }
  }

  if (before.runtime.status === 'drifted') {
    const configured = GLOBAL_AGENT_TARGETS.filter(
      (t) => before.agents[t].status === 'ok' || before.agents[t].status === 'drifted'
    );
    if (before.runtime.reasons.includes('skills-stale')) {
      // Include every configured skill-bearing target so copied skill directories
      // (used where symlinks are unavailable) converge in a single sync pass.
      for (const t of configured) {
        if (t === 'antigravity' || t === 'claude') {
          targetsToSync.add(t);
        }
      }
    }
    const needsHooks = before.runtime.reasons.includes('runtime-stale');
    if (needsHooks) {
      const hooksTargets = configured.filter((t) => before.agents[t].enableHooks);
      for (const t of hooksTargets) {
        targetsToSync.add(t);
      }
    }
    if (targetsToSync.size === 0 && configured.length > 0) {
      targetsToSync.add(configured[0]);
    }
  }

  const syncedTargets = [...targetsToSync];
  if (syncedTargets.length === 0) {
    return {
      before,
      after: before,
      syncedTargets: [],
      warnings,
      dryRun,
      ok: !before.hasDrift,
    };
  }

  if (
    !options.apiKey?.trim() &&
    warnings.some((w) => w.includes(API_KEY_REMOVAL_WARNING))
  ) {
    warnings.unshift(
      'Refusing to sync: BRAIN_API_KEY could not be resolved, so syncing would remove existing API keys from installed agent configs. Set BRAIN_API_KEY in ~/.neuralbrain/.env (or pass --api-key) and re-run.'
    );
    return {
      before,
      after: before,
      syncedTargets: [],
      warnings,
      dryRun,
      ok: false,
      refused: true,
    };
  }

  warnings.unshift(CLOSE_EDITORS_WARNING);

  if (dryRun) {
    return {
      before,
      after: before,
      syncedTargets,
      warnings,
      dryRun: true,
      ok: !before.hasDrift,
    };
  }

  options.onBeforeWrite?.(warnings, syncedTargets);

  const hooksTrue = syncedTargets.filter((t) => before.agents[t].enableHooks);
  const hooksFalse = syncedTargets.filter((t) => !before.agents[t].enableHooks);

  const runSync = (targets: GlobalAgentTarget[], enableHooks: boolean) => {
    installAgentIntegration({
      homeDir: before.homeDir,
      brainRepoDir: options.brainRepoDir,
      apiUrl: options.apiUrl,
      apiKey: options.apiKey,
      targets,
      enableHooks,
      replaceAgentMemory: false,
      dryRun: false,
    });
  };

  if (hooksTrue.length > 0) {
    runSync(hooksTrue, true);
  }
  if (hooksFalse.length > 0) {
    runSync(hooksFalse, false);
  }

  const after = inspectAgentIntegrations(options);
  return {
    before,
    after,
    syncedTargets,
    warnings,
    dryRun: false,
    ok: !after.hasDrift,
  };
}

export interface AgentCliRunnerOptions extends InspectAgentOptions {
  mode: 'check' | 'sync';
  dryRun?: boolean;
}

/**
 * Shared CLI runner for `neuralbrain install-agent --check` and `--sync`
 * (also invoked by `npm run install-agent -- --check|--sync`).
 * Returns the desired process exit code (0 = clean/synced, 1 = drift remains).
 */
export function runAgentCheckOrSyncCli(options: AgentCliRunnerOptions): number {
  if (options.mode === 'check') {
    const inspection = inspectAgentIntegrations(options);
    console.log(formatAgentsSummaryLine(inspection));
    for (const w of inspection.warnings) {
      console.warn(`Warning: ${w}`);
    }
    if (inspection.hasDrift) {
      console.log('Run `neuralbrain install-agent --sync` to update drifted integrations.');
      return 1;
    }
    return 0;
  }

  const warnedBeforeWrite = new Set<string>();
  const result = syncAgentIntegrations({
    homeDir: options.homeDir,
    brainRepoDir: options.brainRepoDir,
    apiUrl: options.apiUrl,
    apiKey: options.apiKey,
    dryRun: options.dryRun,
    onBeforeWrite: (preWarnings) => {
      for (const w of preWarnings) {
        console.warn(`Warning: ${w}`);
        warnedBeforeWrite.add(w);
      }
    },
  });

  for (const w of result.warnings) {
    if (!warnedBeforeWrite.has(w)) {
      console.warn(`Warning: ${w}`);
    }
  }

  if (result.refused) {
    console.error('Sync refused to avoid removing existing API keys from agent configs.');
    console.log(formatAgentsSummaryLine(result.before));
    return 1;
  }

  if (result.syncedTargets.length === 0) {
    console.log('All configured agent integrations are already in sync.');
    console.log(formatAgentsSummaryLine(result.after));
    return 0;
  }

  if (result.dryRun) {
    console.log(`Dry run: would sync targets: ${result.syncedTargets.join(', ')}`);
    console.log(formatAgentsSummaryLine(result.before));
    return 0;
  }

  console.log(`Synced targets: ${result.syncedTargets.join(', ')}`);
  console.log(formatAgentsSummaryLine(result.after));
  if (!result.ok) {
    console.error('Some agent integrations remain drifted after sync.');
    return 1;
  }
  return 0;
}
