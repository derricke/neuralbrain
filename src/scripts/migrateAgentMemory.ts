import { normalizeAgentMemory } from '../import/adapters';
import { loadAgentMemorySource } from '../import/detect';
import { ImportResult } from '../import/types';
import { createLocalTlsFetch } from '../lib/tls';
import { loadBrainEnv } from '../lib/brainHome';

export interface MigrationOptions {
  sourceUrl?: string;
  snapshotPath?: string;
  /** Skip the live API and read the bundled snapshot. Implied under test. */
  snapshotOnly?: boolean;
  /** Target Neuralbrain HTTP API URL (defaults to BRAIN_API_URL or http://127.0.0.1:3737). */
  apiUrl?: string;
  /** API key for Neuralbrain HTTP API (defaults to BRAIN_API_KEY). */
  apiKey?: string;
  /** Default false (dry-run preview). Set true (or pass --yes on CLI) to write. */
  apply?: boolean;
  /** Explicit fallback scope when source record has no project (Rule 4). */
  defaultScope?: 'project' | 'global' | 'unknown';
  /** Explicit fallback project_id when defaultScope === 'project'. */
  defaultProject?: string | null;
}

export interface MigrationResult extends ImportResult {
  totalRead: number;
  projectScoped: number;
  unknownScoped: number;
  origin: string;
}

/**
 * HTTP-only wrapper delegating AgentMemory migration to POST /maintenance/import.
 *
 * Defaults to dry-run preview mode (`apply: false`). Direct SQLite writes via
 * `getDb()` and manual `embed_queue` mutations have been removed (Rule 2).
 */
export async function migrateAgentMemoryNotes(
  options: MigrationOptions = {}
): Promise<MigrationResult> {
  const loaded = await loadAgentMemorySource({
    sourceUrl: options.sourceUrl,
    snapshotPath: options.snapshotPath,
    snapshotOnly: options.snapshotOnly,
  });

  const normalized = normalizeAgentMemory(loaded.raw);
  const apiUrl = (
    options.apiUrl ||
    process.env.BRAIN_API_URL ||
    `http://127.0.0.1:${process.env.PORT || '3737'}`
  ).replace(/\/+$/, '');
  const apiKey = options.apiKey ?? process.env.BRAIN_API_KEY;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  const tlsFetch = createLocalTlsFetch();
  const resp = await tlsFetch(`${apiUrl}/maintenance/import`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      source: 'agentmemory',
      dry_run: options.apply === true ? false : true,
      ...(options.defaultScope ? { default_scope: options.defaultScope } : {}),
      ...(options.defaultProject !== undefined ? { default_project: options.defaultProject } : {}),
      records: normalized.notes,
      ...(normalized.malformed.length > 0 ? { malformed: normalized.malformed } : {}),
    }),
  });

  const data = (await resp.json()) as ImportResult & { error?: { message?: string } };
  if (!resp.ok) {
    throw new Error(
      `POST /maintenance/import failed (${resp.status}): ${data?.error?.message || JSON.stringify(data)}`
    );
  }

  return {
    ...data,
    totalRead: data.total_read,
    projectScoped: data.project_scoped,
    unknownScoped: data.unknown_scoped,
    origin: loaded.origin,
  };
}

if (require.main === module) {
  loadBrainEnv();
  const args = process.argv.slice(2);
  const apply = args.includes('--yes') || args.includes('-y');
  const getFlag = (name: string): string | undefined => {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === name && i + 1 < args.length) return args[i + 1];
      if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
    }
    return undefined;
  };

  migrateAgentMemoryNotes({
    sourceUrl: getFlag('--url'),
    snapshotPath: getFlag('--file'),
    apiUrl: getFlag('--api-url'),
    apply,
    defaultScope: getFlag('--scope') as MigrationOptions['defaultScope'],
    defaultProject: getFlag('--project'),
  })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      if (result.dry_run) {
        console.log('Dry-run complete. Re-run with --yes to apply writes via POST /maintenance/import.');
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
