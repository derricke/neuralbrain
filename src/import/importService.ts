import { createHash } from 'crypto';
import { getDb } from '../lib/db';
import { logger } from '../lib/logger';
import { redactSecrets } from '../lib/redactSecrets';
import { resolveScope } from '../lib/scope';
import { transaction } from '../lib/sqlite';
import { clampLimit } from '../lib/validation';
import { recordDeadLetter } from '../memory/deadLetterStore';
import { linkEntities, upsertEntity } from '../memory/graphStore';
import { createNote, NoteScope } from '../memory/noteStore';
import { normalizeBySource } from './adapters';
import {
  IMPORT_SOURCES,
  ImportPreviewItem,
  ImportRequest,
  ImportResult,
  ImportSourceType,
  MalformedImportRecord,
  NormalizedImportEdge,
  NormalizedImportEntity,
  NormalizedImportNote,
  VALID_IMPORT_NOTE_TYPES,
} from './types';

const VALID_SOURCES = new Set<string>(IMPORT_SOURCES);
const VALID_NOTE_TYPES = new Set<string>(VALID_IMPORT_NOTE_TYPES);
const MALFORMED_ERROR_CODES = new Set<string>([
  'SCHEMA_INVALID',
  'SCOPE_REQUIRED',
  'PARENT_NOT_FOUND',
]);

function deriveNoteId(source: ImportSourceType, sourceId: string): string {
  const hash = createHash('sha256').update(`${source}\0${sourceId}`).digest('hex').slice(0, 16);
  return `note_${hash}`;
}

function makeError(message: string, code = 'SCHEMA_INVALID', status = 400): Error {
  const err = new Error(message);
  (err as any).code = code;
  (err as any).status = status;
  return err;
}

export function resolveDefaultScope(
  rawScope: unknown,
  rawProject: unknown
): { scope: NoteScope; projectId: string | null } {
  const scopeVal =
    typeof rawScope === 'string' && rawScope.trim() ? rawScope.trim().toLowerCase() : 'unknown';
  const projectVal =
    typeof rawProject === 'string' && rawProject.trim() ? rawProject.trim() : null;

  if (scopeVal !== 'project' && scopeVal !== 'global' && scopeVal !== 'unknown') {
    throw makeError(
      `Invalid default_scope '${String(rawScope)}'. Must be 'project', 'global', or 'unknown'`
    );
  }

  const resolved = resolveScope(scopeVal, projectVal);
  if (!resolved.ok) {
    throw makeError(resolved.error);
  }
  return { scope: resolved.scope, projectId: resolved.projectId };
}

function resolveRecordScope(
  record: { scope?: NoteScope; project_id?: string | null },
  fallback: { scope: NoteScope; projectId: string | null }
): { ok: true; scope: NoteScope; projectId: string | null } | { ok: false; error: string } {
  if (record.scope) {
    const resolved = resolveScope(record.scope, record.project_id ?? null);
    if (!resolved.ok) return resolved;
    return { ok: true, scope: resolved.scope, projectId: resolved.projectId };
  }
  if (record.project_id && record.project_id.trim()) {
    const resolved = resolveScope('project', record.project_id.trim());
    if (!resolved.ok) return resolved;
    return { ok: true, scope: resolved.scope, projectId: resolved.projectId };
  }
  return { ok: true, scope: fallback.scope, projectId: fallback.projectId };
}

function titlesMatch(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Single service-side write pipeline for all memory imports (CLI, Dashboard, and legacy wrappers).
 *
 * Guarantees:
 * - Defaults to `dry_run: true` (preview mode, zero DB writes).
 * - Routes every created note through `createNote` (Rule 2 single-writer, `resolveScope`,
 *   `redactSecrets`, `embed_queue`, all 7 note types including `lesson`).
 * - Rule 4 explicit scope: source scope/project -> user default -> 'unknown' (never inferred).
 * - Rule 6: external scoring fields (`strength`, `importance`, `score`, `confidence`) dropped.
 * - Rule 3: malformed records route to `dead_letters` when `dry_run: false`.
 * - Idempotency via `import_sources` + AgentMemory-only legacy raw-ID (+ matching title) fallback.
 */
export function runImport(request: ImportRequest): ImportResult {
  if (!request || typeof request !== 'object') {
    throw makeError('Import request body must be a JSON object');
  }

  const rawSource = typeof request.source === 'string' ? request.source.trim().toLowerCase() : '';
  if (!VALID_SOURCES.has(rawSource)) {
    throw makeError(
      `Invalid import source '${String(request.source)}'. Expected one of: ${IMPORT_SOURCES.join(', ')}`
    );
  }
  const source = rawSource as ImportSourceType;

  // Default to dry_run: true (preview mode)
  const dryRun = request.dry_run !== false;
  const importEntities = request.import_entities !== false;
  const previewLimit = clampLimit(request.preview_limit, 100, 500, {
    nonPositiveFallback: 'min',
  });

  const fallbackScope = resolveDefaultScope(request.default_scope, request.default_project);

  let notes: NormalizedImportNote[] = [];
  let entities: NormalizedImportEntity[] = [];
  let edges: NormalizedImportEdge[] = [];
  let malformed: MalformedImportRecord[] = [];
  let totalRead = 0;

  if (request.raw !== undefined) {
    const normalized = normalizeBySource(source, request.raw, request.map);
    notes = normalized.notes;
    entities = normalized.entities;
    edges = normalized.edges;
    malformed = normalized.malformed;
    totalRead = normalized.total_read;
  } else if (Array.isArray(request.records)) {
    notes = request.records;
    entities = Array.isArray(request.entities) ? request.entities : [];
    edges = Array.isArray(request.edges) ? request.edges : [];
    malformed = Array.isArray(request.malformed) ? request.malformed : [];
    totalRead = notes.length + malformed.length;
  } else {
    throw makeError("Import request must supply either 'raw' or 'records'");
  }

  const db = getDb();

  const findProvenanceStmt = db.prepare(
    'SELECT note_id, entity_id FROM import_sources WHERE source = ? AND source_id = ?'
  );
  const insertProvenanceStmt = db.prepare(`
    INSERT OR IGNORE INTO import_sources (source, source_id, note_id, entity_id, imported_at)
    VALUES (?, ?, ?, ?, unixepoch())
  `);
  const findLegacyNoteStmt = db.prepare('SELECT id, title, content FROM notes WHERE id = ?');
  const findNoteScopeStmt = db.prepare('SELECT id, scope, project_id FROM notes WHERE id = ?');
  const findEntityExistsStmt = db.prepare('SELECT id FROM entities WHERE id = ?');
  const findEdgeExistsStmt = db.prepare(`
    SELECT id FROM entity_edges
    WHERE source_type = 'entity' AND source_id = ? AND target_type = 'entity' AND target_id = ? AND relation = ?
  `);
  const upsertProvenanceEntityStmt = db.prepare(`
    INSERT INTO import_sources (source, source_id, note_id, entity_id, imported_at)
    VALUES (?, ?, NULL, ?, unixepoch())
    ON CONFLICT(source, source_id) DO UPDATE SET
      entity_id = excluded.entity_id
    WHERE import_sources.entity_id IS NULL
  `);

  const preview: ImportPreviewItem[] = [];
  const errors: Array<{ source_id?: string; reason: string; message: string }> = [];

  let imported = 0;
  let wouldImport = 0;
  let skippedDuplicate = 0;
  let skippedLegacy = 0;
  let failed = 0;
  let entitiesImported = 0;
  let edgesImported = 0;
  let projectScoped = 0;
  let globalScoped = 0;
  let unknownScoped = 0;

  const pushPreview = (item: ImportPreviewItem) => {
    if (preview.length < previewLimit) {
      preview.push(item);
    }
  };

  const safeRecordDeadLetter = (
    reason: 'schema_invalid' | 'unparseable' | 'empty_content',
    payload: unknown
  ) => {
    try {
      recordDeadLetter({
        source: 'import',
        reason,
        producer: source,
        payload,
      });
    } catch (err) {
      logger.warn(
        { source, reason, error: err instanceof Error ? err.message : String(err) },
        'failed recording import dead letter'
      );
    }
  };

  // 1. Handle malformed records from adapter / CLI -> dead_letters (Rule 3)
  for (const bad of malformed) {
    failed++;
    errors.push({
      source_id: bad.source_id,
      reason: bad.reason,
      message: bad.message,
    });
    pushPreview({
      source_id: bad.source_id ?? 'unknown',
      status: 'failed',
      reason: bad.message,
    });
    if (!dryRun) {
      safeRecordDeadLetter(bad.reason, bad.payload);
    }
  }

  // Track entity IDs created/resolved in this batch (for MCP memory.json edges)
  const entityIdByKey = new Map<string, string>();
  const entityIdByName = new Map<string, string>();

  // 2. Process notes
  const seenInBatch = new Set<string>();
  for (const rec of notes) {
    const sourceId = typeof rec?.source_id === 'string' ? rec.source_id.trim() : '';
    const title = typeof rec?.title === 'string' ? rec.title.trim() : '';
    const content = typeof rec?.content === 'string' ? rec.content : '';

    if (!sourceId || !title || !content.trim()) {
      failed++;
      const msg = !sourceId
        ? 'Missing required source_id'
        : !title
          ? 'Missing required title'
          : 'Missing required non-empty content';
      const reason = !content.trim() ? 'empty_content' : 'schema_invalid';
      errors.push({ source_id: sourceId || undefined, reason, message: msg });
      pushPreview({
        source_id: sourceId || 'unknown',
        status: 'failed',
        title: title || undefined,
        reason: msg,
      });
      if (!dryRun) {
        safeRecordDeadLetter(reason, rec);
      }
      continue;
    }

    // Intra-batch deduplication
    if (seenInBatch.has(sourceId)) {
      skippedDuplicate++;
      pushPreview({
        source_id: sourceId,
        status: 'skipped_duplicate',
        title,
        reason: 'Duplicate source_id within batch',
      });
      continue;
    }
    seenInBatch.add(sourceId);

    // Check provenance table first
    const existingProv = findProvenanceStmt.get(source, sourceId) as
      | { note_id: string | null; entity_id: string | null }
      | undefined;
    if (existingProv) {
      skippedDuplicate++;
      pushPreview({
        source_id: sourceId,
        status: 'skipped_duplicate',
        note_id: existingProv.note_id ?? undefined,
        type: rec.type,
        title,
      });
      continue;
    }

    // AgentMemory-only legacy fallback: raw ID + matching title (or untitled legacy note with matching content)
    if (source === 'agentmemory') {
      const legacy = findLegacyNoteStmt.get(sourceId) as
        | { id: string; title: string; content: string }
        | undefined;
      const trimmedContent = content.trim();
      const isUntitledLegacyMatch =
        rec.title_explicit === false &&
        legacy?.title === 'Untitled Note' &&
        (legacy.content.trim() === trimmedContent ||
          legacy.content.trim() === redactSecrets(content).trim());
      if (legacy && (titlesMatch(legacy.title, title) || isUntitledLegacyMatch)) {
        if (!dryRun) {
          insertProvenanceStmt.run(source, sourceId, legacy.id, null);
        }
        skippedLegacy++;
        pushPreview({
          source_id: sourceId,
          status: 'skipped_legacy',
          note_id: legacy.id,
          type: rec.type,
          title: legacy.title,
          reason: isUntitledLegacyMatch
            ? 'Matched existing untitled legacy AgentMemory note by raw id and content'
            : 'Matched existing legacy AgentMemory note by raw id and title',
        });
        continue;
      }
    }

    // Validate note type and author_kind before dry_run check so preview and apply agree
    if (typeof rec.type !== 'string' || !VALID_NOTE_TYPES.has(rec.type)) {
      failed++;
      const message = `Invalid note type '${String(rec.type)}'`;
      errors.push({ source_id: sourceId, reason: 'schema_invalid', message });
      pushPreview({ source_id: sourceId, status: 'failed', title, reason: message });
      if (!dryRun) {
        safeRecordDeadLetter('schema_invalid', rec);
      }
      continue;
    }

    const authorKind = rec.author_kind ?? null;
    if (authorKind !== null && authorKind !== 'human' && authorKind !== 'agent') {
      failed++;
      const message = `Invalid author_kind '${String(authorKind)}'. Must be 'human', 'agent', or null`;
      errors.push({ source_id: sourceId, reason: 'schema_invalid', message });
      pushPreview({ source_id: sourceId, status: 'failed', title, reason: message });
      if (!dryRun) {
        safeRecordDeadLetter('schema_invalid', rec);
      }
      continue;
    }

    // Resolve explicit scope (Rule 4)
    const scoped = resolveRecordScope(rec, fallbackScope);
    if (!scoped.ok) {
      failed++;
      errors.push({
        source_id: sourceId,
        reason: 'schema_invalid',
        message: scoped.error,
      });
      pushPreview({
        source_id: sourceId,
        status: 'failed',
        title,
        reason: scoped.error,
      });
      if (!dryRun) {
        safeRecordDeadLetter('schema_invalid', rec);
      }
      continue;
    }

    const noteId = deriveNoteId(source, sourceId);

    if (dryRun) {
      if (scoped.scope === 'project') projectScoped++;
      else if (scoped.scope === 'global') globalScoped++;
      else unknownScoped++;
      wouldImport++;
      pushPreview({
        source_id: sourceId,
        status: 'would_import',
        note_id: noteId,
        type: rec.type,
        title,
        scope: scoped.scope,
        project_id: scoped.projectId,
      });
      continue;
    }

    // Guard non-string supersedes and enforce same-source + same-(scope, project_id) isolation (Rules 4 & 5).
    // Raw-ID fallback is permitted ONLY for AgentMemory legacy rows in the exact same (scope, project_id).
    let resolvedSupersedes: string | null = null;
    if (typeof rec.supersedes === 'string' && rec.supersedes.trim()) {
      const rawSup = rec.supersedes.trim();
      const sameScope = (parent: { id: string; scope: string; project_id: string | null } | undefined) =>
        Boolean(parent && parent.scope === scoped.scope && (parent.project_id ?? null) === scoped.projectId);

      const provParent = findProvenanceStmt.get(source, rawSup) as
        | { note_id: string | null }
        | undefined;
      if (provParent?.note_id) {
        const parentRow = findNoteScopeStmt.get(provParent.note_id) as
          | { id: string; scope: string; project_id: string | null }
          | undefined;
        if (sameScope(parentRow)) {
          resolvedSupersedes = parentRow!.id;
        }
      } else if (source === 'agentmemory') {
        const parentRow = findNoteScopeStmt.get(rawSup) as
          | { id: string; scope: string; project_id: string | null }
          | undefined;
        if (sameScope(parentRow)) {
          resolvedSupersedes = parentRow!.id;
        }
      }
    }

    const createdAt =
      typeof rec.created_at === 'number' && Number.isFinite(rec.created_at) && rec.created_at > 0
        ? Math.floor(rec.created_at)
        : undefined;
    const updatedAt =
      typeof rec.updated_at === 'number' && Number.isFinite(rec.updated_at) && rec.updated_at > 0
        ? Math.floor(rec.updated_at)
        : undefined;

    try {
      // Self-healing retry: if deterministic noteId already exists without provenance, link it instead of 500
      const existingById = findNoteScopeStmt.get(noteId) as
        | { id: string; scope: string; project_id: string | null }
        | undefined;
      if (existingById) {
        insertProvenanceStmt.run(source, sourceId, existingById.id, null);
        skippedDuplicate++;
        pushPreview({
          source_id: sourceId,
          status: 'skipped_duplicate',
          note_id: existingById.id,
          type: rec.type,
          title,
        });
        continue;
      }

      const created = transaction(db, () => {
        const note = createNote({
          id: noteId,
          scope: scoped.scope,
          project_id: scoped.projectId,
          type: rec.type,
          title,
          content,
          author: rec.author ?? source,
          authorKind: authorKind ?? 'agent',
          concepts: Array.isArray(rec.concepts) ? rec.concepts : [],
          files: Array.isArray(rec.files) ? rec.files : [],
          supersedes: resolvedSupersedes,
          createdAt,
          updatedAt,
        });
        insertProvenanceStmt.run(source, sourceId, note.id, null);
        return note;
      })();

      if (created.scope === 'project') projectScoped++;
      else if (created.scope === 'global') globalScoped++;
      else unknownScoped++;
      imported++;
      pushPreview({
        source_id: sourceId,
        status: 'imported',
        note_id: created.id,
        type: created.type,
        title: created.title,
        scope: created.scope,
        project_id: created.project_id,
      });
    } catch (err) {
      const errCode =
        err && typeof err === 'object' && 'code' in err ? String((err as any).code) : '';
      if (!MALFORMED_ERROR_CODES.has(errCode)) {
        // Rule 3: operational/DB errors must surface rather than be dead-lettered
        throw err;
      }
      failed++;
      const message = err instanceof Error ? err.message : String(err);
      errors.push({
        source_id: sourceId,
        reason: 'schema_invalid',
        message,
      });
      pushPreview({
        source_id: sourceId,
        status: 'failed',
        title,
        reason: message,
      });
      safeRecordDeadLetter('schema_invalid', rec);
    }
  }

  // 3. Process optional entities & edges (MCP memory.json) — idempotent via import_sources & entity_edges
  if (importEntities && !dryRun && entities.length > 0) {
    for (const ent of entities) {
      const existingProv = findProvenanceStmt.get(source, ent.source_id) as
        | { note_id: string | null; entity_id: string | null }
        | undefined;
      if (existingProv?.entity_id && findEntityExistsStmt.get(existingProv.entity_id)) {
        entityIdByKey.set(
          `${ent.entity_type.toLowerCase()}\0${ent.name.toLowerCase()}`,
          existingProv.entity_id
        );
        entityIdByName.set(ent.name.toLowerCase(), existingProv.entity_id);
        continue;
      }

      const scoped = resolveRecordScope(ent, fallbackScope);
      if (!scoped.ok) continue;
      try {
        const upserted = upsertEntity({
          scope: scoped.scope,
          project_id: scoped.projectId,
          entity_type: ent.entity_type,
          name: ent.name,
          description: ent.description ?? null,
          external_ref: `${source}:${ent.source_id}`,
          metadata_json: ent.metadata_json ?? null,
        });
        entityIdByKey.set(`${ent.entity_type.toLowerCase()}\0${ent.name.toLowerCase()}`, upserted.id);
        entityIdByName.set(ent.name.toLowerCase(), upserted.id);
        upsertProvenanceEntityStmt.run(source, ent.source_id, upserted.id);
        entitiesImported++;
      } catch (err) {
        logger.warn(
          { source, entity: ent.name, error: err instanceof Error ? err.message : String(err) },
          'failed importing entity'
        );
      }
    }

    for (const edge of edges) {
      const fromKey = edge.from_type
        ? `${edge.from_type.toLowerCase()}\0${edge.from_name.toLowerCase()}`
        : '';
      const toKey = edge.to_type
        ? `${edge.to_type.toLowerCase()}\0${edge.to_name.toLowerCase()}`
        : '';
      const fromId = (fromKey && entityIdByKey.get(fromKey)) || entityIdByName.get(edge.from_name.toLowerCase());
      const toId = (toKey && entityIdByKey.get(toKey)) || entityIdByName.get(edge.to_name.toLowerCase());
      if (!fromId || !toId) continue;

      if (findEdgeExistsStmt.get(fromId, toId, edge.relation)) {
        continue;
      }

      try {
        linkEntities({
          source_type: 'entity',
          source_id: fromId,
          target_type: 'entity',
          target_id: toId,
          relation: edge.relation,
        });
        edgesImported++;
      } catch (err) {
        logger.warn(
          { source, relation: edge.relation, error: err instanceof Error ? err.message : String(err) },
          'failed importing entity edge'
        );
      }
    }
  }

  logger.info(
    {
      source,
      dryRun,
      totalRead,
      imported,
      wouldImport,
      skippedDuplicate,
      skippedLegacy,
      failed,
      entitiesImported,
      edgesImported,
    },
    'memory import completed'
  );

  return {
    dry_run: dryRun,
    source,
    total_read: totalRead,
    imported,
    would_import: wouldImport,
    skipped_duplicate: skippedDuplicate,
    skipped_legacy: skippedLegacy,
    failed,
    entities_imported: entitiesImported,
    edges_imported: edgesImported,
    project_scoped: projectScoped,
    global_scoped: globalScoped,
    unknown_scoped: unknownScoped,
    preview,
    errors,
  };
}
