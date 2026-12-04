import { clampLimit, optionalString, parseBoundedLimit } from '../../lib/validation';
import { toIsoTimestamp } from '../../lib/recurrence';

describe('src/lib/validation', () => {
  describe('optionalString', () => {
    it('returns null for null, undefined, and whitespace-only strings', () => {
      expect(optionalString(undefined, 'name')).toBeNull();
      expect(optionalString(null, 'name')).toBeNull();
      expect(optionalString('', 'name')).toBeNull();
      expect(optionalString('   \t\n ', 'name')).toBeNull();
    });

    it('trims valid strings', () => {
      expect(optionalString('  hello  ', 'name')).toBe('hello');
    });

    it('throws SCHEMA_INVALID for non-string values', () => {
      for (const bad of [42, true, {}, []]) {
        let caught: (Error & { code?: string }) | null = null;
        try {
          optionalString(bad, 'description');
        } catch (err) {
          caught = err as Error & { code?: string };
        }
        expect(caught).not.toBeNull();
        expect(caught!.code).toBe('SCHEMA_INVALID');
        expect(caught!.message).toBe('description must be a string');
      }
    });
  });

  describe('clampLimit', () => {
    it('falls back to defaultLimit for undefined, non-finite, and non-positive by default', () => {
      expect(clampLimit(undefined, 80, 200)).toBe(80);
      expect(clampLimit(Number.NaN, 50, 200)).toBe(50);
      expect(clampLimit(Number.POSITIVE_INFINITY, 50, 200)).toBe(50);
      expect(clampLimit(0, 80, 200)).toBe(80);
      expect(clampLimit(-10, 80, 200)).toBe(80);
    });

    it('clamps non-positive numbers to 1 when nonPositiveFallback is min', () => {
      expect(clampLimit(0, 50, 200, { nonPositiveFallback: 'min' })).toBe(1);
      expect(clampLimit(-5, 50, 200, { nonPositiveFallback: 'min' })).toBe(1);
      expect(clampLimit(undefined, 50, 200, { nonPositiveFallback: 'min' })).toBe(50);
    });

    it('floors positive values and caps at maxLimit', () => {
      expect(clampLimit(12.9, 50, 200)).toBe(12);
      expect(clampLimit(500, 50, 200)).toBe(200);
      expect(clampLimit(0.5, 50, 200)).toBe(1);
    });
  });

  describe('parseBoundedLimit', () => {
    it('parses strings and numbers and enforces default/max bounds', () => {
      expect(parseBoundedLimit(undefined, 50, 200)).toBe(50);
      expect(parseBoundedLimit(null, 50, 200)).toBe(50);
      expect(parseBoundedLimit('', 50, 200)).toBe(50);
      expect(parseBoundedLimit('abc', 50, 200)).toBe(50);
      expect(parseBoundedLimit('0', 50, 200)).toBe(50);
      expect(parseBoundedLimit('-3', 50, 200)).toBe(50);
      expect(parseBoundedLimit('25', 50, 200)).toBe(25);
      expect(parseBoundedLimit(999, 50, 200)).toBe(200);
    });
  });
});

describe('toIsoTimestamp (src/lib/recurrence)', () => {
  it('converts Unix seconds, Unix ms, numeric strings, SQLite UTC strings, ISO strings, and Dates', () => {
    expect(toIsoTimestamp(1_700_000_000)).toBe('2023-11-14T22:13:20.000Z');
    expect(toIsoTimestamp(1_700_000_000_000)).toBe('2023-11-14T22:13:20.000Z');
    expect(toIsoTimestamp('1700000000')).toBe('2023-11-14T22:13:20.000Z');
    expect(toIsoTimestamp('2026-05-01 08:30:00')).toBe('2026-05-01T08:30:00.000Z');
    expect(toIsoTimestamp('2026-05-01 08:30:00.250')).toBe('2026-05-01T08:30:00.250Z');
    expect(toIsoTimestamp('2026-05-01T08:30:00Z')).toBe('2026-05-01T08:30:00.000Z');
    expect(toIsoTimestamp(new Date('2026-05-01T08:30:00Z'))).toBe('2026-05-01T08:30:00.000Z');
  });

  it('supports epoch and raw fallbacks on invalid input', () => {
    expect(toIsoTimestamp('not-a-date')).toBe('1970-01-01T00:00:00.000Z');
    expect(toIsoTimestamp(null)).toBe('1970-01-01T00:00:00.000Z');
    expect(toIsoTimestamp('not-a-date', { fallback: 'raw' })).toBe('not-a-date');
  });
});
