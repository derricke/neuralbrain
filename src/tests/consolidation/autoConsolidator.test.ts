import {
  DEFAULT_AUTO_CONSOLIDATE_BATCH,
  DEFAULT_AUTO_CONSOLIDATE_INTERVAL_MS,
  MAX_AUTO_CONSOLIDATE_BATCH,
  MAX_AUTO_CONSOLIDATE_INTERVAL_MS,
  MIN_AUTO_CONSOLIDATE_INTERVAL_MS,
  describeAutoConsolidateConfig,
  parseAutoConsolidateConfig,
  parseEnvBoolean,
  startAutoConsolidator,
} from '../../consolidation/autoConsolidator';

describe('autoConsolidator', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  describe('parseEnvBoolean', () => {
    it('parses truthy and falsy values with safe defaults', () => {
      expect(parseEnvBoolean(undefined, false)).toBe(false);
      expect(parseEnvBoolean('', false)).toBe(false);
      expect(parseEnvBoolean('1')).toBe(true);
      expect(parseEnvBoolean('true')).toBe(true);
      expect(parseEnvBoolean('TRUE')).toBe(true);
      expect(parseEnvBoolean('on')).toBe(true);
      expect(parseEnvBoolean('yes')).toBe(true);
      expect(parseEnvBoolean('0', true)).toBe(false);
      expect(parseEnvBoolean('false', true)).toBe(false);
      expect(parseEnvBoolean('off', true)).toBe(false);
      expect(parseEnvBoolean('no', true)).toBe(false);
      expect(parseEnvBoolean('garbage', false)).toBe(false);
    });
  });

  describe('parseAutoConsolidateConfig', () => {
    it('defaults to disabled with null provider, 30m interval, and batch 5', () => {
      const cfg = parseAutoConsolidateConfig({});
      expect(cfg).toEqual({
        enabled: false,
        provider: null,
        intervalMs: DEFAULT_AUTO_CONSOLIDATE_INTERVAL_MS,
        batchSize: DEFAULT_AUTO_CONSOLIDATE_BATCH,
      });
    });

    it('clamps intervalMs to [60s, 24h] and batchSize to [1, 50]', () => {
      const low = parseAutoConsolidateConfig({
        BRAIN_AUTO_CONSOLIDATE: 'true',
        BRAIN_AUTO_CONSOLIDATE_INTERVAL_MS: '500',
        BRAIN_AUTO_CONSOLIDATE_BATCH: '0',
      });
      expect(low.enabled).toBe(true);
      expect(low.intervalMs).toBe(MIN_AUTO_CONSOLIDATE_INTERVAL_MS);
      expect(low.batchSize).toBe(DEFAULT_AUTO_CONSOLIDATE_BATCH);

      const high = parseAutoConsolidateConfig({
        BRAIN_AUTO_CONSOLIDATE: '1',
        BRAIN_AUTO_CONSOLIDATE_INTERVAL_MS: '999999999',
        BRAIN_AUTO_CONSOLIDATE_BATCH: '500',
      });
      expect(high.enabled).toBe(true);
      expect(high.intervalMs).toBe(MAX_AUTO_CONSOLIDATE_INTERVAL_MS);
      expect(high.batchSize).toBe(MAX_AUTO_CONSOLIDATE_BATCH);
    });

    it('describes config in snake_case for diagnostics', () => {
      expect(
        describeAutoConsolidateConfig({
          BRAIN_AUTO_CONSOLIDATE: '1',
          BRAIN_AUTO_CONSOLIDATE_PROVIDER: 'vendor',
          BRAIN_AUTO_CONSOLIDATE_INTERVAL_MS: '120000',
          BRAIN_AUTO_CONSOLIDATE_BATCH: '8',
        })
      ).toEqual({
        enabled: true,
        provider: 'vendor',
        interval_ms: 120000,
        batch_size: 8,
      });
    });
  });

  describe('startAutoConsolidator', () => {
    it('returns null when BRAIN_AUTO_CONSOLIDATE is disabled', () => {
      const runner = jest.fn();
      const handle = startAutoConsolidator({
        env: { BRAIN_AUTO_CONSOLIDATE: '0' },
        runner,
      });
      expect(handle).toBeNull();
      expect(runner).not.toHaveBeenCalled();
    });

    it('runs on interval with configured batch size and stops cleanly', async () => {
      jest.useFakeTimers();
      const runner = jest.fn().mockResolvedValue({
        status: 'ok',
        tier: 'vendor',
        producer_model: 'gpt-4o-mini',
        considered: 1,
        stored: [
          {
            lease_id: 'l-1',
            summary_id: 'sum-1',
            outcome: 'success',
            claims_count: 1,
            producer_tier: 'vendor',
            producer_model: 'gpt-4o-mini',
          },
        ],
        rejected: [],
        released: [],
      });

      const handle = startAutoConsolidator({
        env: {
          BRAIN_AUTO_CONSOLIDATE: '1',
          BRAIN_AUTO_CONSOLIDATE_PROVIDER: 'vendor',
          BRAIN_AUTO_CONSOLIDATE_INTERVAL_MS: '60000',
          BRAIN_AUTO_CONSOLIDATE_BATCH: '3',
        },
        runner,
      });

      expect(handle).not.toBeNull();
      expect(runner).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(60000);
      expect(runner).toHaveBeenCalledTimes(1);
      expect(runner).toHaveBeenCalledWith({ limit: 3, tier: 'vendor' });

      handle!.stop();
      await jest.advanceTimersByTimeAsync(180000);
      expect(runner).toHaveBeenCalledTimes(1);
    });

    it('handles agent/disabled tier reports without throwing', async () => {
      jest.useFakeTimers();
      const runner = jest.fn().mockResolvedValue({
        status: 'agent',
        tier: 'agent',
        producer_model: null,
        considered: 0,
        stored: [],
        rejected: [],
        released: [],
      });

      const handle = startAutoConsolidator({
        env: {
          BRAIN_AUTO_CONSOLIDATE: 'true',
          BRAIN_AUTO_CONSOLIDATE_INTERVAL_MS: '60000',
        },
        runner,
      });

      await jest.advanceTimersByTimeAsync(60000);
      expect(runner).toHaveBeenCalledTimes(1);
      handle!.stop();
    });

    it('delegates to host CLI and returns null when provider is claude/gemini/codex', () => {
      const runner = jest.fn();
      const handle = startAutoConsolidator({
        env: {
          BRAIN_AUTO_CONSOLIDATE: '1',
          BRAIN_AUTO_CONSOLIDATE_PROVIDER: 'claude',
        },
        runner,
      });
      expect(handle).toBeNull();
      expect(runner).not.toHaveBeenCalled();
    });
  });
});
