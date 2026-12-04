import http from 'http';
import { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { getDb, resetDb } from '../../lib/db';
import { createApp } from '../../app';
import { verifyOrCreateStoreMeta } from '../../learning/storeMeta';
import {
  classifyObservationEvent,
  emitBrainEvent,
  formatLiveEventMessage,
  getRecentBrainEvents,
  MAX_RECENT_EVENTS,
  resetBrainEventBusForTesting,
  subscribeBrainEvents,
  type BrainLiveEvent,
} from '../../lib/eventBus';
import { captureObservations } from '../../memory/observationStore';
import { startSession, endSession } from '../../memory/sessionStore';
import { createNote, updateNoteScope } from '../../memory/noteStore';
import { createAction, updateAction } from '../../memory/actionStore';
import { captureTrajectories, logTrajectory } from '../../memory/trajectoryStore';
import { verifyAndStoreSummary } from '../../consolidation/gate';
import { linkEntities, upsertEntity } from '../../memory/graphStore';
import { clearDeadLetters, recordDeadLetter } from '../../memory/deadLetterStore';
import { createRateLimiter } from '../../middleware/rateLimiter';
import {
  closeAllSseClients,
  closeAllSseClientsForTesting,
  getActiveSseClientCount,
  MAX_SSE_CLIENTS,
  setSseKeepaliveMsForTesting,
} from '../../routes/dashboard';

interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

interface SseClientHandle {
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: () => string;
  nextEvent: (timeoutMs?: number) => Promise<SseFrame>;
  close: () => Promise<void>;
}

describe('EventBus & Dashboard Real-Time SSE (/dashboard/api/events)', () => {
  const originalEnv = { ...process.env };
  const testApiKey = 'live_events_test_key_123';
  let testApiKeyId = '';
  let app: any;
  let server: http.Server | null = null;
  let port = 0;
  const openClients: SseClientHandle[] = [];

  async function openSseStream(headers: Record<string, string> = {}): Promise<SseClientHandle> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/dashboard/api/events',
          method: 'GET',
          headers,
        },
        (res) => {
          const queue: SseFrame[] = [];
          const waiters: Array<{
            resolve: (f: SseFrame) => void;
            reject: (e: Error) => void;
            timer: ReturnType<typeof setTimeout>;
          }> = [];
          let buffer = '';
          let rawBody = '';
          let closed = false;

          const flushChunk = (block: string) => {
            const lines = block.split(/\r?\n/);
            let id: string | undefined;
            let event: string | undefined;
            const dataLines: string[] = [];
            for (const line of lines) {
              if (!line || line.startsWith(':')) continue;
              if (line.startsWith('id:')) {
                id = line.slice(3).trim();
              } else if (line.startsWith('event:')) {
                event = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
            if (dataLines.length === 0 && !event) return;
            const frame: SseFrame = {
              ...(id !== undefined ? { id } : {}),
              ...(event !== undefined ? { event } : {}),
              data: dataLines.join('\n'),
            };
            const waiter = waiters.shift();
            if (waiter) {
              clearTimeout(waiter.timer);
              waiter.resolve(frame);
            } else {
              queue.push(frame);
            }
          };

          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            rawBody += chunk;
            buffer += chunk;
            let sepIdx = buffer.indexOf('\n\n');
            while (sepIdx !== -1) {
              const block = buffer.slice(0, sepIdx);
              buffer = buffer.slice(sepIdx + 2);
              flushChunk(block);
              sepIdx = buffer.indexOf('\n\n');
            }
          });

          const finishWaiters = () => {
            closed = true;
            while (waiters.length > 0) {
              const w = waiters.shift()!;
              clearTimeout(w.timer);
              w.reject(new Error('SSE stream closed before event arrived'));
            }
          };
          res.on('close', finishWaiters);
          res.on('end', finishWaiters);

          const handle: SseClientHandle = {
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText: () => rawBody,
            nextEvent: (timeoutMs = 2000) => {
              if (queue.length > 0) {
                return Promise.resolve(queue.shift()!);
              }
              if (closed) {
                return Promise.reject(new Error('SSE stream already closed'));
              }
              return new Promise((resEvt, rejEvt) => {
                const timer = setTimeout(() => {
                  const idx = waiters.findIndex((w) => w.resolve === resEvt);
                  if (idx !== -1) waiters.splice(idx, 1);
                  rejEvt(new Error(`Timed out after ${timeoutMs}ms waiting for SSE frame`));
                }, timeoutMs);
                waiters.push({ resolve: resEvt, reject: rejEvt, timer });
              });
            },
            close: () =>
              new Promise((resClose) => {
                if (closed && req.destroyed) {
                  resClose();
                  return;
                }
                res.once('close', () => resClose());
                try {
                  res.destroy();
                  req.destroy();
                } catch {
                  resClose();
                }
                setTimeout(resClose, 20).unref();
              }),
          };

          openClients.push(handle);
          // For error JSON responses (401/503), wait briefly for response body end
          if ((res.statusCode ?? 0) >= 400) {
            res.once('end', () => resolve(handle));
          } else {
            resolve(handle);
          }
        }
      );

      req.on('error', (err) => reject(err));
      req.end();
    });
  }

  beforeEach(async () => {
    process.env = { ...originalEnv };
    process.env.DATABASE_URL = ':memory:';
    process.env.BRAIN_REQUIRE_API_KEY = '1';
    process.env.BRAIN_EMBED = 'none';

    resetDb();
    resetBrainEventBusForTesting();

    const db = getDb();
    testApiKeyId = randomUUID();
    db.prepare(`
      INSERT INTO api_keys (id, name, key, created_at)
      VALUES (?, 'live-test-key', ?, datetime('now'))
    `).run(testApiKeyId, testApiKey);

    verifyOrCreateStoreMeta();
    app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    setSseKeepaliveMsForTesting(null);
    for (const c of openClients.splice(0, openClients.length)) {
      await c.close();
    }
    closeAllSseClientsForTesting();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    resetBrainEventBusForTesting();
    resetDb();
    process.env = { ...originalEnv };
  });

  it('classifies observations, redacts secrets, normalizes UTF-16 messages cleanly, and bounds ring buffer at 100', () => {
    expect(classifyObservationEvent({ failed: 1, kind: 'tool_call', tool_name: 'read_file' })).toEqual({
      category: 'ERROR',
      variant: 'rose',
    });
    expect(classifyObservationEvent({ failed: 0, kind: 'prompt', tool_name: null })).toEqual({
      category: 'CONVERSATION',
      variant: 'neutral',
    });
    expect(classifyObservationEvent({ failed: 0, kind: 'response', tool_name: null })).toEqual({
      category: 'CONVERSATION',
      variant: 'neutral',
    });
    for (const tool of ['Read', 'read_file', 'view_file', 'glob', 'grep', 'find_by_name', 'list_dir', 'ls']) {
      expect(classifyObservationEvent({ failed: 0, kind: 'tool_call', tool_name: tool })).toEqual({
        category: 'FILE READ',
        variant: 'neutral',
      });
    }
    for (const tool of [
      'Edit',
      'edit_file',
      'write',
      'write_file',
      'multi_edit',
      'notebook_edit',
      'replace_file_content',
      'multi_replace_file_content',
    ]) {
      expect(classifyObservationEvent({ failed: 0, kind: 'tool_call', tool_name: tool })).toEqual({
        category: 'FILE EDIT',
        variant: 'emerald',
      });
    }
    for (const tool of ['Bash', 'run_command', 'shell', 'exec']) {
      expect(classifyObservationEvent({ failed: 0, kind: 'tool_call', tool_name: tool })).toEqual({
        category: 'COMMAND',
        variant: 'amber',
      });
    }
    for (const tool of ['mcp__github__list', 'brain_search', 'memory_recall']) {
      expect(classifyObservationEvent({ failed: 0, kind: 'tool_call', tool_name: tool })).toEqual({
        category: 'MCP TOOL',
        variant: 'emerald',
      });
    }
    expect(classifyObservationEvent({ failed: 0, kind: 'tool_call', tool_name: 'custom_plugin' })).toEqual({
      category: 'TOOL CALL',
      variant: 'neutral',
    });

    // Secret redaction + whitespace collapse + UTF-16 surrogate boundary cap at 180 chars
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456';
    const longEmojiMsg = `  secret\n\t${secret}   ${'a'.repeat(155)}🚀tail  `;
    const formatted = formatLiveEventMessage(longEmojiMsg, 180);
    expect(formatted).not.toContain(secret);
    expect(formatted).toContain('[REDACTED_API_KEY]');
    expect(formatted.length).toBeLessThanOrEqual(180);
    expect(formatted).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);

    // Subscriber error isolation + monotonic seq + bounded MAX_RECENT_EVENTS=100
    const unsubBad = subscribeBrainEvents(() => {
      throw new Error('broken listener');
    });
    const received: BrainLiveEvent[] = [];
    const unsubGood = subscribeBrainEvents((ev) => received.push(ev));

    for (let i = 1; i <= MAX_RECENT_EVENTS + 15; i++) {
      emitBrainEvent({
        category: 'NOTE',
        variant: 'emerald',
        domain: 'notes',
        message: `Event ${i} with key ${secret}`,
        project_id: 'nb-bus',
        record_id: `rec-${i}`,
      });
    }
    unsubBad();
    unsubGood();

    // Even with a throwing subscriber, subsequent calls stay safe
    expect(received.length).toBe(0); // EventEmitter stops current emit loop on uncaught throw, wrapped safely inside emitBrainEvent
    emitBrainEvent({
      category: 'ACTION',
      variant: 'emerald',
      domain: 'actions',
      message: 'After unsubscribe',
    });

    const latest = getRecentBrainEvents(200);
    expect(latest).toHaveLength(MAX_RECENT_EVENTS);
    expect(latest[0].seq).toBe(MAX_RECENT_EVENTS + 16);
    expect(latest[0].message).toBe('After unsubscribe');
    expect(latest[1].seq).toBe(MAX_RECENT_EVENTS + 15);
    expect(latest[1].message).not.toContain(secret);
  });

  it('emits live events post-commit across all 8 stores and caps bulk observation/trajectory emission to latest 20', () => {
    const db = getDb();
    const events: BrainLiveEvent[] = [];
    const unsub = subscribeBrainEvents((ev) => events.push(ev));

    try {
      // 1. Sessions
      startSession({ id: 'sess-evt-1', scope: 'project', project_id: 'nb-ev' });
      expect(events[events.length - 1]).toMatchObject({
        category: 'SESSION',
        variant: 'emerald',
        domain: 'sessions',
        project_id: 'nb-ev',
        record_id: 'sess-evt-1',
      });

      // 2. Observations bulk 25 -> only latest 20 emitted
      events.length = 0;
      const bulkObs = Array.from({ length: 25 }, (_, i) => ({
        id: `obs-bulk-${i}`,
        scope: 'project' as const,
        project_id: 'nb-ev',
        session_id: 'sess-evt-1',
        kind: 'tool_call' as const,
        tool_name: 'edit_file',
        file_path: `src/file_${i}.ts`,
        input: `edit ${i}`,
      }));
      const capObsRes = captureObservations(bulkObs);
      expect(capObsRes.accepted).toBe(25);
      expect(events.filter((e) => e.domain === 'observations')).toHaveLength(20);
      expect(events[0].record_id).toBe('obs-bulk-5');
      expect(events[events.length - 1].record_id).toBe('obs-bulk-24');

      endSession('sess-evt-1');
      expect(events[events.length - 1]).toMatchObject({
        category: 'SESSION',
        variant: 'neutral',
        domain: 'sessions',
        record_id: 'sess-evt-1',
      });

      // 3. Notes (create + scope update)
      const note = createNote({
        scope: 'unknown',
        type: 'fact',
        title: 'Live Note',
        content: 'Live body',
      });
      expect(events[events.length - 1]).toMatchObject({
        category: 'NOTE',
        variant: 'emerald',
        domain: 'notes',
        record_id: note.id,
      });
      updateNoteScope(note.id, 'project', 'nb-ev');
      expect(events[events.length - 1]).toMatchObject({
        category: 'NOTE',
        variant: 'amber',
        domain: 'notes',
        project_id: 'nb-ev',
        record_id: note.id,
      });

      // 4. Actions (create + update)
      const act = createAction({
        scope: 'project',
        project_id: 'nb-ev',
        title: 'Verify SSE',
        priority: 'high',
      });
      expect(events[events.length - 1]).toMatchObject({
        category: 'ACTION',
        variant: 'emerald',
        domain: 'actions',
        record_id: act.id,
      });
      updateAction(act.id, { status: 'done' });
      expect(events[events.length - 1]).toMatchObject({
        category: 'ACTION',
        variant: 'amber',
        domain: 'actions',
        record_id: act.id,
      });

      // 5. Trajectories (single fail -> rose, bulk 25 -> capped at 20)
      const failTrajId = logTrajectory({
        scope: 'project',
        projectId: 'nb-ev',
        taskType: 'build',
        description: 'Build failed',
        success: false,
      });
      expect(events[events.length - 1]).toMatchObject({
        category: 'TRAJECTORY',
        variant: 'rose',
        domain: 'trajectories',
        record_id: failTrajId,
      });

      events.length = 0;
      const bulkTrajRes = captureTrajectories(
        Array.from({ length: 25 }, (_, i) => ({
          scope: 'project',
          project_id: 'nb-ev',
          task_type: 'test',
          description: `Run ${i}`,
          success: true,
        }))
      );
      expect(bulkTrajRes.accepted).toBe(25);
      expect(events.filter((e) => e.domain === 'trajectories')).toHaveLength(20);

      // 6. Summaries (consolidation gate)
      const now = Math.floor(Date.now() / 1000);
      db.prepare(`
        INSERT INTO consolidation_leases (
          lease_id, kind, scope, project_id, session_id, observation_ids, created_at, expires_at, completed_at
        ) VALUES ('lease-sse-1', 'session', 'project', 'nb-ev', 'sess-evt-1', '["obs-bulk-24"]', ?, ?, NULL)
      `).run(now - 10, now + 300);
      const sumRes = verifyAndStoreSummary({
        lease_id: 'lease-sse-1',
        files_touched: ['src/file_24.ts'],
        claims: [{ text: 'Edited src/file_24.ts cleanly.', source_ids: ['obs-bulk-24'] }],
      });
      expect(sumRes.ok).toBe(true);
      expect(events[events.length - 1]).toMatchObject({
        category: 'SUMMARY',
        variant: 'emerald',
        domain: 'summaries',
        project_id: 'nb-ev',
      });

      // 7. Knowledge Graph (upsertEntity + linkEntities)
      const e1 = upsertEntity({
        scope: 'project',
        project_id: 'nb-ev',
        entity_type: 'tool',
        name: 'SSEVerifier',
      });
      expect(events[events.length - 1]).toMatchObject({
        category: 'GRAPH',
        variant: 'neutral',
        domain: 'graph',
        record_id: e1.id,
      });
      const e2 = upsertEntity({
        scope: 'project',
        project_id: 'nb-ev',
        entity_type: 'document',
        name: 'src/routes/dashboard.ts',
      });
      const edge = linkEntities({
        source_id: e1.id,
        target_id: e2.id,
        relation: 'verified_by',
      });
      expect(events[events.length - 1]).toMatchObject({
        category: 'GRAPH',
        variant: 'neutral',
        domain: 'graph',
        record_id: edge.id,
      });

      // 8. Dead Letters (record + clear)
      const dlId = recordDeadLetter({
        source: 'capture',
        reason: 'schema_invalid',
        producer: 'test-agent',
        payload: { bad: true },
      });
      expect(events[events.length - 1]).toMatchObject({
        category: 'DEAD LETTER',
        variant: 'rose',
        domain: 'dead_letters',
        record_id: dlId,
      });
      clearDeadLetters();
      expect(events[events.length - 1]).toMatchObject({
        category: 'DEAD LETTER',
        variant: 'amber',
        domain: 'dead_letters',
      });

      // Clearing 0 dead letters emits nothing
      const countBeforeEmptyClear = events.length;
      clearDeadLetters();
      expect(events.length).toBe(countBeforeEmptyClear);
    } finally {
      unsub();
    }
  });

  it('requires auth on /dashboard/api/events, authenticates via Bearer or brain_session cookie, backfills snapshot from SQLite, streams live redacted events, and exempts rate limiting', async () => {
    // 1. Unauthenticated returns 401
    const unauth = await openSseStream();
    expect(unauth.status).toBe(401);
    await unauth.close();

    // 2. Rate limiter middleware explicitly exempts /dashboard/api/events
    const limiterApp = express();
    limiterApp.use(createRateLimiter({ windowMs: 60_000, maxRequests: 2 }));
    limiterApp.get('/dashboard/api/events', (_req, res) => res.status(200).json({ ok: true }));
    limiterApp.get('/notes', (_req, res) => res.status(200).json({ ok: true }));
    for (let i = 0; i < 4; i++) {
      await request(limiterApp).get('/dashboard/api/events').expect(200);
    }
    await request(limiterApp).get('/notes').expect(200);
    await request(limiterApp).get('/notes').expect(200);
    await request(limiterApp).get('/notes').expect(429);

    // 3. Seed SQLite rows while ring buffer is cleared to test cold-boot SQLite snapshot backfill + secret redaction
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456';
    captureObservations([
      {
        scope: 'project',
        project_id: 'nb-sse-boot',
        kind: 'tool_call',
        tool_name: 'Bash',
        input: `curl -H ${secret}`,
      },
    ]);
    startSession({ id: 'sess-boot-1', scope: 'project', project_id: 'nb-sse-boot' });
    createNote({
      scope: 'project',
      projectId: 'nb-sse-boot',
      type: 'fact',
      title: `Boot note ${secret}`,
      content: 'body',
    });
    resetBrainEventBusForTesting();

    // Authenticate via POST /dashboard/api/session to test HttpOnly brain_session cookie
    const sessLogin = await request(app)
      .post('/dashboard/api/session')
      .send({ key: testApiKey })
      .expect(200);
    const rawSetCookie = sessLogin.headers['set-cookie'] as unknown as string | string[];
    const firstCookie = Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie;
    const cookiePair = firstCookie.split(';')[0];

    const stream = await openSseStream({ Cookie: cookiePair });
    expect(stream.status).toBe(200);
    expect(stream.headers['content-type']).toContain('text/event-stream');
    expect(stream.headers['cache-control']).toBe('no-cache, no-transform');
    expect(stream.headers['x-accel-buffering']).toBe('no');

    const snapshotFrame = await stream.nextEvent();
    expect(snapshotFrame.event).toBe('snapshot');
    const snapshot = JSON.parse(snapshotFrame.data) as BrainLiveEvent[];
    expect(snapshot.length).toBeGreaterThanOrEqual(3);
    expect(snapshot.some((e) => e.domain === 'observations' && e.message.includes('[REDACTED_API_KEY]'))).toBe(
      true
    );
    expect(snapshot.some((e) => e.domain === 'notes' && !e.message.includes(secret))).toBe(true);
    expect(snapshot.some((e) => e.domain === 'sessions' && e.record_id === 'sess-boot-1')).toBe(true);

    // 4. Emit live mutations while connected via Bearer stream too
    const bearerStream = await openSseStream({ Authorization: `Bearer ${testApiKey}` });
    expect(bearerStream.status).toBe(200);
    const bearerSnap = await bearerStream.nextEvent();
    expect(bearerSnap.event).toBe('snapshot');

    captureObservations([
      {
        id: 'obs-live-1',
        scope: 'project',
        project_id: 'nb-sse-live',
        kind: 'tool_call',
        tool_name: 'read_file',
        file_path: `configs/${secret}.json`,
        input: 'read secret file',
      },
    ]);
    const obsFrame = await bearerStream.nextEvent();
    expect(obsFrame.event).toBe('brain_event');
    const obsEvt = JSON.parse(obsFrame.data) as BrainLiveEvent;
    expect(obsEvt).toMatchObject({
      category: 'FILE READ',
      variant: 'neutral',
      domain: 'observations',
      project_id: 'nb-sse-live',
      record_id: 'obs-live-1',
    });
    expect(obsEvt.message).not.toContain(secret);
    expect(obsEvt.message).toContain('[REDACTED_API_KEY]');
    expect(Number(obsFrame.id)).toBe(obsEvt.seq);

    startSession({ id: 'sess-live-2', scope: 'project', project_id: 'nb-sse-live' });
    const sessFrame = await stream.nextEvent();
    // Wait past previous obs event on cookie stream first
    const evt1 = JSON.parse(sessFrame.data) as BrainLiveEvent;
    if (evt1.record_id === 'obs-live-1') {
      const nextSessFrame = await stream.nextEvent();
      expect(JSON.parse(nextSessFrame.data)).toMatchObject({
        category: 'SESSION',
        record_id: 'sess-live-2',
      });
    } else {
      expect(evt1).toMatchObject({ category: 'SESSION', record_id: 'sess-live-2' });
    }
    // Consume session event on bearer stream too
    const bearerSess = await bearerStream.nextEvent();
    expect(JSON.parse(bearerSess.data).record_id).toBe('sess-live-2');

    createNote({
      scope: 'project',
      projectId: 'nb-sse-live',
      type: 'bug',
      title: 'SSE live note',
      content: 'body',
    });
    const noteFrame = await bearerStream.nextEvent();
    expect(JSON.parse(noteFrame.data)).toMatchObject({
      category: 'NOTE',
      variant: 'emerald',
      domain: 'notes',
    });

    createAction({
      scope: 'project',
      project_id: 'nb-sse-live',
      title: 'SSE live action',
      priority: 'urgent',
    });
    const actFrame = await bearerStream.nextEvent();
    expect(JSON.parse(actFrame.data)).toMatchObject({
      category: 'ACTION',
      variant: 'emerald',
      domain: 'actions',
    });

    recordDeadLetter({
      source: 'summarize',
      reason: 'unparseable',
      producer: 'live-worker',
      payload: `bad payload ${secret}`,
    });
    const dlFrame = await bearerStream.nextEvent();
    expect(JSON.parse(dlFrame.data)).toMatchObject({
      category: 'DEAD LETTER',
      variant: 'rose',
      domain: 'dead_letters',
    });
  });

  it('enforces MAX_SSE_CLIENTS (32) with 503 TOO_MANY_STREAMS and decrements active count cleanly on disconnect', async () => {
    const clients: SseClientHandle[] = [];
    for (let i = 0; i < MAX_SSE_CLIENTS; i++) {
      const client = await openSseStream({ Authorization: `Bearer ${testApiKey}` });
      expect(client.status).toBe(200);
      await client.nextEvent();
      clients.push(client);
    }
    expect(getActiveSseClientCount()).toBe(MAX_SSE_CLIENTS);

    // 33rd client is rejected cleanly with 503 TOO_MANY_STREAMS
    const overflowClient = await openSseStream({ Authorization: `Bearer ${testApiKey}` });
    expect(overflowClient.status).toBe(503);
    const errBody = JSON.parse(overflowClient.bodyText());
    expect(errBody.error?.code).toBe('TOO_MANY_STREAMS');
    await overflowClient.close();

    // Close all 32 clients -> active count drops to 0 cleanly
    for (const c of clients) {
      await c.close();
    }
    const deadline = Date.now() + 1000;
    while (getActiveSseClientCount() > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15).unref());
    }
    expect(getActiveSseClientCount()).toBe(0);
  });

  it('closes active SSE clients promptly via closeAllSseClients so server.close() resolves < 1000ms', async () => {
    const localServer = http.createServer(app);
    await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', resolve));
    const localPort = (localServer.address() as AddressInfo).port;

    const req = http.request({
      hostname: '127.0.0.1',
      port: localPort,
      path: '/dashboard/api/events',
      method: 'GET',
      headers: { Authorization: `Bearer ${testApiKey}` },
    });

    await new Promise<void>((resolve, reject) => {
      req.on('response', (res) => {
        res.once('data', () => resolve());
      });
      req.on('error', reject);
      req.end();
    });

    expect(getActiveSseClientCount()).toBe(1);

    const t0 = Date.now();
    closeAllSseClients();
    expect(getActiveSseClientCount()).toBe(0);

    await new Promise<void>((resolve, reject) => {
      localServer.close((err) => (err ? reject(err) : resolve()));
    });
    expect(Date.now() - t0).toBeLessThan(1000);
    req.destroy();
  });

  it('re-validates API keys and session cookies on keepalive ticks and emits auth_expired on revocation', async () => {
    setSseKeepaliveMsForTesting(40);
    const db = getDb();

    // Create a second key specifically for cookie auth so we test both Bearer and cookie revocation
    const cookieKeyId = randomUUID();
    const cookieRawKey = 'live_events_cookie_key_456';
    db.prepare(`
      INSERT INTO api_keys (id, name, key, created_at)
      VALUES (?, 'cookie-revocation-key', ?, datetime('now'))
    `).run(cookieKeyId, cookieRawKey);

    const loginRes = await request(app)
      .post('/dashboard/api/session')
      .send({ key: cookieRawKey })
      .expect(200);
    const rawSetCookie = loginRes.headers['set-cookie'] as unknown as string | string[];
    const firstCookie = Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie;
    const cookiePair = firstCookie.split(';')[0];

    const bearerStream = await openSseStream({ Authorization: `Bearer ${testApiKey}` });
    expect(bearerStream.status).toBe(200);
    expect((await bearerStream.nextEvent()).event).toBe('snapshot');

    const cookieStream = await openSseStream({ Cookie: cookiePair });
    expect(cookieStream.status).toBe(200);
    expect((await cookieStream.nextEvent()).event).toBe('snapshot');
    expect(getActiveSseClientCount()).toBe(2);

    // Revoke both keys in SQLite -> next keepalive tick emits auth_expired and closes both streams
    db.prepare("UPDATE api_keys SET revoked_at = datetime('now') WHERE id IN (?, ?)").run(
      testApiKeyId,
      cookieKeyId
    );

    const bearerExpired = await bearerStream.nextEvent(1500);
    expect(bearerExpired.event).toBe('auth_expired');
    expect(JSON.parse(bearerExpired.data)).toEqual({ reason: 'session_invalid' });

    const cookieExpired = await cookieStream.nextEvent(1500);
    expect(cookieExpired.event).toBe('auth_expired');
    expect(JSON.parse(cookieExpired.data)).toEqual({ reason: 'session_invalid' });

    const deadline = Date.now() + 1000;
    while (getActiveSseClientCount() > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15).unref());
    }
    expect(getActiveSseClientCount()).toBe(0);
  });

  it('bounds input length before redactSecrets on huge 100 KB payloads in formatLiveEventMessage', () => {
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456';
    const hugePayload = `Capture prefix ${secret} ${'x'.repeat(102_400)} tail`;
    const t0 = performance.now();
    const formatted = formatLiveEventMessage(hugePayload, 180);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(1000);
    expect(formatted).not.toContain(secret);
    expect(formatted).toContain('[REDACTED_API_KEY]');
    expect(formatted.length).toBeLessThanOrEqual(180);
  });
});
