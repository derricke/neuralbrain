import { createHash } from 'crypto';
import { parseTimestampMs } from '../lib/recurrence';
import { NoteScope, NoteType } from '../memory/noteStore';
import {
  FieldMap,
  ImportSourceType,
  MalformedImportRecord,
  NormalizationResult,
  NormalizedImportEdge,
  NormalizedImportEntity,
  NormalizedImportNote,
  VALID_IMPORT_NOTE_TYPES,
} from './types';

const VALID_TYPE_SET = new Set<string>(VALID_IMPORT_NOTE_TYPES);
const VALID_SCOPE_SET = new Set<string>(['project', 'global', 'unknown']);

function hashId(parts: string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 24);
}

function getByDotPath(obj: Record<string, unknown>, pathExpr: string): unknown {
  const segments = pathExpr.split('.').map((s) => s.trim()).filter(Boolean);
  let cur: unknown = obj;
  for (const seg of segments) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function pickFirst(
  obj: Record<string, unknown>,
  mappedPath: string | undefined,
  fallbacks: string[]
): unknown {
  if (mappedPath && mappedPath.trim()) {
    return getByDotPath(obj, mappedPath.trim());
  }
  for (const key of fallbacks) {
    const val = getByDotPath(obj, key);
    if (val !== undefined && val !== null) {
      return val;
    }
  }
  return undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asIdString(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return asNonEmptyString(value);
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(
      new Set(
        value
          .map((item) => (typeof item === 'string' ? item.trim() : ''))
          .filter(Boolean)
      )
    );
  }
  if (typeof value === 'string' && value.trim()) {
    return Array.from(
      new Set(
        value
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      )
    );
  }
  return [];
}

function toUnixSeconds(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Heuristic: treat values >= 1e12 as milliseconds
    return value >= 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = parseTimestampMs(value.trim());
    if (ms !== null && ms > 0) {
      return Math.floor(ms / 1000);
    }
  }
  return undefined;
}

function normalizeNoteType(value: unknown): NoteType {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (VALID_TYPE_SET.has(lower)) {
      return lower as NoteType;
    }
  }
  return 'fact';
}

function normalizeSourceScope(
  rawScope: unknown,
  rawProject: unknown
): { scope?: NoteScope; project_id?: string | null; error?: string } {
  const project = asNonEmptyString(rawProject);
  const hasRawScope =
    rawScope !== undefined &&
    rawScope !== null &&
    (typeof rawScope !== 'string' || rawScope.trim().length > 0);

  if (hasRawScope) {
    if (typeof rawScope !== 'string') {
      return {
        error: `Invalid scope '${String(rawScope)}'. Must be 'project', 'global', or 'unknown'`,
      };
    }
    const scopeStr = rawScope.trim().toLowerCase();
    if (!VALID_SCOPE_SET.has(scopeStr)) {
      return {
        error: `Invalid scope '${rawScope.trim()}'. Must be 'project', 'global', or 'unknown'`,
      };
    }
    if ((scopeStr === 'global' || scopeStr === 'unknown') && project) {
      return {
        error: `Conflicting scope '${scopeStr}' with non-empty project_id '${project}'`,
      };
    }
    if (scopeStr === 'project') {
      if (!project) {
        return { error: "scope 'project' requires a non-empty project_id" };
      }
      return { scope: 'project', project_id: project };
    }
    return { scope: scopeStr as NoteScope, project_id: null };
  }

  if (project) {
    return { scope: 'project', project_id: project };
  }
  return {};
}

function deriveTitleFromContent(content: string): string {
  const firstLine = content.split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) return 'Untitled Note';
  return firstLine.length > 100 ? `${firstLine.slice(0, 97)}...` : firstLine;
}

/**
 * Parse a string as either JSON or JSONL (newline-delimited JSON objects).
 * Unparseable lines are captured as malformed records for dead-letter routing.
 */
export function parseJsonOrJsonl(
  raw: unknown,
  options?: { allowJsonlObjects?: boolean }
): { value: unknown; malformed: MalformedImportRecord[] } {
  const malformed: MalformedImportRecord[] = [];
  if (typeof raw !== 'string') {
    return { value: raw, malformed };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return { value: [], malformed };
  }

  // First try parsing as a single JSON document
  try {
    return { value: JSON.parse(trimmed), malformed };
  } catch {
    if (options?.allowJsonlObjects === false) {
      malformed.push({
        reason: 'unparseable',
        message: 'Input is not valid JSON',
        payload: trimmed.slice(0, 2000),
      });
      return { value: [], malformed };
    }
  }

  // Fall back to JSONL line-by-line
  const lines = trimmed.split(/\r?\n/);
  const items: unknown[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      items.push(JSON.parse(line));
    } catch {
      malformed.push({
        source_id: `line:${i + 1}`,
        reason: 'unparseable',
        message: `Invalid JSON at line ${i + 1}`,
        payload: line.slice(0, 2000),
      });
    }
  }
  return { value: items, malformed };
}

/**
 * Adapter: AgentMemory export / REST response (`memories` array or top-level array).
 * - Preserves all 7 note types including `lesson`.
 * - Drops external scoring fields (`strength`, `importance`, `score`, `confidence`) per Rule 6.
 * - Uses source `project` when present; otherwise leaves scope unset so fallback applies (Rule 4).
 */
export function normalizeAgentMemory(raw: unknown): NormalizationResult {
  const parsed = parseJsonOrJsonl(raw);
  const malformed: MalformedImportRecord[] = [...parsed.malformed];
  const notes: NormalizedImportNote[] = [];

  let items: unknown[] = [];
  if (Array.isArray(parsed.value)) {
    items = parsed.value;
  } else if (parsed.value && typeof parsed.value === 'object') {
    const obj = parsed.value as Record<string, unknown>;
    if (Array.isArray(obj.memories)) {
      items = obj.memories;
    } else if (Array.isArray(obj.items)) {
      items = obj.items;
    } else if (Array.isArray(obj.records)) {
      items = obj.records;
    } else {
      malformed.push({
        reason: 'schema_invalid',
        message: 'Expected AgentMemory payload to be an array or an object with a memories array',
        payload: parsed.value,
      });
      return { notes, entities: [], edges: [], malformed, total_read: malformed.length };
    }
  } else if (parsed.malformed.length === 0) {
    malformed.push({
      reason: 'schema_invalid',
      message: 'Expected AgentMemory payload to be an array or object',
      payload: parsed.value,
    });
    return { notes, entities: [], edges: [], malformed, total_read: malformed.length };
  }

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      malformed.push({
        source_id: `index:${idx}`,
        reason: 'schema_invalid',
        message: `Record at index ${idx} is not an object`,
        payload: item,
      });
      continue;
    }

    const rec = item as Record<string, unknown>;
    const rawId = asIdString(rec.id);
    const content = asNonEmptyString(rec.content);
    const rawTitle = asNonEmptyString(rec.title);

    if (!content) {
      malformed.push({
        source_id: rawId ?? `index:${idx}`,
        reason: 'empty_content',
        message: `Record '${rawId ?? `index:${idx}`}' is missing required non-empty content`,
        payload: rec,
      });
      continue;
    }

    const type = normalizeNoteType(rec.type);
    const title = rawTitle ?? deriveTitleFromContent(content);
    const sourceId = rawId ?? hashId(['agentmemory', type, title, content]);

    const origin =
      rec.origin && typeof rec.origin === 'object' && !Array.isArray(rec.origin)
        ? (rec.origin as Record<string, unknown>)
        : undefined;
    const author = asNonEmptyString(origin?.channel) ?? asNonEmptyString(rec.author) ?? 'agentmemory';

    const scoped = normalizeSourceScope(rec.scope, rec.project ?? rec.project_id);
    if (scoped.error) {
      malformed.push({
        source_id: sourceId,
        reason: 'schema_invalid',
        message: scoped.error,
        payload: rec,
      });
      continue;
    }
    const { scope, project_id } = scoped;

    const supersedesRaw = rec.supersedes;
    let supersedes: string | null = null;
    if (Array.isArray(supersedesRaw) && supersedesRaw.length > 0) {
      supersedes = asNonEmptyString(supersedesRaw[0]) ?? null;
    } else if (typeof supersedesRaw === 'string') {
      supersedes = asNonEmptyString(supersedesRaw) ?? null;
    }

    // Rule 6: strength, importance, score, confidence are deliberately NOT copied.
    notes.push({
      source_id: sourceId,
      type,
      title,
      title_explicit: Boolean(rawTitle),
      content,
      ...(scope !== undefined ? { scope, project_id } : {}),
      author,
      author_kind: 'agent',
      concepts: asStringArray(rec.concepts),
      files: asStringArray(rec.files),
      supersedes,
      created_at: toUnixSeconds(rec.createdAt ?? rec.created_at),
      updated_at: toUnixSeconds(rec.updatedAt ?? rec.updated_at),
    });
  }

  return {
    notes,
    entities: [],
    edges: [],
    malformed,
    total_read: notes.length + malformed.length,
  };
}

/**
 * Adapter: MCP knowledge-graph `memory.json` / JSONL (`@modelcontextprotocol/server-memory`).
 * Supports:
 * - JSON object `{ entities: [...], relations: [...] }`
 * - JSONL lines `{ type: 'entity', name, entityType, observations }` / `{ type: 'relation', from, to, relationType }`
 * Maps each entity to a curated note AND optionally to `entities` / `entity_edges`.
 */
export function normalizeMcpMemoryJson(raw: unknown): NormalizationResult {
  const parsed = parseJsonOrJsonl(raw);
  const malformed: MalformedImportRecord[] = [...parsed.malformed];
  const notes: NormalizedImportNote[] = [];
  const entities: NormalizedImportEntity[] = [];
  const edges: NormalizedImportEdge[] = [];

  const rawEntities: unknown[] = [];
  const rawRelations: unknown[] = [];

  if (Array.isArray(parsed.value)) {
    for (let i = 0; i < parsed.value.length; i++) {
      const entry = parsed.value[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        malformed.push({
          source_id: `index:${i}`,
          reason: 'schema_invalid',
          message: `MCP memory entry at index ${i} is not an object`,
          payload: entry,
        });
        continue;
      }
      const obj = entry as Record<string, unknown>;
      const entryType = asNonEmptyString(obj.type)?.toLowerCase();
      if (entryType === 'entity' || (obj.name && obj.entityType)) {
        rawEntities.push(obj);
      } else if (entryType === 'relation' || (obj.from && obj.to && obj.relationType)) {
        rawRelations.push(obj);
      } else {
        malformed.push({
          source_id: `index:${i}`,
          reason: 'schema_invalid',
          message: `Unrecognized MCP memory entry type at index ${i}`,
          payload: obj,
        });
      }
    }
  } else if (parsed.value && typeof parsed.value === 'object') {
    const obj = parsed.value as Record<string, unknown>;
    if (Array.isArray(obj.entities) || Array.isArray(obj.relations)) {
      if (Array.isArray(obj.entities)) rawEntities.push(...obj.entities);
      if (Array.isArray(obj.relations)) rawRelations.push(...obj.relations);
    } else {
      // Single-line JSONL file parses as one object rather than an array
      const entryType = asNonEmptyString(obj.type)?.toLowerCase();
      if (entryType === 'entity' || (obj.name && obj.entityType)) {
        rawEntities.push(obj);
      } else if (entryType === 'relation' || (obj.from && obj.to && obj.relationType)) {
        rawRelations.push(obj);
      } else {
        malformed.push({
          reason: 'schema_invalid',
          message: 'Expected MCP memory.json with entities/relations arrays or JSONL records',
          payload: parsed.value,
        });
        return { notes, entities, edges, malformed, total_read: malformed.length };
      }
    }
  } else if (parsed.malformed.length === 0) {
    malformed.push({
      reason: 'schema_invalid',
      message: 'Expected MCP memory.json object or JSONL array',
      payload: parsed.value,
    });
    return { notes, entities, edges, malformed, total_read: malformed.length };
  }

  for (let i = 0; i < rawEntities.length; i++) {
    const item = rawEntities[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      malformed.push({
        source_id: `entity:${i}`,
        reason: 'schema_invalid',
        message: `Entity at index ${i} is not an object`,
        payload: item,
      });
      continue;
    }

    const obj = item as Record<string, unknown>;
    const name = asNonEmptyString(obj.name);
    if (!name) {
      malformed.push({
        source_id: `entity:${i}`,
        reason: 'schema_invalid',
        message: `Entity at index ${i} is missing required name`,
        payload: obj,
      });
      continue;
    }

    const entityType = asNonEmptyString(obj.entityType ?? obj.entity_type) ?? 'concept';
    const observations = asStringArray(obj.observations);
    const description = asNonEmptyString(obj.description);
    const content =
      observations.length > 0
        ? observations.map((obs) => `- ${obs}`).join('\n')
        : description ?? '';

    if (!content) {
      malformed.push({
        source_id: `entity:${entityType}:${name}`,
        reason: 'empty_content',
        message: `Entity '${name}' has no observations or description`,
        payload: obj,
      });
      continue;
    }

    const sourceId = `entity:${hashId([entityType.toLowerCase(), name.toLowerCase()])}`;
    const scoped = normalizeSourceScope(obj.scope, obj.project ?? obj.project_id);
    if (scoped.error) {
      malformed.push({
        source_id: sourceId,
        reason: 'schema_invalid',
        message: scoped.error,
        payload: obj,
      });
      continue;
    }
    const { scope, project_id } = scoped;

    notes.push({
      source_id: sourceId,
      type: 'fact',
      title: name,
      content,
      ...(scope !== undefined ? { scope, project_id } : {}),
      author: 'mcp-memory-json',
      author_kind: 'agent',
      concepts: [entityType],
      files: [],
    });

    entities.push({
      source_id: sourceId,
      entity_type: entityType,
      name,
      description: observations.length > 0 ? observations.join('; ') : description ?? null,
      ...(scope !== undefined ? { scope, project_id } : {}),
      metadata_json: JSON.stringify({
        imported_from: 'mcp-memory-json',
        observation_count: observations.length,
      }),
    });
  }

  for (let i = 0; i < rawRelations.length; i++) {
    const item = rawRelations[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      malformed.push({
        source_id: `relation:${i}`,
        reason: 'schema_invalid',
        message: `Relation at index ${i} is not an object`,
        payload: item,
      });
      continue;
    }

    const obj = item as Record<string, unknown>;
    const fromName = asNonEmptyString(obj.from);
    const toName = asNonEmptyString(obj.to);
    const relation = asNonEmptyString(obj.relationType ?? obj.relation);

    if (!fromName || !toName || !relation) {
      malformed.push({
        source_id: `relation:${i}`,
        reason: 'schema_invalid',
        message: `Relation at index ${i} requires non-empty from, to, and relationType`,
        payload: obj,
      });
      continue;
    }

    edges.push({
      from_name: fromName,
      from_type: asNonEmptyString(obj.fromType ?? obj.from_type),
      to_name: toName,
      to_type: asNonEmptyString(obj.toType ?? obj.to_type),
      relation,
    });
  }

  return {
    notes,
    entities,
    edges,
    malformed,
    total_read: notes.length + malformed.length,
  };
}

/**
 * Adapter: Generic JSON / JSONL with optional `--map` field mapping.
 * Enables Mem0/OpenMemory export files and custom JSON/JSONL dumps without
 * committing to unverified live API presets.
 */
export function normalizeGenericRecords(raw: unknown, map?: FieldMap): NormalizationResult {
  const parsed = parseJsonOrJsonl(raw);
  const malformed: MalformedImportRecord[] = [...parsed.malformed];
  const notes: NormalizedImportNote[] = [];

  let items: unknown[] = [];
  if (Array.isArray(parsed.value)) {
    items = parsed.value;
  } else if (parsed.value && typeof parsed.value === 'object') {
    const obj = parsed.value as Record<string, unknown>;
    const candidate = obj.items ?? obj.records ?? obj.notes ?? obj.memories ?? obj.data ?? obj.results;
    if (Array.isArray(candidate)) {
      items = candidate;
    } else if (
      pickFirst(obj, map?.content, ['content', 'text', 'body', 'memory', 'value']) !== undefined
    ) {
      // Single-line JSONL file parses as one record object rather than a wrapper
      items = [obj];
    } else {
      malformed.push({
        reason: 'schema_invalid',
        message: 'Expected a JSON array, JSONL lines, or an object with items/records/notes/memories/data array',
        payload: parsed.value,
      });
      return { notes, entities: [], edges: [], malformed, total_read: malformed.length };
    }
  } else if (parsed.malformed.length === 0) {
    malformed.push({
      reason: 'schema_invalid',
      message: 'Expected JSON array, object, or JSONL input',
      payload: parsed.value,
    });
    return { notes, entities: [], edges: [], malformed, total_read: malformed.length };
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      malformed.push({
        source_id: `index:${i}`,
        reason: 'schema_invalid',
        message: `Record at index ${i} is not an object`,
        payload: item,
      });
      continue;
    }

    const rec = item as Record<string, unknown>;
    const rawId = asIdString(pickFirst(rec, map?.id, ['id', 'memory_id', 'uuid']));
    const content = asNonEmptyString(
      pickFirst(rec, map?.content, ['content', 'text', 'body', 'memory', 'value'])
    );

    if (!content) {
      malformed.push({
        source_id: rawId ?? `index:${i}`,
        reason: 'empty_content',
        message: `Record '${rawId ?? `index:${i}`}' is missing required non-empty content`,
        payload: rec,
      });
      continue;
    }

    const type = normalizeNoteType(pickFirst(rec, map?.type, ['type', 'kind', 'category']));
    const rawTitle = asNonEmptyString(pickFirst(rec, map?.title, ['title', 'name', 'summary']));
    const title = rawTitle ?? deriveTitleFromContent(content);
    const sourceId = rawId ?? hashId(['generic', type, title, content]);

    const rawScope = pickFirst(rec, map?.scope, ['scope']);
    const rawProject = pickFirst(rec, map?.project, ['project', 'project_id', 'projectId']);
    const scoped = normalizeSourceScope(rawScope, rawProject);
    if (scoped.error) {
      malformed.push({
        source_id: sourceId,
        reason: 'schema_invalid',
        message: scoped.error,
        payload: rec,
      });
      continue;
    }
    const { scope, project_id } = scoped;

    const concepts = asStringArray(pickFirst(rec, map?.concepts, ['concepts', 'tags', 'labels']));
    const files = asStringArray(pickFirst(rec, map?.files, ['files', 'file_paths', 'paths']));
    const author =
      asNonEmptyString(pickFirst(rec, map?.author, ['author', 'origin.channel'])) ?? 'generic-import';

    const createdAt = toUnixSeconds(
      pickFirst(rec, map?.created_at, ['created_at', 'createdAt', 'timestamp'])
    );
    const updatedAt = toUnixSeconds(
      pickFirst(rec, map?.updated_at, ['updated_at', 'updatedAt'])
    );

    // Rule 6: strength, importance, score, confidence are deliberately NOT copied.
    notes.push({
      source_id: sourceId,
      type,
      title,
      content,
      ...(scope !== undefined ? { scope, project_id } : {}),
      author,
      author_kind: 'agent',
      concepts,
      files,
      created_at: createdAt,
      updated_at: updatedAt,
    });
  }

  return {
    notes,
    entities: [],
    edges: [],
    malformed,
    total_read: notes.length + malformed.length,
  };
}

export function normalizeBySource(
  source: ImportSourceType,
  raw: unknown,
  map?: FieldMap
): NormalizationResult {
  switch (source) {
    case 'agentmemory':
      return normalizeAgentMemory(raw);
    case 'mcp-memory-json':
      return normalizeMcpMemoryJson(raw);
    case 'generic':
      return normalizeGenericRecords(raw, map);
  }
}

/**
 * Parse CLI `--map` flag (`target=source,target2=source2`, e.g. `content=memory,project=metadata.proj`).
 */
export function parseFieldMapArg(raw: string): FieldMap {
  const map: FieldMap = {};
  const allowed = new Set<keyof FieldMap>([
    'id',
    'title',
    'content',
    'type',
    'scope',
    'project',
    'concepts',
    'files',
    'author',
    'created_at',
    'updated_at',
  ]);
  for (const pair of raw.split(',')) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0 || eq === trimmed.length - 1) {
      throw new Error(`Invalid --map entry '${trimmed}'. Expected key=sourceField (e.g. content=text)`);
    }
    const key = trimmed.slice(0, eq).trim() as keyof FieldMap;
    const sourceField = trimmed.slice(eq + 1).trim();
    if (!allowed.has(key)) {
      throw new Error(
        `Unknown --map target field '${key}'. Allowed: ${Array.from(allowed).join(', ')}`
      );
    }
    map[key] = sourceField;
  }
  return map;
}
