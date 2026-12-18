import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { checkRepoFilePath, parseHygieneArgs, runHygieneCheck } from '../../cli';

describe('neuralbrain hygiene check CLI (NB-16)', () => {
  let tmpBase: string;
  let repoDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-hygiene-cli-'));
    repoDir = path.join(tmpBase, 'my-repo');
    outsideDir = path.join(tmpBase, 'my-repo-evil'); // Tests prefix boundary bypass too
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.brainrc'), JSON.stringify({ project_id: 'my-repo' }), 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'exists.ts'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET\n', 'utf8');
  });

  afterEach(() => {
    if (tmpBase && fs.existsSync(tmpBase)) {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  describe('parseHygieneArgs', () => {
    it('parses --project and --json and rejects unknown flags', () => {
      expect(parseHygieneArgs(['--project', 'Acme/Api', '--json'])).toEqual({
        projectId: 'acme/api',
        json: true,
      });
      expect(parseHygieneArgs(['--project=neuralbrain'])).toEqual({
        projectId: 'neuralbrain',
      });
      expect(() => parseHygieneArgs(['--unknown'])).toThrow(/Unknown option/);
      expect(() => parseHygieneArgs(['--project', '../escape'])).toThrow(/Invalid --project/);
    });
  });

  describe('checkRepoFilePath path-escape and symlink-escape rejection', () => {
    it('accepts valid repo-relative files and rejects missing files, .. traversal, and absolute paths', () => {
      const realRoot = fs.realpathSync(repoDir);

      expect(checkRepoFilePath(realRoot, 'src/exists.ts').status).toBe('ok');
      expect(checkRepoFilePath(realRoot, './src/exists.ts').status).toBe('ok');
      expect(checkRepoFilePath(realRoot, 'src/does-not-exist.ts').status).toBe('missing');

      // Traversal / absolute escapes
      expect(checkRepoFilePath(realRoot, '../my-repo-evil/secret.txt').status).toBe('path_escape');
      expect(checkRepoFilePath(realRoot, 'src/../../my-repo-evil/secret.txt').status).toBe('path_escape');
      expect(checkRepoFilePath(realRoot, '/etc/passwd').status).toBe('path_escape');
      expect(checkRepoFilePath(realRoot, '~/secret.txt').status).toBe('path_escape');
      expect(checkRepoFilePath(realRoot, 'C:\\Windows\\win.ini').status).toBe('path_escape');
    });

    it('rejects leaf, intermediate-directory, and dangling symlinks resolving outside repo root, while allowing internal symlinks', () => {
      const realRoot = fs.realpathSync(repoDir);

      // 1. Leaf symlink pointing outside repo root
      const leafEscape = path.join(repoDir, 'src', 'escape-file.ts');
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), leafEscape);
      expect(checkRepoFilePath(realRoot, 'src/escape-file.ts').status).toBe('symlink_escape');

      // 2. Intermediate directory symlink pointing outside repo root (both existing & missing target)
      const dirEscape = path.join(repoDir, 'escape-dir');
      fs.symlinkSync(outsideDir, dirEscape);
      expect(checkRepoFilePath(realRoot, 'escape-dir/secret.txt').status).toBe('symlink_escape');
      expect(checkRepoFilePath(realRoot, 'escape-dir/nonexistent.ts').status).toBe('symlink_escape');

      // 3. Dangling symlink pointing outside repo root
      const brokenOutside = path.join(repoDir, 'src', 'broken-outside.ts');
      fs.symlinkSync(path.join(outsideDir, 'no-such-file.txt'), brokenOutside);
      expect(checkRepoFilePath(realRoot, 'src/broken-outside.ts').status).toBe('symlink_escape');

      // 4. Chained broken symlink resolving outside repo root (a -> b -> ../../my-repo-evil/missing.txt)
      const chainB = path.join(repoDir, 'src', 'chain-b.ts');
      const chainA = path.join(repoDir, 'src', 'chain-a.ts');
      fs.symlinkSync(path.join(outsideDir, 'missing-target.txt'), chainB);
      fs.symlinkSync('chain-b.ts', chainA);
      expect(checkRepoFilePath(realRoot, 'src/chain-a.ts').status).toBe('symlink_escape');

      // 5. Valid internal symlink & internal directory symlink staying inside repo root
      const internalLink = path.join(repoDir, 'src', 'alias.ts');
      fs.symlinkSync(path.join(repoDir, 'src', 'exists.ts'), internalLink);
      expect(checkRepoFilePath(realRoot, 'src/alias.ts').status).toBe('ok');

      const internalDirLink = path.join(repoDir, 'src-link');
      fs.symlinkSync(path.join(repoDir, 'src'), internalDirLink);
      expect(checkRepoFilePath(realRoot, 'src-link/exists.ts').status).toBe('ok');
      expect(checkRepoFilePath(realRoot, 'src-link/escape-file.ts').status).toBe('symlink_escape');
    });
  });

  describe('runHygieneCheck pagination, filtering, and read-only contract', () => {
    it('paginates past 200 notes, enforces exact project & include_global=false, skips expired notes, and reports missing/unsafe paths with exit_code 1', async () => {
      // Build 250 notes (2 pages: 200 + 50)
      const allNotes: any[] = [];
      for (let i = 0; i < 245; i++) {
        allNotes.push({
          id: `note_${i}`,
          scope: 'project',
          project_id: 'my-repo',
          type: 'fact',
          title: `Valid note ${i}`,
          valid_until: null,
          files: ['src/exists.ts'],
        });
      }
      // Expired note pointing to a missing file -> MUST be skipped
      allNotes.push({
        id: 'note_expired',
        scope: 'project',
        project_id: 'my-repo',
        type: 'fact',
        title: 'Already retired note',
        valid_until: '2020-01-01T00:00:00.000Z',
        files: ['src/deleted-long-ago.ts'],
      });
      // Active note on page 2 (> 200th note) pointing to a missing file
      allNotes.push({
        id: 'note_page2_missing',
        scope: 'project',
        project_id: 'my-repo',
        type: 'architecture',
        title: 'Stale file ref on page 2',
        valid_until: null,
        files: ['src/removed.ts'],
      });
      // Active note with path escape
      allNotes.push({
        id: 'note_escape',
        scope: 'project',
        project_id: 'my-repo',
        type: 'bug',
        title: 'Bad relative escape',
        valid_until: null,
        files: ['../my-repo-evil/secret.txt'],
      });
      // Active note with symlink escape
      const linkPath = path.join(repoDir, 'src', 'sneaky-link.ts');
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), linkPath);
      allNotes.push({
        id: 'note_symlink',
        scope: 'project',
        project_id: 'my-repo',
        type: 'bug',
        title: 'Sneaky symlink ref',
        valid_until: null,
        files: ['src/sneaky-link.ts'],
      });
      // Another project's note accidentally returned -> ignored defensively
      allNotes.push({
        id: 'note_other_proj',
        scope: 'project',
        project_id: 'other-repo',
        type: 'fact',
        title: 'Other project note',
        valid_until: null,
        files: ['src/missing-in-other.ts'],
      });

      const calls: Array<{ url: string; method: string; auth?: string }> = [];
      const mockFetch = jest.fn(async (input: any, init?: any) => {
        const urlStr = String(input);
        const method = init?.method || 'GET';
        calls.push({ url: urlStr, method, auth: init?.headers?.Authorization });
        const parsed = new URL(urlStr);
        const limit = Number(parsed.searchParams.get('limit') || '50');
        const offset = Number(parsed.searchParams.get('offset') || '0');
        const slice = allNotes.slice(offset, offset + limit);
        return {
          ok: true,
          status: 200,
          json: async () => slice,
        } as Response;
      });

      const result = await runHygieneCheck({
        cwd: path.join(repoDir, 'src'), // Resolve up to .brainrc root!
        json: true,
        apiUrl: 'http://127.0.0.1:3737',
        apiKey: 'cli-test-key',
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      // Strictly read-only GET calls across 2 pages (offset 0 & offset 200)
      expect(calls).toHaveLength(2);
      expect(calls.every((c) => c.method === 'GET')).toBe(true);
      expect(calls[0].auth).toBe('Bearer cli-test-key');

      const firstUrl = new URL(calls[0].url);
      expect(firstUrl.pathname).toBe('/notes');
      expect(firstUrl.searchParams.get('scope')).toBe('project');
      expect(firstUrl.searchParams.get('project_id')).toBe('my-repo');
      expect(firstUrl.searchParams.get('include_ancestors')).toBe('false');
      expect(firstUrl.searchParams.get('include_children')).toBe('false');
      expect(firstUrl.searchParams.get('include_global')).toBe('false');
      expect(firstUrl.searchParams.get('limit')).toBe('200');
      expect(firstUrl.searchParams.get('offset')).toBe('0');

      const secondUrl = new URL(calls[1].url);
      expect(secondUrl.searchParams.get('offset')).toBe('200');

      // Counts & issues verification
      expect(result.project_id).toBe('my-repo');
      expect(result.repo_root).toBe(fs.realpathSync(repoDir));
      expect(result.notes_skipped_expired).toBe(1);
      expect(result.notes_scanned).toBe(248);
      expect(result.missing_count).toBe(1);
      expect(result.rejected_count).toBe(2);
      expect(result.exit_code).toBe(1);
      expect(result.issues).toEqual([
        {
          note_id: 'note_page2_missing',
          title: 'Stale file ref on page 2',
          type: 'architecture',
          file_path: 'src/removed.ts',
          reason: 'missing',
        },
        {
          note_id: 'note_escape',
          title: 'Bad relative escape',
          type: 'bug',
          file_path: '../my-repo-evil/secret.txt',
          reason: 'path_escape',
        },
        {
          note_id: 'note_symlink',
          title: 'Sneaky symlink ref',
          type: 'bug',
          file_path: 'src/sneaky-link.ts',
          reason: 'symlink_escape',
        },
      ]);

      // Valid JSON output
      const parsedOut = JSON.parse(result.output);
      expect(parsedOut.exit_code).toBe(1);
      expect(parsedOut.issues).toHaveLength(3);
    });

    it('returns exit_code 0 when all referenced files exist and resolves git repo root without .brainrc', async () => {
      const gitRepo = path.join(tmpBase, 'git-only-' + randomUUID().slice(0, 6));
      fs.mkdirSync(path.join(gitRepo, '.git'), { recursive: true });
      fs.mkdirSync(path.join(gitRepo, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(gitRepo, 'lib', 'ok.ts'), 'export {};\n', 'utf8');

      const mockFetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => [
          {
            id: 'note_ok',
            scope: 'project',
            project_id: path.basename(gitRepo).toLowerCase(),
            type: 'fact',
            title: 'Clean note',
            valid_until: null,
            files: ['lib/ok.ts'],
          },
        ],
      })) as unknown as typeof fetch;

      const result = await runHygieneCheck({
        cwd: path.join(gitRepo, 'lib'),
        apiUrl: 'http://127.0.0.1:3737',
        fetchFn: mockFetch,
      });

      expect(result.exit_code).toBe(0);
      expect(result.issues).toEqual([]);
      expect(result.repo_root).toBe(fs.realpathSync(gitRepo));
      expect(result.output).toContain('0 issues');
    });
  });
});
