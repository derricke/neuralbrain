import { AuthorKind, NoteScope, NoteType } from '../memory/noteStore';

export type ImportSourceType = 'agentmemory' | 'mcp-memory-json' | 'generic';

export const IMPORT_SOURCES: readonly ImportSourceType[] = [
  'agentmemory',
  'mcp-memory-json',
  'generic',
];

export const VALID_IMPORT_NOTE_TYPES: readonly NoteType[] = [
  'fact',
  'architecture',
  'pattern',
  'workflow',
  'bug',
  'preference',
  'lesson',
];

/**
 * External scoring fields deliberately dropped per Rule 6
 * (no speculative strength/importance/score/confidence in Neuralbrain).
 */
export const DROPPED_SCORING_FIELDS = [
  'strength',
  'importance',
  'score',
  'confidence',
] as const;

export interface FieldMap {
  id?: string;
  title?: string;
  content?: string;
  type?: string;
  scope?: string;
  project?: string;
  concepts?: string;
  files?: string;
  author?: string;
  created_at?: string;
  updated_at?: string;
}

export interface NormalizedImportNote {
  source_id: string;
  type: NoteType;
  title: string;
  /** True when the source record provided an explicit non-empty title (used for legacy AgentMemory fallback). */
  title_explicit?: boolean;
  content: string;
  /** Explicit scope from the source record, if present. */
  scope?: NoteScope;
  /** Explicit project_id from the source record, if present. */
  project_id?: string | null;
  author?: string | null;
  author_kind?: AuthorKind | null;
  concepts?: string[];
  files?: string[];
  supersedes?: string | null;
  created_at?: number;
  updated_at?: number;
}

export interface NormalizedImportEntity {
  source_id: string;
  entity_type: string;
  name: string;
  description?: string | null;
  scope?: NoteScope;
  project_id?: string | null;
  metadata_json?: string | null;
}

export interface NormalizedImportEdge {
  from_name: string;
  from_type?: string;
  to_name: string;
  to_type?: string;
  relation: string;
}

export interface MalformedImportRecord {
  source_id?: string;
  reason: 'schema_invalid' | 'unparseable' | 'empty_content';
  message: string;
  payload: unknown;
}

export interface NormalizationResult {
  notes: NormalizedImportNote[];
  entities: NormalizedImportEntity[];
  edges: NormalizedImportEdge[];
  malformed: MalformedImportRecord[];
  total_read: number;
}

export interface ImportRequest {
  source: ImportSourceType;
  /** Defaults to true (preview mode, zero DB writes). */
  dry_run?: boolean;
  /** Explicit fallback scope when a source record omits scope/project (Rule 4). Defaults to 'unknown'. */
  default_scope?: NoteScope;
  /** Explicit fallback project_id when default_scope === 'project' (Rule 4). */
  default_project?: string | null;
  /** Pre-normalized notes (sent by host CLI). */
  records?: NormalizedImportNote[];
  /** Optional pre-normalized entities (MCP memory.json). */
  entities?: NormalizedImportEntity[];
  /** Optional pre-normalized edges (MCP memory.json). */
  edges?: NormalizedImportEdge[];
  /** Optional malformed records reported by host CLI so they route to dead_letters (Rule 3). */
  malformed?: MalformedImportRecord[];
  /** Raw JSON object, array, or JSONL string for service-side normalization. */
  raw?: unknown;
  /** Whether to import entities and entity_edges for MCP memory.json. Defaults to true. */
  import_entities?: boolean;
  /** Optional field mapping for the generic JSON/JSONL adapter (--map). */
  map?: FieldMap;
  /** Optional max number of preview rows returned (default 100, max 500). */
  preview_limit?: number;
}

export type ImportItemStatus =
  | 'would_import'
  | 'imported'
  | 'skipped_duplicate'
  | 'skipped_legacy'
  | 'failed';

export interface ImportPreviewItem {
  source_id: string;
  status: ImportItemStatus;
  note_id?: string;
  type?: NoteType;
  title?: string;
  scope?: NoteScope;
  project_id?: string | null;
  reason?: string;
}

export interface ImportResult {
  dry_run: boolean;
  source: ImportSourceType;
  total_read: number;
  imported: number;
  would_import: number;
  skipped_duplicate: number;
  skipped_legacy: number;
  failed: number;
  entities_imported: number;
  edges_imported: number;
  project_scoped: number;
  global_scoped: number;
  unknown_scoped: number;
  preview: ImportPreviewItem[];
  errors: Array<{ source_id?: string; reason: string; message: string }>;
}

export interface DetectedMemorySource {
  source: ImportSourceType;
  kind: 'live_url' | 'file';
  location: string;
  label: string;
  estimated_count?: number;
}
