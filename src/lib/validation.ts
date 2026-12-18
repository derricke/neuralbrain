/**
 * Shared input validation and numeric bound helpers used across stores and HTTP/MCP routes.
 */

function makeSchemaInvalidError(message: string): Error {
  const err = new Error(message);
  (err as { code?: string }).code = 'SCHEMA_INVALID';
  return err;
}

/**
 * Validates an optional string field.
 * - `undefined` or `null` -> `null`
 * - non-string -> throws Error with `code = 'SCHEMA_INVALID'`
 * - whitespace-only string -> `null`, otherwise trimmed string
 */
export function optionalString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw makeSchemaInvalidError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export interface ClampLimitOptions {
  /**
   * How to handle finite non-positive numbers (`<= 0`):
   * - `'default'` (default): return `defaultLimit`
   * - `'min'`: clamp up to `1`
   */
  nonPositiveFallback?: 'default' | 'min';
}

/**
 * Clamps a numeric `limit` argument into `[1, maxLimit]` (falling back to `defaultLimit`
 * when undefined or non-finite, and per `nonPositiveFallback` when `<= 0`).
 */
export function clampLimit(
  raw: number | undefined,
  defaultLimit = 80,
  maxLimit = 200,
  options?: ClampLimitOptions
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return defaultLimit;
  }
  if (raw <= 0) {
    return options?.nonPositiveFallback === 'min' ? 1 : defaultLimit;
  }
  return Math.max(1, Math.min(Math.floor(raw), maxLimit));
}

/**
 * Parses an arbitrary query/body `limit` value into a bounded positive integer in `[1, maxLimit]`,
 * falling back to `defaultLimit` when missing, non-numeric, or `<= 0`.
 */
export function parseBoundedLimit(raw: unknown, defaultLimit = 50, maxLimit = 200): number {
  if (raw === undefined || raw === null || raw === '') return defaultLimit;
  const parsed = parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultLimit;
  return Math.min(parsed, maxLimit);
}

/**
 * Parses an optional boolean query or body parameter (`true`/`false`/`'true'`/`'false'`/`'1'`/`'0'`),
 * returning `undefined` when omitted or unrecognized.
 */
export function parseOptionalBoolQuery(raw: unknown): boolean | undefined {
  if (raw === true) return true;
  if (raw === false) return false;
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (norm === 'true' || norm === '1') return true;
    if (norm === 'false' || norm === '0') return false;
  }
  return undefined;
}
