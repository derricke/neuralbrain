import fs from 'fs';
import http from 'http';
import https from 'https';
import os from 'os';
import path from 'path';
import tls from 'tls';
import { loadBrainEnv } from '../lib/brainHome';
import { getLocalTlsCertPath } from '../lib/tls';
import { resolveApiUrl } from './installAgent';

export interface DashboardDevServerOptions {
  target: string;
  host: string;
  port: number;
  hotReload: boolean;
  caPath?: string;
  insecure?: boolean;
}

const ALLOWED_PROXY_METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);

const DASHBOARD_SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none';",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cache-Control': 'no-store',
};

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function validateTargetUrl(rawTarget: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawTarget.trim());
  } catch {
    throw new Error(`Invalid target URL: "${rawTarget}". Expected http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported target protocol "${parsed.protocol}". Expected http: or https:.`);
  }
  return parsed;
}

export function rewriteSetCookieForHttpProxy(
  rawSetCookie: string | string[] | undefined
): string[] | undefined {
  if (!rawSetCookie) return undefined;
  const list = Array.isArray(rawSetCookie) ? rawSetCookie : [rawSetCookie];
  return list.map((cookie) =>
    cookie
      .split(';')
      .map((part) => part.trim())
      .filter((part) => {
        if (!part) return false;
        const lower = part.toLowerCase();
        if (lower === 'secure') return false;
        if (lower.startsWith('domain=')) return false;
        return true;
      })
      .join('; ')
  );
}

function resolveDashboardDir(): string {
  return path.resolve(__dirname, '../dashboard');
}

function clearDashboardModuleCache(): void {
  const dashboardPrefix = resolveDashboardDir() + path.sep;
  for (const cacheKey of Object.keys(require.cache)) {
    if (cacheKey.startsWith(dashboardPrefix)) {
      delete require.cache[cacheKey];
    }
  }
}

interface DashboardAssets {
  getDashboardHtml: () => string;
  dashboardCss: string;
  dashboardJs: string;
}

function loadDashboardAssets(hotReload: boolean): DashboardAssets {
  if (hotReload) {
    clearDashboardModuleCache();
  }
  const htmlMod = require('../dashboard/html') as { getDashboardHtml: () => string };
  const stylesMod = require('../dashboard/styles') as { dashboardCss: string };
  const scriptMod = require('../dashboard/clientScript') as { dashboardJs: string };
  return {
    getDashboardHtml: htmlMod.getDashboardHtml,
    dashboardCss: stylesMod.dashboardCss,
    dashboardJs: scriptMod.dashboardJs,
  };
}

function buildUpstreamCa(targetUrl: URL, caPath?: string): string[] | undefined {
  if (targetUrl.protocol !== 'https:') return undefined;
  const explicitCert = caPath?.trim() || process.env.BRAIN_TLS_CERT?.trim();
  const resolvedPath = explicitCert || getLocalTlsCertPath();
  const shouldLoad =
    Boolean(explicitCert) || (isLoopbackHostname(targetUrl.hostname) && fs.existsSync(resolvedPath));
  if (!shouldLoad) return undefined;
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`CA certificate file not found: ${resolvedPath}`);
  }
  return [...tls.rootCertificates, fs.readFileSync(resolvedPath, 'utf8')];
}

function sanitizeProxyPath(rawUrl: string | undefined, targetBasePath: string): string {
  const safeUrl = rawUrl || '/';
  // Parse against a fixed dummy origin so protocol-relative (//evil.com) or absolute URLs cannot escape target origin
  const parsed = new URL(safeUrl.startsWith('/') ? `http://proxy.local${safeUrl}` : `http://proxy.local/${safeUrl}`);
  const base = targetBasePath.replace(/\/+$/, '');
  return `${base}${parsed.pathname}${parsed.search}`;
}

export function createDashboardDevServer(options: DashboardDevServerOptions): http.Server {
  const targetUrl = validateTargetUrl(options.target);
  const ca = buildUpstreamCa(targetUrl, options.caPath);
  const isHttpsTarget = targetUrl.protocol === 'https:';

  return http.createServer((req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    if (!ALLOWED_PROXY_METHODS.has(method)) {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const reqUrl = new URL(
      (req.url || '/').startsWith('/') ? `http://proxy.local${req.url || '/'}` : `http://proxy.local/${req.url}`
    );
    const pathname = reqUrl.pathname;

    // Root redirect to /dashboard
    if (method === 'GET' && pathname === '/') {
      res.writeHead(302, { Location: '/dashboard', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    // Serve local dashboard assets directly (with optional hot-reload)
    if (
      (method === 'GET' || method === 'HEAD') &&
      (pathname === '/dashboard' ||
        pathname === '/dashboard/' ||
        pathname === '/dashboard/styles.css' ||
        pathname === '/dashboard/app.js')
    ) {
      try {
        const assets = loadDashboardAssets(options.hotReload);
        let contentType: string;
        let body: string;

        if (pathname === '/dashboard/styles.css') {
          contentType = 'text/css; charset=utf-8';
          body = assets.dashboardCss;
        } else if (pathname === '/dashboard/app.js') {
          contentType = 'application/javascript; charset=utf-8';
          body = assets.dashboardJs;
        } else {
          contentType = 'text/html; charset=utf-8';
          body = assets.getDashboardHtml();
        }

        res.writeHead(200, {
          ...DASHBOARD_SECURITY_HEADERS,
          'Content-Type': contentType,
        });
        res.end(method === 'HEAD' ? undefined : body);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.writeHead(500, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(`Dashboard hot-reload error:\n${message}\n`);
      }
      return;
    }

    // Proxy all API, SSE, and static requests to the target Brain service
    const upstreamPath = sanitizeProxyPath(req.url, targetUrl.pathname);
    const forwardHeaders: http.OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'host') continue;
      forwardHeaders[key] = value;
    }
    forwardHeaders.host = targetUrl.host;
    forwardHeaders['x-forwarded-proto'] = 'http';
    if (req.socket.remoteAddress) {
      forwardHeaders['x-forwarded-for'] = req.socket.remoteAddress;
    }

    const requestOptions: https.RequestOptions = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttpsTarget ? 443 : 80),
      path: upstreamPath,
      method,
      headers: forwardHeaders,
      ...(isHttpsTarget && ca ? { ca } : {}),
      ...(isHttpsTarget && options.insecure ? { rejectUnauthorized: false } : {}),
    };

    const transport = isHttpsTarget ? https : http;
    const upstreamReq = transport.request(requestOptions, (upstreamRes) => {
      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower)) continue;
        if (lower === 'set-cookie') {
          const rewritten = rewriteSetCookieForHttpProxy(value);
          if (rewritten) responseHeaders[key] = rewritten;
          continue;
        }
        responseHeaders[key] = value;
      }

      const contentType = String(upstreamRes.headers['content-type'] || '');
      if (contentType.includes('text/event-stream')) {
        // Disable socket timeouts for long-lived SSE streams
        req.socket.setTimeout(0);
        res.socket?.setTimeout(0);
        responseHeaders['x-accel-buffering'] = 'no';
        responseHeaders['cache-control'] = 'no-cache, no-transform';
      }

      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
      if (contentType.includes('text/event-stream')) {
        res.flushHeaders();
      }
      upstreamRes.pipe(res);
    });

    upstreamReq.on('error', (err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          error: {
            code: 'UPSTREAM_UNREACHABLE',
            message: `Could not reach Brain service at ${targetUrl.origin}: ${message}`,
          },
        })
      );
    });

    res.on('close', () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
      }
    });

    req.pipe(upstreamReq);
  });
}

export function parseDashboardDevArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env
): DashboardDevServerOptions & { help?: boolean } {
  const packageRoot = path.resolve(__dirname, '../..');
  const defaultTarget =
    env.DASHBOARD_TARGET?.trim() ||
    env.BRAIN_API_URL?.trim() ||
    resolveApiUrl({}, packageRoot, process.cwd(), os.homedir()).replace(/\/+$/, '');

  let target = defaultTarget;
  let host = env.DASHBOARD_DEV_HOST?.trim() || '127.0.0.1';
  let port = Number(env.DASHBOARD_DEV_PORT || 3738);
  let hotReload = !__filename.endsWith('.js') && env.DASHBOARD_DEV_HOT !== '0';
  let caPath = env.DASHBOARD_DEV_CA?.trim() || undefined;
  let insecure = env.DASHBOARD_DEV_INSECURE === '1' || env.DASHBOARD_DEV_INSECURE === 'true';
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--target' || arg === '--api-url') {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} requires a URL argument`);
      target = next;
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
    } else if (arg.startsWith('--api-url=')) {
      target = arg.slice('--api-url='.length);
    } else if (arg === '--host') {
      const next = argv[++i];
      if (!next) throw new Error('--host requires an address argument');
      host = next;
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
    } else if (arg === '--port' || arg === '-p') {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} requires a port number`);
      port = Number(next);
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    } else if (arg === '--no-hot') {
      hotReload = false;
    } else if (arg === '--hot') {
      hotReload = true;
    } else if (arg === '--ca') {
      const next = argv[++i];
      if (!next) throw new Error('--ca requires a certificate file path');
      caPath = next;
    } else if (arg.startsWith('--ca=')) {
      caPath = arg.slice('--ca='.length);
    } else if (arg === '--insecure') {
      insecure = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${port}. Expected integer between 1 and 65535.`);
  }

  // Validate target URL early
  validateTargetUrl(target);

  return {
    target: target.replace(/\/+$/, ''),
    host,
    port,
    hotReload,
    caPath,
    insecure,
    help,
  };
}

function printUsage(): void {
  console.log(`Usage: npm run dashboard:dev -- [options]
   or: neuralbrain dashboard [options]

Serve the Neuralbrain Operator Dashboard locally while proxying API & SSE
requests to a local Docker or remote Brain service.

Options:
  --target, --api-url <url>  Upstream Brain URL (default: BRAIN_API_URL or http://127.0.0.1:3737)
  --host <addr>              Bind address (default: 127.0.0.1; use 0.0.0.0 for Windows/WSL/LAN)
  --port, -p <n>             Local port to listen on (default: 3738)
  --hot / --no-hot           Hot-reload src/dashboard/* on each request (default: on in ts-node)
  --ca <path>                Custom CA certificate for an HTTPS target
  --insecure                 Skip TLS certificate verification for self-signed remote HTTPS targets
  -h, --help                 Show this help message
`);
}

export async function runDashboardDevServer(argv: string[] = process.argv.slice(2)): Promise<void> {
  loadBrainEnv();
  const options = parseDashboardDevArgs(argv);
  if (options.help) {
    printUsage();
    return;
  }

  const server = createDashboardDevServer(options);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const displayHost = options.host === '0.0.0.0' ? 'localhost' : options.host;
  console.log(`[dashboard:dev] Serving dashboard at http://${displayHost}:${options.port}/dashboard`);
  if (options.host === '0.0.0.0') {
    console.log(`[dashboard:dev] Listening on all interfaces (0.0.0.0:${options.port}) for WSL/LAN access`);
  }
  console.log(`[dashboard:dev] Proxying API & SSE -> ${options.target}`);
  console.log(
    `[dashboard:dev] Hot-reload: ${options.hotReload ? 'ON (edit src/dashboard/* and refresh browser)' : 'OFF (compiled assets)'}`
  );
  if (options.insecure) {
    console.warn('[dashboard:dev] WARNING: TLS certificate verification disabled (--insecure)');
  }

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (require.main === module) {
  runDashboardDevServer().catch((err) => {
    console.error('[dashboard:dev]', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
