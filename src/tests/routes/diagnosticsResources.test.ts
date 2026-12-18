import request from 'supertest';
import { randomUUID } from 'crypto';
import { getDb, resetDb } from '../../lib/db';
import { createApp } from '../../app';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import {
  HOST_RESOURCE_THRESHOLDS,
  setResourceSnapshotProviderForTesting,
} from '../../lib/hostResources';

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

describe('GET /diagnostics/resources and /health resource_warnings', () => {
  const originalEnv = { ...process.env };
  const apiKey = 'test_api_key_diagnostics_resources';
  let app: any;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_REQUIRE_API_KEY = '1';
    process.env.BRAIN_EMBED = 'local';
    process.env.BRAIN_EMBED_MODEL = 'nomic';
    resetDb();
    getDb()
      .prepare(`INSERT INTO api_keys (id, name, key, created_at) VALUES (?, 'test-key', ?, datetime('now'))`)
      .run(randomUUID(), apiKey);
    verifyOrCreateStoreMeta();
    app = createApp();
  });

  afterEach(() => {
    setResourceSnapshotProviderForTesting(null);
    resetDb();
    process.env = { ...originalEnv };
  });

  it('rejects unauthenticated and invalid-key requests with 401', async () => {
    const noKey = await request(app).get('/diagnostics/resources');
    expect(noKey.status).toBe(401);
    expect(noKey.body.error?.code).toBe('UNAUTHORIZED');

    const badKey = await request(app)
      .get('/diagnostics/resources')
      .set('Authorization', 'Bearer wrong-key');
    expect(badKey.status).toBe(401);
  });

  it('returns silent diagnostics on healthy default compose (1536M + local nomic)', async () => {
    setResourceSnapshotProviderForTesting(() => ({
      memory: {
        limit_bytes: HOST_RESOURCE_THRESHOLDS.BRAIN_COMPOSE_DEFAULT_LIMIT_BYTES,
        limit_source: 'process_constrained',
        is_container_limit: true,
        mem_available_bytes: 700 * MIB,
        host_total_bytes: 16 * GIB,
      },
      rssBytes: 860 * MIB,
      wsl2: false,
    }));

    const res = await request(app)
      .get('/diagnostics/resources')
      .set('Authorization', `Bearer ${apiKey}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      limit_bytes: 1536 * MIB,
      limit_source: 'process_constrained',
      mem_available_bytes: 700 * MIB,
      rss_bytes: 860 * MIB,
      embed_tier: 'local',
      embed_model: 'nomic',
      budget_bytes: 860 * MIB,
      warnings: [],
    });

    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.resource_warnings).toBe(0);
  });

  it('returns warnings on tight memory while keeping /health HTTP 200 and status "ok"', async () => {
    setResourceSnapshotProviderForTesting(() => ({
      memory: {
        limit_bytes: 1024 * MIB,
        limit_source: 'cgroup_v2',
        is_container_limit: true,
        mem_available_bytes: 120 * MIB,
        host_total_bytes: 8 * GIB,
      },
      rssBytes: 910 * MIB, // ~89% > 85%
      wsl2: false,
    }));

    const res = await request(app)
      .get('/diagnostics/resources')
      .set('Authorization', `Bearer ${apiKey}`);

    expect(res.status).toBe(200);
    expect(res.body.warnings.map((w: any) => w.code)).toEqual([
      'MEMORY_BUDGET_TIGHT',
      'MEMORY_RSS_HIGH',
    ]);
    for (const warning of res.body.warnings) {
      expect(warning.severity).toBeTruthy();
      expect(warning.message).toBeTruthy();
      expect(warning.remediation).toContain('docker-compose.yml');
    }

    // /health stays unauthenticated, HTTP 200, status: "ok", exposing only the additive count.
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.resource_warnings).toBe(2);
    expect(health.body.limit_bytes).toBeUndefined();
    expect(health.body.rss_bytes).toBeUndefined();
  });

  it('returns 200 with memory telemetry instead of 500 on invalid embedder config (vendor=anthropic)', async () => {
    process.env.BRAIN_EMBED = 'vendor';
    process.env.BRAIN_VENDOR = 'anthropic';
    setResourceSnapshotProviderForTesting(() => ({
      memory: {
        limit_bytes: 1536 * MIB,
        limit_source: 'process_constrained',
        is_container_limit: true,
        mem_available_bytes: 900 * MIB,
        host_total_bytes: 16 * GIB,
      },
      rssBytes: 250 * MIB,
      wsl2: false,
    }));

    const res = await request(app)
      .get('/diagnostics/resources')
      .set('Authorization', `Bearer ${apiKey}`);

    expect(res.status).toBe(200);
    expect(res.body.embed_tier).toBe('vendor');
    expect(res.body.budget_bytes).toBeNull();
    expect(res.body.limit_bytes).toBe(1536 * MIB);
    expect(res.body.rss_bytes).toBe(250 * MIB);
    expect(res.body.warnings).toEqual([]);
  });
});
