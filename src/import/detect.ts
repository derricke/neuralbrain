import dns from 'dns';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import { DetectedMemorySource, ImportSourceType } from './types';

export const DEFAULT_AGENTMEMORY_URL = 'http://127.0.0.1:3113/memories?limit=1000';
export const MAX_IMPORT_FETCH_BYTES = 10 * 1024 * 1024; // 10 MB

const BLOCKED_METADATA_HOSTS = new Set<string>([
  'metadata.google.internal',
  'metadata.goog',
]);

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw;
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:169.254.169.254) into two hex groups
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.includes('.')) {
    const tail = addr.slice(lastColon + 1);
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const g1 = ((octets[0] << 8) | octets[1]).toString(16);
    const g2 = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${g1}:${g2}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;

  const full = [
    ...left,
    ...new Array(halves.length === 2 ? missing : 0).fill('0'),
    ...right,
  ];
  if (full.length !== 8) return null;

  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

function isBlockedIpv4(octets: [number, number, number, number]): boolean {
  // 169.254.0.0/16 (link-local & cloud metadata, e.g. 169.254.169.254, 169.254.170.2)
  return octets[0] === 169 && octets[1] === 254;
}

export function isBlockedMetadataHost(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]; // strip IPv6 zone ID

  if (!normalized) return false;
  if (BLOCKED_METADATA_HOSTS.has(normalized)) return true;

  const v4 = parseIpv4Octets(normalized);
  if (v4) {
    return isBlockedIpv4(v4);
  }

  if (normalized.includes(':')) {
    const groups = parseIpv6Groups(normalized);
    if (!groups) return false;

    // fe80::/10 link-local range (fe80: .. febf:, including fe81::1)
    if ((groups[0] & 0xffc0) === 0xfe80) return true;

    // AWS EC2 IPv6 IMDS fd00:ec2::254
    if (
      groups[0] === 0xfd00 &&
      groups[1] === 0x0ec2 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 0x0254
    ) {
      return true;
    }

    // IPv4-mapped IPv6 ::ffff:a.b.c.d (also catches hex form ::ffff:a9fe:a9fe)
    const isV4Mapped =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff;
    if (isV4Mapped) {
      const octets: [number, number, number, number] = [
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ];
      return isBlockedIpv4(octets);
    }
  }

  return false;
}

/**
 * Validate a user-supplied source URL for import fetching.
 * Only permits http: and https: protocols and rejects link-local / cloud metadata hosts
 * (including IPv4-mapped IPv6 and full fe80::/10 range), while keeping localhost / 127.0.0.1 / ::1
 * allowed for local AgentMemory.
 */
export function validateSourceUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid source URL '${rawUrl}'`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol '${parsed.protocol}'. Only http: and https: are allowed`);
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    throw new Error(`Blocked source URL host '${parsed.hostname}': link-local and cloud metadata targets are not permitted`);
  }
  return parsed;
}

async function resolveSourceUrlWithPin(
  rawUrl: string
): Promise<{ parsed: URL; pinnedList?: dns.LookupAddress[] }> {
  const parsed = validateSourceUrl(rawUrl);
  const bareHost = parsed.hostname.trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIP(bareHost) === 0 && bareHost.toLowerCase() !== 'localhost') {
    let records: dns.LookupAddress[];
    try {
      records = await dns.promises.lookup(bareHost, { all: true });
    } catch (err) {
      throw new Error(
        `Failed to resolve source URL '${parsed.hostname}': ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (records.length === 0) {
      throw new Error(`Failed to resolve source URL '${parsed.hostname}': no DNS records`);
    }
    for (const rec of records) {
      if (isBlockedMetadataHost(rec.address)) {
        throw new Error(
          `Blocked source URL '${parsed.hostname}': resolves to disallowed address '${rec.address}'`
        );
      }
    }
    return { parsed, pinnedList: records };
  }
  return { parsed };
}

export async function resolveAndValidateSourceUrl(rawUrl: string): Promise<URL> {
  const { parsed } = await resolveSourceUrlWithPin(rawUrl);
  return parsed;
}

export async function fetchJsonOrText(
  url: string,
  timeoutMs = 5000,
  maxBytes = MAX_IMPORT_FETCH_BYTES
): Promise<string> {
  const { parsed, pinnedList } = await resolveSourceUrlWithPin(url);
  const client = parsed.protocol === 'https:' ? https : http;
  const bareHost = parsed.hostname.trim().replace(/^\[|\]$/g, '').split('%')[0];

  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const req = client.request(
      parsed,
      {
        method: 'GET',
        ...(pinnedList && pinnedList.length > 0
          ? {
              lookup: (_host, opts, cb) => {
                if (typeof opts === 'object' && opts !== null && opts.all) {
                  cb(null, pinnedList as any);
                } else {
                  cb(null, pinnedList[0].address, pinnedList[0].family);
                }
              },
              ...(parsed.protocol === 'https:' ? { servername: bareHost } : {}),
            }
          : {}),
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          finish(() => reject(new Error(`Redirect blocked (${statusCode}) fetching ${parsed.toString()}`)));
          return;
        }
        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          finish(() => reject(new Error(`HTTP ${statusCode} fetching ${parsed.toString()}`)));
          return;
        }
        const rawLen = res.headers['content-length'];
        if (typeof rawLen === 'string') {
          const declaredBytes = Number.parseInt(rawLen, 10);
          if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
            res.destroy();
            finish(() =>
              reject(new Error(`Response from ${parsed.toString()} exceeds maximum size of ${maxBytes} bytes`))
            );
            return;
          }
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            res.destroy();
            finish(() =>
              reject(new Error(`Response from ${parsed.toString()} exceeds maximum size of ${maxBytes} bytes`))
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finish(() => resolve(Buffer.concat(chunks).toString('utf-8')));
        });
        res.on('error', (err) => {
          finish(() => reject(err));
        });
      }
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms fetching ${parsed.toString()}`));
    }, timeoutMs);
    timer.unref?.();

    req.on('error', (err) => {
      finish(() => reject(err));
    });
    req.end();
  });
}

/**
 * Load AgentMemory data: live URL first (unless `snapshotOnly` or explicit `snapshotPath`),
 * then `AGENTMEMORY_SNAPSHOT_PATH`, then bundled snapshot locations.
 */
export async function loadAgentMemorySource(options?: {
  sourceUrl?: string;
  snapshotPath?: string;
  snapshotOnly?: boolean;
}): Promise<{ raw: string; origin: string; kind: 'live_url' | 'file' }> {
  const sourceUrl = options?.sourceUrl?.trim() || DEFAULT_AGENTMEMORY_URL;
  const snapshotOnly =
    options?.snapshotOnly === true ||
    process.env.BRAIN_MIGRATE_SNAPSHOT_ONLY === '1' ||
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.JEST_WORKER_ID);

  if (!options?.snapshotPath && !snapshotOnly) {
    try {
      const text = await fetchJsonOrText(sourceUrl, 1500);
      if (text.trim()) {
        return { raw: text, origin: sourceUrl, kind: 'live_url' };
      }
    } catch {
      // Fall through to local snapshot fallback
    }
  }

  const candidatePaths = [
    options?.snapshotPath,
    process.env.AGENTMEMORY_SNAPSHOT_PATH,
    path.join(process.cwd(), 'data', 'agentmemory-202-snapshot.json'),
    path.resolve(__dirname, '../../data/agentmemory-202-snapshot.json'),
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const content = fs.readFileSync(candidate, 'utf-8');
      return { raw: content, origin: candidate, kind: 'file' };
    }
  }

  throw new Error(
    'Failed to fetch from AgentMemory REST API and no local snapshot file was found (set AGENTMEMORY_SNAPSHOT_PATH or pass --file)'
  );
}

/**
 * Estimate record count from a file without loading giant payloads unnecessarily.
 */
function estimateCountFromFile(filePath: string, source: ImportSourceType): number | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > 20 * 1024 * 1024) return undefined;
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    if (!raw) return 0;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.length;
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        if (source === 'agentmemory' && Array.isArray(obj.memories)) return obj.memories.length;
        if (source === 'mcp-memory-json' && Array.isArray(obj.entities)) return obj.entities.length;
        for (const key of ['memories', 'items', 'records', 'notes', 'data']) {
          if (Array.isArray(obj[key])) return (obj[key] as unknown[]).length;
        }
      }
      return undefined;
    } catch {
      // JSONL fallback
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      return lines.length;
    }
  } catch {
    return undefined;
  }
}

/**
 * Host-side detection of known external memory stores.
 * MUST ONLY be called from the host CLI (`neuralbrain import detect`),
 * never from the HTTP service (Docker mode cannot and should not scan host directories).
 */
export async function detectHostMemorySources(options?: {
  agentMemoryUrl?: string;
  cwd?: string;
  homeDir?: string;
  skipLiveProbe?: boolean;
}): Promise<DetectedMemorySource[]> {
  const detected: DetectedMemorySource[] = [];
  const cwd = options?.cwd ?? process.cwd();
  const home = options?.homeDir ?? os.homedir();
  const agentMemoryUrl = options?.agentMemoryUrl ?? DEFAULT_AGENTMEMORY_URL;

  // 1. Live AgentMemory HTTP service
  if (!options?.skipLiveProbe) {
    try {
      const text = await fetchJsonOrText(agentMemoryUrl, 1200);
      let count: number | undefined;
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) count = parsed.length;
        else if (parsed && Array.isArray(parsed.memories)) count = parsed.memories.length;
      } catch {
        // leave undefined
      }
      detected.push({
        source: 'agentmemory',
        kind: 'live_url',
        location: agentMemoryUrl,
        label: 'AgentMemory live REST API',
        estimated_count: count,
      });
    } catch {
      // Not running
    }
  }

  // 2. AgentMemory local snapshots
  const agentMemoryCandidates = [
    process.env.AGENTMEMORY_SNAPSHOT_PATH,
    path.join(cwd, 'data', 'agentmemory-202-snapshot.json'),
    path.join(home, '.agentmemory', 'snapshot.json'),
    path.join(home, '.agentmemory', 'memories.json'),
  ].filter((p): p is string => Boolean(p && p.trim()));

  const seenPaths = new Set<string>();
  for (const p of agentMemoryCandidates) {
    const resolved = path.resolve(p);
    if (seenPaths.has(resolved)) continue;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      seenPaths.add(resolved);
      detected.push({
        source: 'agentmemory',
        kind: 'file',
        location: resolved,
        label: 'AgentMemory snapshot file',
        estimated_count: estimateCountFromFile(resolved, 'agentmemory'),
      });
    }
  }

  // 3. MCP knowledge-graph memory.json candidates
  const mcpCandidates = [
    process.env.MEMORY_FILE_PATH,
    path.join(cwd, 'memory.json'),
    path.join(cwd, 'data', 'memory.json'),
    path.join(home, '.mcp', 'memory.json'),
    path.join(home, '.modelcontextprotocol', 'memory.json'),
    path.join(home, '.config', 'claude', 'memory.json'),
    path.join(home, '.claude', 'memory.json'),
    path.join(home, '.config', 'Claude', 'memory.json'),
    path.join(home, 'Library', 'Application Support', 'Claude', 'memory.json'),
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const p of mcpCandidates) {
    const resolved = path.resolve(p);
    if (seenPaths.has(resolved)) continue;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      seenPaths.add(resolved);
      detected.push({
        source: 'mcp-memory-json',
        kind: 'file',
        location: resolved,
        label: 'MCP knowledge-graph memory.json',
        estimated_count: estimateCountFromFile(resolved, 'mcp-memory-json'),
      });
    }
  }

  return detected;
}
