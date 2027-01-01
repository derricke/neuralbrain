import { spawnSync } from 'child_process';
import os from 'os';
import { CONSOLIDATION_SYSTEM_PROMPT } from '../../consolidation/gate';
import {
  buildCliConsolidationPrompt,
  buildLocalConsolidationCliCommand,
  DEFAULT_CLAUDE_CONSOLIDATE_MODEL,
  formatCliConsolidateReport,
  formatCliUsageStats,
  invokeLocalConsolidationCli,
  parseClaudeJsonOutput,
  parseConsolidateArgs,
  runCliConsolidate,
  type CliInvoker,
} from '../../consolidation/cliConsolidate';

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawnSync: jest.fn(),
}));

describe('cliConsolidate', () => {
  describe('parseConsolidateArgs', () => {
    it('parses valid flags and rejects unsupported CLIs or unknown flags', () => {
      expect(
        parseConsolidateArgs(['--cli', 'claude', '--project', 'neuralbrain', '--limit', '3', '--if-enabled', '--json'])
      ).toEqual({
        provider: 'claude',
        cli: 'claude',
        project: 'neuralbrain',
        limit: 3,
        ifEnabled: true,
        json: true,
      });

      expect(parseConsolidateArgs(['--provider=vendor', '--limit=10'])).toEqual({
        provider: 'vendor',
        limit: 10,
      });

      expect(parseConsolidateArgs(['--cli=gemini', '--limit=10'])).toEqual({
        provider: 'gemini',
        cli: 'gemini',
        limit: 10,
      });

      expect(parseConsolidateArgs(['--cli', 'claude', '--model', 'haiku', '--effort', 'medium'])).toEqual({
        provider: 'claude',
        cli: 'claude',
        model: 'haiku',
        effort: 'medium',
      });

      expect(parseConsolidateArgs(['--model=sonnet'])).toEqual({
        model: 'sonnet',
      });

      expect(() => parseConsolidateArgs(['--effort', 'turbo'])).toThrow(/Invalid --effort/);

      expect(() => parseConsolidateArgs(['--cli', 'bash'])).toThrow(/Unsupported --cli/);
      expect(() => parseConsolidateArgs(['--provider', 'bash'])).toThrow(/Unsupported --provider/);
      expect(() => parseConsolidateArgs(['--limit', '0'])).toThrow(/Invalid --limit/);
      expect(() => parseConsolidateArgs(['--unknown'])).toThrow(/Unknown option/);
    });
  });

  describe('buildLocalConsolidationCliCommand', () => {
    it('defaults claude to haiku with safe-mode, effort low, and no-session-persistence', () => {
      const cmd = buildLocalConsolidationCliCommand('claude');
      expect(cmd).toEqual({
        command: 'claude',
        resolvedModel: DEFAULT_CLAUDE_CONSOLIDATE_MODEL,
        args: [
          '-p',
          '--output-format',
          'json',
          '--tools',
          '',
          '--model',
          'haiku',
          '--effort',
          'low',
          '--safe-mode',
          '--no-session-persistence',
          '--system-prompt',
          CONSOLIDATION_SYSTEM_PROMPT,
        ],
      });
    });

    it('sends the instructions exactly once: as a flag for claude, inline for the other CLIs', () => {
      const candidate = { lease_id: 'l', session_id: 's', project_id: 'p', observations: [], observation_ids: [] } as any;
      expect(buildCliConsolidationPrompt('claude', candidate)).not.toContain(CONSOLIDATION_SYSTEM_PROMPT);
      for (const cli of ['gemini', 'codex'] as const) {
        expect(buildCliConsolidationPrompt(cli, candidate).startsWith(CONSOLIDATION_SYSTEM_PROMPT)).toBe(true);
        expect(buildLocalConsolidationCliCommand(cli).args).not.toContain(CONSOLIDATION_SYSTEM_PROMPT);
      }
    });

    it('allows overriding the model for claude', () => {
      const cmd = buildLocalConsolidationCliCommand('claude', 'sonnet');
      expect(cmd.resolvedModel).toBe('sonnet');
      expect(cmd.args).toContain('sonnet');
    });

    it('locks down codex with read-only sandbox and skip-git-repo-check', () => {
      expect(buildLocalConsolidationCliCommand('codex')).toEqual({
        command: 'codex',
        resolvedModel: undefined,
        args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'],
      });
      expect(buildLocalConsolidationCliCommand('codex', 'gpt-5-codex')).toEqual({
        command: 'codex',
        resolvedModel: 'gpt-5-codex',
        args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-m', 'gpt-5-codex', '-'],
      });
    });

    it('locks down gemini with -e none to disable extensions', () => {
      expect(buildLocalConsolidationCliCommand('gemini')).toEqual({
        command: 'gemini',
        resolvedModel: undefined,
        args: ['-e', 'none', '-p', ''],
      });
      expect(buildLocalConsolidationCliCommand('gemini', 'gemini-2.5-flash')).toEqual({
        command: 'gemini',
        resolvedModel: 'gemini-2.5-flash',
        args: ['-e', 'none', '-p', '', '-m', 'gemini-2.5-flash'],
      });
    });
  });

  describe('invokeLocalConsolidationCli', () => {
    const mockedSpawnSync = spawnSync as unknown as jest.Mock;

    beforeEach(() => {
      mockedSpawnSync.mockReset();
    });

    it('spawns claude, codex, and gemini in os.tmpdir() with shell: false and locked-down args', () => {
      mockedSpawnSync.mockReturnValue({
        pid: 123,
        output: [null, '{"outcome":"success","claims":[]}', ''],
        stdout: '{"outcome":"success","claims":[]}',
        stderr: '',
        status: 0,
        signal: null,
      });

      const codexRes = invokeLocalConsolidationCli('codex', 'prompt-body', 5000);
      expect(codexRes.ok).toBe(true);
      expect(mockedSpawnSync).toHaveBeenLastCalledWith(
        'codex',
        ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'],
        expect.objectContaining({
          cwd: os.tmpdir(),
          env: expect.objectContaining({ BRAIN_CAPTURE: '0' }),
          input: 'prompt-body',
          shell: false,
        })
      );

      const geminiRes = invokeLocalConsolidationCli('gemini', 'prompt-body', 5000);
      expect(geminiRes.ok).toBe(true);
      expect(mockedSpawnSync).toHaveBeenLastCalledWith(
        'gemini',
        ['-e', 'none', '-p', ''],
        expect.objectContaining({
          cwd: os.tmpdir(),
          env: expect.objectContaining({ BRAIN_CAPTURE: '0' }),
          input: 'prompt-body',
          shell: false,
        })
      );

      const claudeRes = invokeLocalConsolidationCli('claude', 'prompt-body', 5000);
      expect(claudeRes.ok).toBe(true);
      expect(mockedSpawnSync).toHaveBeenLastCalledWith(
        'claude',
        expect.arrayContaining(['--safe-mode', '--no-session-persistence']),
        expect.objectContaining({
          cwd: os.tmpdir(),
          env: expect.objectContaining({ BRAIN_CAPTURE: '0' }),
          input: 'prompt-body',
          shell: false,
        })
      );
    });
  });

  describe('parseClaudeJsonOutput & formatCliUsageStats', () => {
    it('extracts result text, model, and token/cost usage from claude json output', () => {
      const raw = JSON.stringify({
        is_error: false,
        result: '{"outcome":"success","claims":[]}',
        total_cost_usd: 0.01234,
        usage: {
          input_tokens: 1500,
          cache_creation_input_tokens: 1201,
          cache_read_input_tokens: 1711,
          output_tokens: 240,
          output_tokens_details: { thinking_tokens: 45 },
        },
        modelUsage: {
          'claude-sonnet-5-5': { canonicalModel: 'claude-sonnet-5-5' },
        },
      });

      const parsed = parseClaudeJsonOutput(raw);
      expect(parsed.ok).toBe(true);
      expect(parsed.text).toBe('{"outcome":"success","claims":[]}');
      expect(parsed.usage).toEqual({
        model: 'claude-sonnet-5-5',
        input_tokens: 1500,
        cache_creation_input_tokens: 1201,
        cache_read_input_tokens: 1711,
        output_tokens: 240,
        thinking_tokens: 45,
        cost_usd: 0.01234,
      });
      expect(formatCliUsageStats(parsed.usage!)).toBe(
        'model=claude-sonnet-5-5 in=1500 cache=1201+1711 out=240 thinking=45 cost=$0.0123'
      );
    });
  });

  describe('runCliConsolidate', () => {
    it('skips immediately when --if-enabled is set and BRAIN_AUTO_CONSOLIDATE is off', async () => {
      const fetchFn = jest.fn();
      const report = await runCliConsolidate({
        apiUrl: 'http://127.0.0.1:3737',
        ifEnabled: true,
        env: { BRAIN_AUTO_CONSOLIDATE: '0' },
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      expect(report.status).toBe('skipped');
      expect(report.mode).toBe('skipped');
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('triggers POST /consolidate/run when no CLI is configured', async () => {
      const fetchFn = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          considered: 2,
          stored: [{ lease_id: 'l-1', summary_id: 'sum-1', outcome: 'success', claims_count: 2 }],
          rejected: [],
        }),
      });

      const report = await runCliConsolidate({
        apiUrl: 'http://127.0.0.1:3737/',
        apiKey: 'secret-key',
        project: 'neuralbrain',
        limit: 4,
        env: {},
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      expect(report.status).toBe('server');
      expect(report.mode).toBe('server');
      expect(report.considered).toBe(2);
      expect(report.stored).toHaveLength(1);
      expect(fetchFn).toHaveBeenCalledWith(
        'http://127.0.0.1:3737/consolidate/run',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ Authorization: 'Bearer secret-key' }),
        })
      );
    });

    it('passes tier=vendor to POST /consolidate/run when provider=vendor', async () => {
      const fetchFn = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          considered: 1,
          stored: [{ lease_id: 'l-1', summary_id: 'sum-v1', outcome: 'success', claims_count: 1 }],
          rejected: [],
        }),
      });

      const report = await runCliConsolidate({
        apiUrl: 'http://127.0.0.1:3737',
        env: { BRAIN_AUTO_CONSOLIDATE: '1', BRAIN_AUTO_CONSOLIDATE_PROVIDER: 'vendor' },
        ifEnabled: true,
        fetchFn: fetchFn as unknown as typeof fetch,
      });

      expect(report.status).toBe('server');
      expect(report.provider).toBe('vendor');
      expect(fetchFn).toHaveBeenCalledWith(
        'http://127.0.0.1:3737/consolidate/run',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ limit: 5, tier: 'vendor' }),
        })
      );
    });

    it('leases candidates one at a time, invokes host CLI, and posts raw response to /consolidate/summaries', async () => {
      const fetchFn = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                lease_id: 'lease-1',
                session_id: 'sess-1',
                project_id: 'neuralbrain',
                observation_ids: ['obs-1'],
                observations: [
                  {
                    id: 'obs-1',
                    kind: 'prompt',
                    tool_name: null,
                    file_path: null,
                    input: 'Fix reranker parallel slots',
                    output: null,
                    created_at: 1700000000,
                  },
                ],
              },
            ],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({
            ok: true,
            summary_id: 'sum-123',
            outcome: 'success',
            claims_count: 1,
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ candidates: [] }),
        });

      const invokeCli: CliInvoker = jest.fn().mockReturnValue({
        ok: true,
        stdout: '{"outcome":"success","claims":[{"text":"Fixed reranker","citations":["obs-1"]}]}',
        stderr: '',
      });

      const report = await runCliConsolidate({
        apiUrl: 'http://127.0.0.1:3737',
        apiKey: 'tok',
        cli: 'claude',
        env: { BRAIN_AUTO_CONSOLIDATE: '1' },
        ifEnabled: true,
        fetchFn: fetchFn as unknown as typeof fetch,
        invokeCli,
      });

      expect(report.status).toBe('ok');
      expect(report.mode).toBe('cli');
      expect(report.cli).toBe('claude');
      expect(report.considered).toBe(1);
      expect(report.stored).toEqual([
        { lease_id: 'lease-1', summary_id: 'sum-123', outcome: 'success', claims_count: 1 },
      ]);
      expect(invokeCli).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenNthCalledWith(
        1,
        'http://127.0.0.1:3737/consolidate/candidates?limit=1&lease_duration_sec=360',
        expect.objectContaining({ method: 'GET' })
      );
      expect(fetchFn).toHaveBeenNthCalledWith(
        2,
        'http://127.0.0.1:3737/consolidate/summaries',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"producer_model":"cli:claude:haiku"'),
        })
      );
      expect(fetchFn).toHaveBeenNthCalledWith(
        3,
        'http://127.0.0.1:3737/consolidate/candidates?limit=1&lease_duration_sec=360&exclude_sessions=sess-1',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({ Connection: 'close' }),
        })
      );
      expect(formatCliConsolidateReport(report)).toContain('stored sum-123');
    });

    it('uses BRAIN_AUTO_CONSOLIDATE_CLI from env, releases the failed lease, and stops cleanly on CLI error', async () => {
      const fetchFn = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                lease_id: 'l-1',
                session_id: 's-1',
                project_id: 'p',
                observation_ids: ['obs-1'],
                observations: [],
              },
            ],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, lease_id: 'l-1', released: true }),
        });

      const invokeCli: CliInvoker = jest.fn().mockReturnValue({
        ok: false,
        stdout: '',
        stderr: 'not logged in',
        error: "CLI 'codex' exited with code 1: not logged in",
      });

      const report = await runCliConsolidate({
        apiUrl: 'http://127.0.0.1:3737',
        env: { BRAIN_AUTO_CONSOLIDATE_CLI: 'codex' },
        fetchFn: fetchFn as unknown as typeof fetch,
        invokeCli,
      });

      expect(report.status).toBe('unavailable');
      expect(report.cli).toBe('codex');
      expect(report.considered).toBe(1);
      expect(report.failed).toHaveLength(1);
      expect(invokeCli).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenNthCalledWith(
        2,
        'http://127.0.0.1:3737/consolidate/leases/l-1/release',
        expect.objectContaining({ method: 'POST' })
      );
    });

    it('scales lease_duration_sec with timeoutMs and stops if an unchanged session reappears', async () => {
      const sameCandidate = {
        lease_id: 'l-repeat',
        session_id: 's-repeat',
        project_id: 'p',
        observation_ids: ['obs-1', 'obs-2'],
        observations: [],
      };
      const fetchFn = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ candidates: [{ ...sameCandidate, lease_id: 'l-first' }] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({ ok: true, summary_id: 'sum-1', outcome: 'success', claims_count: 1 }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ candidates: [sameCandidate] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, lease_id: 'l-repeat', released: true }),
        });

      const invokeCli: CliInvoker = jest.fn().mockReturnValue({
        ok: true,
        stdout: '{"claims":[]}',
        stderr: '',
      });

      const report = await runCliConsolidate({
        apiUrl: 'http://127.0.0.1:3737',
        cli: 'claude',
        limit: 5,
        timeoutMs: 600_000,
        fetchFn: fetchFn as unknown as typeof fetch,
        invokeCli,
      });

      expect(report.considered).toBe(1);
      expect(report.stored).toHaveLength(1);
      expect(invokeCli).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenNthCalledWith(
        1,
        'http://127.0.0.1:3737/consolidate/candidates?limit=1&lease_duration_sec=660',
        expect.objectContaining({ method: 'GET' })
      );
      expect(fetchFn).toHaveBeenNthCalledWith(
        4,
        'http://127.0.0.1:3737/consolidate/leases/l-repeat/release',
        expect.objectContaining({ method: 'POST' })
      );
    });

    it('retries once on transient fetch error when submitting a summary', async () => {
      const fetchFn = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                lease_id: 'l-retry',
                session_id: 's-retry',
                project_id: 'p',
                observation_ids: ['obs-1'],
                observations: [],
              },
            ],
          }),
        })
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({ ok: true, summary_id: 'sum-retry', outcome: 'success', claims_count: 1 }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ candidates: [] }),
        });

      const invokeCli: CliInvoker = jest.fn().mockReturnValue({
        ok: true,
        stdout: '{"claims":[]}',
        stderr: '',
      });

      const report = await runCliConsolidate({
        apiUrl: 'http://127.0.0.1:3737',
        cli: 'claude',
        limit: 2,
        fetchFn: fetchFn as unknown as typeof fetch,
        invokeCli,
      });

      expect(report.status).toBe('ok');
      expect(report.stored).toEqual([
        { lease_id: 'l-retry', summary_id: 'sum-retry', outcome: 'success', claims_count: 1 },
      ]);
      expect(fetchFn).toHaveBeenCalledTimes(4);
    });
  });
});
