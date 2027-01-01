import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  getAgentsMarkerPath,
  installAgentIntegration,
  readAgentsMarker,
} from '../../scripts/installAgent';
import {
  formatAgentsSummaryLine,
  inspectAgentIntegrations,
  syncAgentIntegrations,
} from '../../scripts/agentInspector';
import { cmdStatus } from '../../cli';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SKILLS_DIR = path.join(REPO_ROOT, 'plugin', 'skills');
const RULES_PATH = path.join(REPO_ROOT, 'plugin', 'rules', 'AGENTS.md');
const MCP_SERVER_PATH = path.join(REPO_ROOT, 'src', 'mcp', 'server.ts');

describe('Plugin skills structure, MCP tool coverage, and non-duplicating install', () => {
  const expectedSkills = ['brain-memory', 'digest', 'handoff', 'save', 'search'];

  test('All 5 expected skills exist with valid frontmatter, <100 lines, and local TROUBLESHOOTING.md', () => {
    const actualSkills = fs
      .readdirSync(SKILLS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    expect(actualSkills).toEqual(expectedSkills);

    for (const skill of actualSkills) {
      const skillMdPath = path.join(SKILLS_DIR, skill, 'SKILL.md');
      const troubleshootingPath = path.join(SKILLS_DIR, skill, 'TROUBLESHOOTING.md');

      expect(fs.existsSync(skillMdPath)).toBe(true);
      expect(fs.existsSync(troubleshootingPath)).toBe(true);

      const content = fs.readFileSync(skillMdPath, 'utf8');
      const lines = content.split('\n');
      expect(lines.length).toBeLessThanOrEqual(100);
      expect(content).toMatch(new RegExp(`^---[\\s\\S]*?name:\\s*${skill}\\b`, 'm'));
      expect(content).toMatch(/^---[\s\S]*?user-invocable:\s*(true|false)/m);
      expect(content).toMatch(/^---[\s\S]*?description:.*\bUse\b/m);
    }
  });

  test('Every MCP tool registered in src/mcp/server.ts is documented in REFERENCE.md and plugin/rules/AGENTS.md', () => {
    const serverSrc = fs.readFileSync(MCP_SERVER_PATH, 'utf8');
    const toolMatches = [...serverSrc.matchAll(/server\.tool\(\s*'([^']+)'/g)].map((m) => m[1]);
    expect(toolMatches.length).toBe(12);
    expect(toolMatches).toContain('brain_action_due');

    const referenceMd = fs.readFileSync(
      path.join(SKILLS_DIR, 'brain-memory', 'REFERENCE.md'),
      'utf8'
    );
    const rulesMd = fs.readFileSync(RULES_PATH, 'utf8');

    for (const toolName of toolMatches) {
      expect(referenceMd).toContain(`\`${toolName}\``);
      expect(rulesMd).toContain(`\`${toolName}\``);
    }
  });

  test('installAgentIntegration writes canonical skills once to .agents/skills and symlinks targets idempotently', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-skills-install-'));
    try {
      const homeDir = path.join(tmpRoot, 'home');
      const projectDir = path.join(tmpRoot, 'project');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(projectDir, { recursive: true });

      const report1 = installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        projectDir,
        global: true,
      });
      expect(report1.success).toBe(true);

      // Canonical global skills live once in ~/.agents/skills/
      for (const skill of expectedSkills) {
        const canonical = path.join(homeDir, '.agents', 'skills', skill, 'SKILL.md');
        expect(fs.existsSync(canonical)).toBe(true);

        const pluginLink = path.join(
          homeDir,
          '.gemini',
          'config',
          'plugins',
          'neuralbrain',
          'skills',
          skill
        );
        expect(fs.lstatSync(pluginLink).isSymbolicLink()).toBe(true);

        const claudeLink = path.join(homeDir, '.claude', 'skills', skill);
        expect(fs.lstatSync(claudeLink).isSymbolicLink()).toBe(true);

        const projGeminiLink = path.join(projectDir, '.gemini', 'skills', skill);
        expect(fs.lstatSync(projGeminiLink).isSymbolicLink()).toBe(true);
      }

      // Re-run should skip all skill files & symlinks (idempotent)
      const report2 = installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        projectDir,
        global: true,
      });
      expect(report2.createdFiles).toHaveLength(0);
      expect(report2.modifiedFiles).toHaveLength(0);
      expect(report2.skippedFiles.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('agentInspector, agents.json marker, copied skills, cmdStatus, and sync', () => {
  const originalEnv = { ...process.env };
  const API_URL = 'http://127.0.0.1:3737';

  function makeTempHome(): { tmpRoot: string; homeDir: string } {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-agent-inspector-'));
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    return { tmpRoot, homeDir };
  }

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  test('distinguishes not_installed vs not_configured vs ok', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    try {
      // Nothing exists yet → all not_installed
      const emptyReport = inspectAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
      });
      expect(emptyReport.hasDrift).toBe(false);
      expect(emptyReport.agents.antigravity.status).toBe('not_installed');
      expect(emptyReport.agents.claude.status).toBe('not_installed');
      expect(emptyReport.agents.cursor.status).toBe('not_installed');
      expect(emptyReport.runtime.status).toBe('not_configured');
      expect(formatAgentsSummaryLine(emptyReport)).toBe(
        'Agents: antigravity not installed, claude not installed, cursor not installed, codex not installed'
      );

      // Create ~/.cursor dir without neuralbrain entry → not_configured
      fs.mkdirSync(path.join(homeDir, '.cursor'), { recursive: true });
      fs.writeFileSync(
        path.join(homeDir, '.cursor', 'mcp.json'),
        JSON.stringify({ mcpServers: { other: { command: 'other', args: [] } } }, null, 2)
      );
      const unconfiguredReport = inspectAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
      });
      expect(unconfiguredReport.agents.cursor.status).toBe('not_configured');
      expect(unconfiguredReport.agents.claude.status).toBe('not_installed');
      expect(unconfiguredReport.hasDrift).toBe(false);
      expect(formatAgentsSummaryLine(unconfiguredReport)).toBe(
        'Agents: antigravity not installed, claude not installed, cursor not configured, codex not installed'
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('attributes shared stale hooks to runtime (not Cursor) when only Cursor is configured', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    try {
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        targets: ['cursor'],
        enableHooks: true,
      });

      const clean = inspectAgentIntegrations({ homeDir, brainRepoDir: REPO_ROOT, apiUrl: API_URL });
      expect(clean.agents.cursor.status).toBe('ok');
      expect(clean.runtime.status).toBe('ok');
      expect(clean.hasDrift).toBe(false);

      // Tamper with a shared hook file
      const hookPath = path.join(homeDir, '.neuralbrain', 'hooks', 'sessionStart.js');
      fs.writeFileSync(hookPath, '// stale hook\n', 'utf8');

      const drifted = inspectAgentIntegrations({ homeDir, brainRepoDir: REPO_ROOT, apiUrl: API_URL });
      expect(drifted.agents.cursor.status).toBe('ok');
      expect(drifted.runtime.status).toBe('drifted');
      expect(drifted.runtime.reasons).toContain('runtime-stale');
      expect(drifted.hasDrift).toBe(true);
      expect(formatAgentsSummaryLine(drifted)).toContain('cursor ok');
      expect(formatAgentsSummaryLine(drifted)).toContain('runtime drifted (runtime-stale)');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('ignores JSON reformatting, key reordering, and unrelated MCP servers', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    try {
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        targets: ['antigravity', 'claude', 'cursor'],
        enableHooks: true,
      });

      // Reformat ~/.claude.json with compact JSON, reversed keys, and an unrelated server
      const claudeJsonPath = path.join(homeDir, '.claude.json');
      fs.writeFileSync(
        claudeJsonPath,
        JSON.stringify({
          extraTopLevel: true,
          mcpServers: {
            unrelated: { command: 'echo', args: ['hi'] },
            neuralbrain: {
              env: { BRAIN_API_URL: API_URL },
              args: ['mcp'],
              command: 'neuralbrain',
            },
          },
        }),
        'utf8'
      );

      // Reformat ~/.cursor/mcp.json
      const cursorMcpPath = path.join(homeDir, '.cursor', 'mcp.json');
      fs.writeFileSync(
        cursorMcpPath,
        JSON.stringify({
          mcpServers: {
            other: { command: 'other', args: [] },
            neuralbrain: {
              env: { BRAIN_API_URL: API_URL },
              args: ['mcp'],
              command: 'neuralbrain',
            },
          },
        }),
        'utf8'
      );

      // Reformat Antigravity plugin.json & mcp_config.json
      const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'neuralbrain');
      const pluginJsonPath = path.join(pluginDir, 'plugin.json');
      const pluginManifest = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
      fs.writeFileSync(
        pluginJsonPath,
        JSON.stringify({
          description: pluginManifest.description,
          version: pluginManifest.version,
          displayName: pluginManifest.displayName,
          name: pluginManifest.name,
        }),
        'utf8'
      );

      const pluginMcpPath = path.join(pluginDir, 'mcp_config.json');
      fs.writeFileSync(
        pluginMcpPath,
        JSON.stringify({
          mcpServers: {
            extra: { serverUrl: 'http://127.0.0.1:9999/mcp' },
            neuralbrain: { serverUrl: `${API_URL}/mcp` },
          },
        }),
        'utf8'
      );

      const report = inspectAgentIntegrations({ homeDir, brainRepoDir: REPO_ROOT, apiUrl: API_URL });
      expect(report.hasDrift).toBe(false);
      expect(report.agents.antigravity.status).toBe('ok');
      expect(report.agents.claude.status).toBe('ok');
      expect(report.agents.cursor.status).toBe('ok');
      expect(report.runtime.status).toBe('ok');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('classifies Antigravity plugin.json version-only change as version-bump', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    try {
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        targets: ['antigravity'],
        enableHooks: true,
      });

      const manifestPath = path.join(
        homeDir,
        '.gemini',
        'config',
        'plugins',
        'neuralbrain',
        'plugin.json'
      );
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.version = '0.0.1';
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

      const report = inspectAgentIntegrations({ homeDir, brainRepoDir: REPO_ROOT, apiUrl: API_URL });
      expect(report.agents.antigravity.status).toBe('drifted');
      expect(report.agents.antigravity.reasons).toEqual(['version-bump']);
      expect(report.runtime.status).toBe('ok');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('merges per-agent agents.json markers without clobbering other agents and skips marker on dryRun', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    try {
      const markerPath = getAgentsMarkerPath(homeDir);

      // dryRun must NOT create agents.json
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        targets: ['claude'],
        enableHooks: true,
        dryRun: true,
      });
      expect(fs.existsSync(markerPath)).toBe(false);

      // Install Claude with hooks
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        targets: ['claude'],
        enableHooks: true,
      });

      // Install Cursor with --no-hooks (must preserve Claude's enableHooks: true)
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        targets: ['cursor'],
        enableHooks: false,
      });

      const marker = readAgentsMarker(homeDir);
      expect(marker).not.toBeNull();
      expect(marker?.agents.claude?.enableHooks).toBe(true);
      expect(marker?.agents.cursor?.enableHooks).toBe(false);
      // Never stores URLs or API keys
      const rawMarker = fs.readFileSync(markerPath, 'utf8');
      expect(rawMarker).not.toContain(API_URL);
      expect(rawMarker).not.toContain('apiKey');

      // Hand-remove Claude hooks while marker still says enableHooks: true → hooks-stale
      const claudeSettingsPath = path.join(homeDir, '.claude', 'settings.json');
      fs.writeFileSync(claudeSettingsPath, JSON.stringify({ hooks: {} }, null, 2), 'utf8');

      const report = inspectAgentIntegrations({ homeDir, brainRepoDir: REPO_ROOT, apiUrl: API_URL });
      expect(report.agents.claude.enableHooksSource).toBe('marker');
      expect(report.agents.claude.status).toBe('drifted');
      expect(report.agents.claude.reasons).toContain('hooks-stale');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('falls back to heuristic --no-hooks inference for Claude and Antigravity without marker', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    try {
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        targets: ['antigravity', 'claude'],
        enableHooks: false,
      });
      // Remove marker to simulate pre-NB-11 install
      fs.rmSync(getAgentsMarkerPath(homeDir), { force: true });

      const report = inspectAgentIntegrations({ homeDir, brainRepoDir: REPO_ROOT, apiUrl: API_URL });
      expect(report.agents.antigravity.enableHooks).toBe(false);
      expect(report.agents.antigravity.enableHooksSource).toBe('fallback');
      expect(report.agents.antigravity.status).toBe('ok');

      expect(report.agents.claude.enableHooks).toBe(false);
      expect(report.agents.claude.enableHooksSource).toBe('fallback');
      expect(report.agents.claude.status).toBe('ok');
      expect(report.hasDrift).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('reports api-key-changed on rotation and warns on empty key without leaking secrets', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    const oldSecret = 'nb-secret-old-value-99999';
    const newSecret = 'nb-secret-new-value-11111';
    try {
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        apiKey: oldSecret,
        targets: ['antigravity', 'claude', 'cursor'],
        enableHooks: true,
      });

      // Key rotation
      const rotated = inspectAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        apiKey: newSecret,
      });
      expect(rotated.agents.antigravity.reasons).toEqual(['api-key-changed']);
      expect(rotated.agents.claude.reasons).toEqual(['api-key-changed']);
      expect(rotated.agents.cursor.reasons).toEqual(['api-key-changed']);
      const rotatedText = JSON.stringify(rotated);
      expect(rotatedText).not.toContain(oldSecret);
      expect(rotatedText).not.toContain(newSecret);

      // Empty key when installed configs have a key → api-key-changed + removal warning
      delete process.env.BRAIN_API_KEY;
      const emptied = inspectAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
      });
      expect(emptied.agents.antigravity.apiKeyRemovalWarning).toBe(true);
      expect(emptied.agents.claude.apiKeyRemovalWarning).toBe(true);
      expect(emptied.agents.cursor.apiKeyRemovalWarning).toBe(true);
      expect(emptied.warnings.length).toBeGreaterThanOrEqual(3);
      const emptiedText = JSON.stringify(emptied);
      expect(emptiedText).not.toContain(oldSecret);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('treats byte-identical copied skill directory as ok and detects 1-file edit as skills-stale', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    try {
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        targets: ['antigravity'],
        enableHooks: true,
      });

      // Replace the symlink for brain-memory with a real directory copy
      const canonicalSkill = path.join(homeDir, '.agents', 'skills', 'brain-memory');
      const pluginSkillLink = path.join(
        homeDir,
        '.gemini',
        'config',
        'plugins',
        'neuralbrain',
        'skills',
        'brain-memory'
      );
      fs.rmSync(pluginSkillLink, { recursive: true, force: true });
      fs.cpSync(canonicalSkill, pluginSkillLink, { recursive: true });
      expect(fs.lstatSync(pluginSkillLink).isSymbolicLink()).toBe(false);

      // Byte-identical copy → ok (and dryRun skips it)
      const okReport = inspectAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
      });
      expect(okReport.agents.antigravity.status).toBe('ok');
      expect(okReport.hasDrift).toBe(false);

      // Modify 1 file in the copied directory → skills-stale
      fs.appendFileSync(path.join(pluginSkillLink, 'SKILL.md'), '\n<!-- edited -->\n', 'utf8');
      const driftedReport = inspectAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
      });
      expect(driftedReport.agents.antigravity.status).toBe('drifted');
      expect(driftedReport.agents.antigravity.reasons).toEqual(['skills-stale']);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('cmdStatus prints Agents summary line in both normal and agents-only branches', async () => {
    const { tmpRoot, homeDir } = makeTempHome();
    const lines: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args: any[]) => {
      lines.push(args.join(' '));
    });

    try {
      const statusApiUrl = 'http://127.0.0.1:1';
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: statusApiUrl,
        targets: ['claude'],
        enableHooks: true,
      });

      const unreachable = (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch;

      // agents-only branch
      await cmdStatus({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: statusApiUrl,
        fetchFn: unreachable,
        mode: 'agents-only',
      });
      expect(lines.some((l) => l.startsWith('Agents:') && l.includes('claude ok'))).toBe(true);

      lines.length = 0;

      // normal branch (pass fetchFn so no live HTTP call is made to localhost:3737)
      await cmdStatus({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: statusApiUrl,
        fetchFn: unreachable,
        mode: 'local-only',
      });
      expect(lines.some((l) => l.startsWith('Agents:') && l.includes('claude ok'))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('syncAgentIntegrations is idempotent, warns to close editors, and preserves unrelated MCP servers', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    try {
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        targets: ['antigravity', 'claude', 'cursor'],
        enableHooks: true,
      });

      // Add an unrelated MCP server to ~/.claude.json AND introduce drift in rule block
      const claudeJsonPath = path.join(homeDir, '.claude.json');
      const claudeCfg = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
      claudeCfg.mcpServers.keepme = { command: 'keep-me', args: ['--ok'] };
      fs.writeFileSync(claudeJsonPath, JSON.stringify(claudeCfg, null, 2) + '\n', 'utf8');

      const claudeMdPath = path.join(homeDir, '.claude', 'CLAUDE.md');
      fs.writeFileSync(claudeMdPath, '# Custom Header\n\n<!-- neuralbrain:start -->\nstale\n<!-- neuralbrain:end -->\n', 'utf8');

      const syncRes = syncAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
      });
      expect(syncRes.ok).toBe(true);
      expect(syncRes.syncedTargets).toEqual(['claude']);
      expect(syncRes.warnings.some((w) => w.includes('Close Claude Code / Cursor'))).toBe(true);
      expect(syncRes.after.hasDrift).toBe(false);

      // Unrelated MCP server preserved
      const afterClaudeCfg = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
      expect(afterClaudeCfg.mcpServers.keepme).toEqual({ command: 'keep-me', args: ['--ok'] });

      // Second sync is a no-op
      const secondSync = syncAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
      });
      expect(secondSync.ok).toBe(true);
      expect(secondSync.syncedTargets).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('warns on API key removal and reports api-key-changed even when BRAIN_API_URL also differs', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    const storedSecret = 'nb-secret-combined-diff-4242';
    try {
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        apiKey: storedSecret,
        targets: ['antigravity', 'claude', 'cursor'],
        enableHooks: true,
      });

      delete process.env.BRAIN_API_KEY;
      const report = inspectAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: 'http://127.0.0.1:4848',
      });

      for (const target of ['antigravity', 'claude', 'cursor'] as const) {
        expect(report.agents[target].apiKeyRemovalWarning).toBe(true);
        expect(report.agents[target].reasons).toContain('api-key-changed');
        expect(report.agents[target].reasons).toContain('missing-config');
      }
      expect(report.warnings.length).toBeGreaterThanOrEqual(3);
      expect(JSON.stringify(report)).not.toContain(storedSecret);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('syncAgentIntegrations converges multi-agent copied skills in a single pass', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    const tempRepo = path.join(tmpRoot, 'repo');
    try {
      // Copy plugin/skills into a temp repo so we can bump canonical skills safely
      fs.cpSync(path.join(REPO_ROOT, 'plugin', 'skills'), path.join(tempRepo, 'plugin', 'skills'), {
        recursive: true,
      });

      installAgentIntegration({
        homeDir,
        brainRepoDir: tempRepo,
        apiUrl: API_URL,
        targets: ['antigravity', 'claude'],
        enableHooks: true,
      });

      // Replace brain-memory symlinks in both Antigravity and Claude with real copied dirs
      const canonicalSkill = path.join(homeDir, '.agents', 'skills', 'brain-memory');
      const antigravitySkill = path.join(
        homeDir,
        '.gemini',
        'config',
        'plugins',
        'neuralbrain',
        'skills',
        'brain-memory'
      );
      const claudeSkill = path.join(homeDir, '.claude', 'skills', 'brain-memory');
      for (const targetDir of [antigravitySkill, claudeSkill]) {
        fs.rmSync(targetDir, { recursive: true, force: true });
        fs.cpSync(canonicalSkill, targetDir, { recursive: true });
        expect(fs.lstatSync(targetDir).isSymbolicLink()).toBe(false);
      }

      // Bump canonical skill in tempRepo (both copied dirs still match old ~/.agents/skills)
      const bumpedLine = '\n<!-- canonical skill v2 -->\n';
      fs.appendFileSync(
        path.join(tempRepo, 'plugin', 'skills', 'brain-memory', 'SKILL.md'),
        bumpedLine,
        'utf8'
      );

      const before = inspectAgentIntegrations({
        homeDir,
        brainRepoDir: tempRepo,
        apiUrl: API_URL,
      });
      expect(before.runtime.status).toBe('drifted');
      expect(before.runtime.reasons).toContain('skills-stale');

      // Single sync pass must update BOTH Antigravity and Claude copied skill dirs and converge
      const syncRes = syncAgentIntegrations({
        homeDir,
        brainRepoDir: tempRepo,
        apiUrl: API_URL,
      });
      expect(syncRes.ok).toBe(true);
      expect(syncRes.syncedTargets).toEqual(expect.arrayContaining(['antigravity', 'claude']));
      expect(syncRes.after.hasDrift).toBe(false);
      expect(fs.readFileSync(path.join(antigravitySkill, 'SKILL.md'), 'utf8')).toContain(bumpedLine);
      expect(fs.readFileSync(path.join(claudeSkill, 'SKILL.md'), 'utf8')).toContain(bumpedLine);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('syncAgentIntegrations dryRun performs zero writes and onBeforeWrite fires prior to real writes', () => {
    const { tmpRoot, homeDir } = makeTempHome();
    try {
      installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        targets: ['claude'],
        enableHooks: true,
      });

      const claudeMdPath = path.join(homeDir, '.claude', 'CLAUDE.md');
      const staleContent = '<!-- neuralbrain:start -->\nstale-content\n<!-- neuralbrain:end -->\n';
      fs.writeFileSync(claudeMdPath, staleContent, 'utf8');

      // dryRun must NOT mutate disk and must NOT invoke onBeforeWrite
      let beforeWriteCalledOnDry = false;
      const dryRes = syncAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        dryRun: true,
        onBeforeWrite: () => {
          beforeWriteCalledOnDry = true;
        },
      });
      expect(dryRes.dryRun).toBe(true);
      expect(dryRes.syncedTargets).toEqual(['claude']);
      expect(dryRes.warnings.some((w) => w.includes('Close Claude Code / Cursor'))).toBe(true);
      expect(beforeWriteCalledOnDry).toBe(false);
      expect(fs.readFileSync(claudeMdPath, 'utf8')).toBe(staleContent);

      // Real sync must invoke onBeforeWrite while file is still stale
      let contentDuringCallback = '';
      const realRes = syncAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        onBeforeWrite: () => {
          contentDuringCallback = fs.readFileSync(claudeMdPath, 'utf8');
        },
      });
      expect(contentDuringCallback).toBe(staleContent);
      expect(realRes.ok).toBe(true);
      expect(realRes.after.hasDrift).toBe(false);
      expect(fs.readFileSync(claudeMdPath, 'utf8')).not.toBe(staleContent);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('installs, inspects, and detects drift for Codex config.toml and AGENTS.md without clobbering unrelated TOML', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-codex-'));
    try {
      const homeDir = path.join(tmpRoot, 'home');
      const codexDir = path.join(homeDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      const configPath = path.join(codexDir, 'config.toml');
      const existingToml = [
        'model = "gpt-5-codex"',
        '',
        '[mcp_servers.other]',
        'command = "npx"',
        'args = ["-y", "other-mcp"]',
        '',
      ].join('\n');
      fs.writeFileSync(configPath, existingToml, 'utf8');

      const installRes = installAgentIntegration({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        apiKey: 'codex-key-1',
        targets: ['codex'],
      });
      expect(installRes.configuredTargets).toEqual(['codex']);

      const writtenToml = fs.readFileSync(configPath, 'utf8');
      expect(writtenToml).toContain('model = "gpt-5-codex"');
      expect(writtenToml).toContain('[mcp_servers.other]');
      expect(writtenToml).toContain('[mcp_servers.neuralbrain]');
      expect(writtenToml).toContain('BRAIN_API_KEY = "codex-key-1"');
      expect(fs.existsSync(path.join(codexDir, 'AGENTS.md'))).toBe(true);

      const cleanReport = inspectAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        apiKey: 'codex-key-1',
      });
      expect(cleanReport.agents.codex.status).toBe('ok');

      // Rotating the API key reports api-key-changed drift
      const rotated = inspectAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        apiKey: 'codex-key-2',
      });
      expect(rotated.agents.codex.status).toBe('drifted');
      expect(rotated.agents.codex.reasons).toContain('api-key-changed');

      // Unresolved API key refuses sync instead of removing the existing key
      const refused = syncAgentIntegrations({
        homeDir,
        brainRepoDir: REPO_ROOT,
        apiUrl: API_URL,
        apiKey: '',
      });
      expect(refused.refused).toBe(true);
      expect(refused.ok).toBe(false);
      expect(fs.readFileSync(configPath, 'utf8')).toContain('codex-key-1');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
