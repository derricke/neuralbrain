import http from 'http';
import { AddressInfo } from 'net';
import {
  createDashboardDevServer,
  parseDashboardDevArgs,
  rewriteSetCookieForHttpProxy,
  validateTargetUrl,
} from '../../scripts/dashboardDevServer';

function listenOnLoopback(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server | null): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function httpRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method || 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer | string) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('dashboardDevServer', () => {
  let upstreamServer: http.Server | null = null;
  let proxyServer: http.Server | null = null;

  afterEach(async () => {
    await closeServer(proxyServer);
    await closeServer(upstreamServer);
    proxyServer = null;
    upstreamServer = null;
  });

  describe('argument and helper validation', () => {
    it('parses CLI flags and env defaults', () => {
      const opts = parseDashboardDevArgs(
        ['--target', 'https://brain.internal:3737/', '--host', '0.0.0.0', '--port', '4040', '--no-hot', '--insecure'],
        {}
      );
      expect(opts.target).toBe('https://brain.internal:3737');
      expect(opts.host).toBe('0.0.0.0');
      expect(opts.port).toBe(4040);
      expect(opts.hotReload).toBe(false);
      expect(opts.insecure).toBe(true);
    });

    it('rejects invalid target URLs and non-http protocols', () => {
      expect(() => validateTargetUrl('not-a-url')).toThrow(/Invalid target URL/);
      expect(() => validateTargetUrl('file:///etc/passwd')).toThrow(/Unsupported target protocol/);
      expect(() => parseDashboardDevArgs(['--port', '99999'], {})).toThrow(/Invalid port/);
    });

    it('strips Secure and Domain from Set-Cookie while preserving HttpOnly and SameSite', () => {
      const rewritten = rewriteSetCookieForHttpProxy([
        'brain_session=tok123; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800; Secure; Domain=brain.example.com',
      ]);
      expect(rewritten).toEqual([
        'brain_session=tok123; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800',
      ]);
    });
  });

  describe('local asset serving and API/SSE proxying', () => {
    it('serves /dashboard assets locally with strict security headers and redirects /', async () => {
      upstreamServer = http.createServer((_req, res) => {
        res.writeHead(418);
        res.end('should not hit upstream for dashboard assets');
      });
      const upstreamPort = await listenOnLoopback(upstreamServer);

      proxyServer = createDashboardDevServer({
        target: `http://127.0.0.1:${upstreamPort}`,
        host: '127.0.0.1',
        port: 0,
        hotReload: false,
      });
      const proxyPort = await listenOnLoopback(proxyServer);

      const rootRes = await httpRequest(proxyPort, { path: '/' });
      expect(rootRes.status).toBe(302);
      expect(rootRes.headers.location).toBe('/dashboard');

      const htmlRes = await httpRequest(proxyPort, { path: '/dashboard' });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers['content-type']).toContain('text/html');
      expect(htmlRes.headers['content-security-policy']).toContain("default-src 'self'");
      expect(htmlRes.headers['x-frame-options']).toBe('DENY');
      expect(htmlRes.headers['x-content-type-options']).toBe('nosniff');
      expect(htmlRes.body).toContain('<!DOCTYPE html>');

      const cssRes = await httpRequest(proxyPort, { path: '/dashboard/styles.css' });
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers['content-type']).toContain('text/css');

      const jsRes = await httpRequest(proxyPort, { path: '/dashboard/app.js' });
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers['content-type']).toContain('application/javascript');
    });

    it('proxies GET/POST API requests, preserves headers, and rewrites Set-Cookie', async () => {
      const seenRequests: Array<{ method?: string; url?: string; host?: string; body: string }> = [];

      upstreamServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer | string) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          seenRequests.push({ method: req.method, url: req.url, host: req.headers.host, body });
          if (req.url === '/dashboard/api/session') {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Set-Cookie': 'brain_session=abc; HttpOnly; SameSite=Strict; Path=/; Secure',
            });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ echoed_url: req.url, echoed_body: body }));
        });
      });
      const upstreamPort = await listenOnLoopback(upstreamServer);

      proxyServer = createDashboardDevServer({
        target: `http://127.0.0.1:${upstreamPort}`,
        host: '127.0.0.1',
        port: 0,
        hotReload: false,
      });
      const proxyPort = await listenOnLoopback(proxyServer);

      const postRes = await httpRequest(proxyPort, {
        method: 'POST',
        path: '/dashboard/api/session',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'secret_key' }),
      });
      expect(postRes.status).toBe(200);
      expect(JSON.parse(postRes.body)).toEqual({ ok: true });
      const cookies = postRes.headers['set-cookie'] || [];
      expect(cookies[0]).toContain('brain_session=abc');
      expect(cookies[0]).toContain('HttpOnly');
      expect(cookies[0]).not.toMatch(/;\s*Secure\b/i);

      const queryRes = await httpRequest(proxyPort, {
        path: '/dashboard/api/stats?project_id=neuralbrain',
      });
      expect(queryRes.status).toBe(200);
      expect(JSON.parse(queryRes.body).echoed_url).toBe('/dashboard/api/stats?project_id=neuralbrain');
      expect(seenRequests[0].host).toBe(`127.0.0.1:${upstreamPort}`);
    });

    it('streams SSE events and rejects disallowed HTTP methods', async () => {
      let upstreamClosed = false;
      upstreamServer = http.createServer((req, res) => {
        if (req.url === '/dashboard/api/events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write('event: ping\ndata: {"ok":true}\n\n');
          req.on('close', () => {
            upstreamClosed = true;
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const upstreamPort = await listenOnLoopback(upstreamServer);

      proxyServer = createDashboardDevServer({
        target: `http://127.0.0.1:${upstreamPort}`,
        host: '127.0.0.1',
        port: 0,
        hotReload: false,
      });
      const proxyPort = await listenOnLoopback(proxyServer);

      const traceRes = await httpRequest(proxyPort, { method: 'TRACE', path: '/health' });
      expect(traceRes.status).toBe(405);

      const sseChunk = await new Promise<string>((resolve, reject) => {
        const req = http.get({ hostname: '127.0.0.1', port: proxyPort, path: '/dashboard/api/events' }, (res) => {
          try {
            expect(res.headers['content-type']).toContain('text/event-stream');
          } catch (err) {
            req.destroy();
            reject(err);
            return;
          }
          res.once('data', (chunk: Buffer | string) => {
            const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            req.destroy();
            resolve(text);
          });
        });
        req.on('error', reject);
      });

      expect(sseChunk).toContain('event: ping');
      // Give upstream socket a moment to observe client close
      await new Promise((r) => setTimeout(r, 50));
      expect(upstreamClosed).toBe(true);
    });
  });
});
