import { EventEmitter } from 'events';
import { redactSecrets } from './redactSecrets';

export type BrainEventCategory =
  | 'SESSION'
  | 'CONVERSATION'
  | 'FILE READ'
  | 'FILE EDIT'
  | 'COMMAND'
  | 'MCP TOOL'
  | 'TOOL CALL'
  | 'ERROR'
  | 'NOTE'
  | 'ACTION'
  | 'TRAJECTORY'
  | 'SUMMARY'
  | 'GRAPH'
  | 'DEAD LETTER';

export type BrainEventVariant = 'emerald' | 'amber' | 'rose' | 'neutral';

export type BrainEventDomain =
  | 'sessions'
  | 'observations'
  | 'notes'
  | 'actions'
  | 'trajectories'
  | 'summaries'
  | 'graph'
  | 'dead_letters';

export interface BrainLiveEvent {
  seq: number;
  id: string;
  category: BrainEventCategory | string;
  variant: BrainEventVariant;
  domain: BrainEventDomain;
  message: string;
  project_id: string | null;
  record_id: string | null;
  timestamp: string;
}

export interface EmitBrainEventInput {
  category: BrainEventCategory | string;
  variant: BrainEventVariant;
  domain: BrainEventDomain;
  message: string;
  project_id?: string | null;
  record_id?: string | null;
  timestamp?: string;
}

export const MAX_RECENT_EVENTS = 100;
const MAX_EVENT_MESSAGE_CHARS = 180;

const READ_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'glob',
  'grep',
  'find_by_name',
  'list_dir',
  'ls',
]);

const EDIT_TOOLS = new Set([
  'edit',
  'edit_file',
  'write',
  'write_file',
  'multi_edit',
  'notebook_edit',
  'replace_file_content',
  'multi_replace_file_content',
]);

const COMMAND_TOOLS = new Set(['bash', 'run_command', 'shell', 'exec']);

const emitter = new EventEmitter();
emitter.setMaxListeners(64);

let nextSeq = 0;
let recentEvents: BrainLiveEvent[] = [];

function safeSliceUtf16Prefix(str: string, maxEnd: number): string {
  if (maxEnd <= 0) return '';
  if (maxEnd >= str.length) return str;
  let end = maxEnd;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

/**
 * Redacts secrets, collapses whitespace runs to single spaces (linear O(n), no ReDoS),
 * and caps the message at `maxChars` without splitting UTF-16 surrogate pairs.
 */
export function formatLiveEventMessage(
  raw: unknown,
  maxChars: number = MAX_EVENT_MESSAGE_CHARS
): string {
  if (raw === null || raw === undefined) return '';
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : MAX_EVENT_MESSAGE_CHARS;
  if (limit === 0) return '';
  const boundedInput = safeSliceUtf16Prefix(String(raw), Math.max(limit * 8, 2048));
  const redacted = redactSecrets(boundedInput);

  const chars: string[] = [];
  let inSpace = true;
  for (let i = 0; i < redacted.length; i++) {
    const ch = redacted.charCodeAt(i);
    const isWs =
      ch === 0x20 ||
      (ch >= 0x09 && ch <= 0x0d) ||
      ch === 0xa0 ||
      ch === 0x1680 ||
      (ch >= 0x2000 && ch <= 0x200a) ||
      ch === 0x2028 ||
      ch === 0x2029 ||
      ch === 0x202f ||
      ch === 0x205f ||
      ch === 0x3000 ||
      ch === 0xfeff;
    if (isWs) {
      if (!inSpace) {
        chars.push(' ');
        inSpace = true;
      }
    } else {
      chars.push(redacted[i]);
      inSpace = false;
    }
  }
  if (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
  }
  const collapsed = chars.join('');
  if (collapsed.length <= limit) return collapsed;
  if (limit <= 3) return safeSliceUtf16Prefix(collapsed, limit);

  let prefix = safeSliceUtf16Prefix(collapsed, limit - 3);
  while (prefix.length > 0 && prefix[prefix.length - 1] === ' ') {
    prefix = prefix.slice(0, -1);
  }
  return `${prefix}...`;
}

export function classifyObservationEvent(obs: {
  failed?: number | boolean | null;
  kind?: string | null;
  tool_name?: string | null;
}): { category: BrainEventCategory; variant: BrainEventVariant } {
  if (obs.failed === 1 || obs.failed === true) {
    return { category: 'ERROR', variant: 'rose' };
  }
  if (obs.kind === 'prompt' || obs.kind === 'response') {
    return { category: 'CONVERSATION', variant: 'neutral' };
  }

  const tool = typeof obs.tool_name === 'string' ? obs.tool_name.trim().toLowerCase() : '';
  if (tool && READ_TOOLS.has(tool)) {
    return { category: 'FILE READ', variant: 'neutral' };
  }
  if (tool && EDIT_TOOLS.has(tool)) {
    return { category: 'FILE EDIT', variant: 'emerald' };
  }
  if (tool && COMMAND_TOOLS.has(tool)) {
    return { category: 'COMMAND', variant: 'amber' };
  }
  if (
    tool &&
    (tool.startsWith('mcp__') || tool.startsWith('brain_') || tool.startsWith('memory_'))
  ) {
    return { category: 'MCP TOOL', variant: 'emerald' };
  }
  return { category: 'TOOL CALL', variant: 'neutral' };
}

export function formatObservationEventMessage(obs: {
  failed?: number | boolean | null;
  kind?: string | null;
  tool_name?: string | null;
  file_path?: string | null;
  input?: string | null;
  output?: string | null;
}): string {
  if (obs.kind === 'prompt' || obs.kind === 'response') {
    const label = obs.kind === 'prompt' ? 'Prompt' : 'Response';
    const preview =
      (typeof obs.input === 'string' && obs.input.trim()) ||
      (typeof obs.output === 'string' && obs.output.trim()) ||
      '';
    return preview ? `${label}: ${preview}` : label;
  }

  const tool = (typeof obs.tool_name === 'string' && obs.tool_name.trim()) || obs.kind || 'tool';
  const target =
    (typeof obs.file_path === 'string' && obs.file_path.trim()) ||
    (typeof obs.input === 'string' && obs.input.trim()) ||
    (typeof obs.output === 'string' && obs.output.trim()) ||
    '';
  return target ? `${tool}: ${target}` : tool;
}

/**
 * Emits a live event to all active SSE subscribers and appends to the bounded ring buffer.
 * Wrapped in try/catch so telemetry NEVER disrupts or rejects SQLite store writes.
 */
export function emitBrainEvent(input: EmitBrainEventInput): BrainLiveEvent | null {
  try {
    nextSeq += 1;
    const seq = nextSeq;
    const tsMs = Date.now();
    const timestamp =
      typeof input.timestamp === 'string' && input.timestamp.trim()
        ? input.timestamp.trim()
        : new Date(tsMs).toISOString();

    const event: BrainLiveEvent = {
      seq,
      id: `evt_${seq}_${tsMs}`,
      category: input.category,
      variant: input.variant,
      domain: input.domain,
      message: formatLiveEventMessage(input.message, MAX_EVENT_MESSAGE_CHARS),
      project_id: input.project_id ?? null,
      record_id: input.record_id ?? null,
      timestamp,
    };

    recentEvents.unshift(event);
    if (recentEvents.length > MAX_RECENT_EVENTS) {
      recentEvents.length = MAX_RECENT_EVENTS;
    }

    emitter.emit('brain_event', event);
    return event;
  } catch {
    return null;
  }
}

export function subscribeBrainEvents(listener: (event: BrainLiveEvent) => void): () => void {
  emitter.on('brain_event', listener);
  return () => {
    emitter.off('brain_event', listener);
  };
}

export function getRecentBrainEvents(limit = 50): BrainLiveEvent[] {
  const bounded = Number.isFinite(limit)
    ? Math.max(0, Math.min(Math.trunc(limit), MAX_RECENT_EVENTS))
    : 50;
  return recentEvents.slice(0, bounded);
}

export function resetBrainEventBusForTesting(): void {
  nextSeq = 0;
  recentEvents = [];
  emitter.removeAllListeners('brain_event');
}
