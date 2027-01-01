#!/usr/bin/env node

const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const tls = require('tls');

const warnedHelperFailures = new Set();
function loadHelperModule(relName) {
  const candidates = [
    path.join(__dirname, 'lib', relName),
    path.join(__dirname, '../../dist/lib', relName),
  ];
  let lastErr;
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr && !warnedHelperFailures.has(relName)) {
    warnedHelperFailures.add(relName);
    process.stderr.write(
      `[neuralbrain-hook] warning: failed to load helper '${relName}': ${lastErr.message || lastErr}\n`
    );
  }
  return null;
}

function getHookFetch() {
  const tlsMod = loadHelperModule('tls');
  if (tlsMod && typeof tlsMod.createLocalTlsFetch === 'function') {
    return tlsMod.createLocalTlsFetch();
  }
  return async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsedUrl = new URL(rawUrl);
    const host = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const explicitCert = process.env.BRAIN_TLS_CERT && process.env.BRAIN_TLS_CERT.trim();
    const certPath = explicitCert || path.join(getBrainHomeDir(), 'certs', 'server.crt');
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (parsedUrl.protocol !== 'https:' || (!explicitCert && !isLoopback) || !fs.existsSync(certPath)) {
      return globalThis.fetch(input, init);
    }
    const ca = [...tls.rootCertificates, fs.readFileSync(certPath, 'utf8')];
    const bodyBuffer = typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : init.body;
    const headers = { ...(init.headers || {}) };
    if (bodyBuffer && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(Buffer.byteLength(bodyBuffer));
    }
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || 443,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: init.method || 'GET',
          headers,
          ca,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
          res.on('end', () => {
            const status = res.statusCode ?? 200;
            const resHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) v.forEach((item) => resHeaders.append(k, item));
              else if (v !== undefined) resHeaders.set(k, v);
            }
            const empty = status === 101 || status === 204 || status === 205 || status === 304;
            resolve(new Response(empty ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage || '', headers: resHeaders }));
          });
        }
      );
      if (init.signal) {
        if (init.signal.aborted) {
          req.destroy();
          reject(init.signal.reason || new Error('Aborted'));
          return;
        }
        init.signal.addEventListener('abort', () => {
          req.destroy();
          reject(init.signal.reason || new Error('Aborted'));
        }, { once: true });
      }
      req.on('error', reject);
      if (bodyBuffer) req.write(bodyBuffer);
      req.end();
    });
  };
}

function getBrainHomeDir() {
  const envHome = process.env.BRAIN_HOME && process.env.BRAIN_HOME.trim();
  if (envHome) {
    if (envHome === '~') return os.homedir();
    if (envHome.startsWith('~/') || envHome.startsWith('~\\')) {
      return path.join(os.homedir(), envHome.slice(2));
    }
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), '.neuralbrain');
}

function readDotEnvValue(key, envCandidates) {
  const brainHome = getBrainHomeDir();
  const candidates = envCandidates || [
    path.join(brainHome, '.env'),
    path.join(__dirname, '../../.env'),
  ];
  for (const envFilePath of candidates) {
    try {
      if (fs.existsSync(envFilePath)) {
        const content = fs.readFileSync(envFilePath, 'utf-8');
        const lines = content.split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx !== -1) {
            const varName = trimmed.slice(0, eqIdx).trim();
            if (varName === key) {
              let val = trimmed.slice(eqIdx + 1).trim();
              if (
                (val.startsWith('"') && val.endsWith('"')) ||
                (val.startsWith("'") && val.endsWith("'"))
              ) {
                val = val.slice(1, -1);
              }
              if (val) return val;
            }
          }
        }
      }
    } catch {
      // Ignore read errors
    }
  }
  return undefined;
}

function readApiKeyFile(keyPath) {
  try {
    if (fs.existsSync(keyPath)) {
      const content = fs.readFileSync(keyPath, 'utf-8').trim();
      if (content) return content;
    }
  } catch {
    // Ignore read errors
  }
  return undefined;
}

function resolveApiKey(options) {
  if (options && options.apiKey && typeof options.apiKey === 'string' && options.apiKey.trim()) {
    return options.apiKey.trim();
  }
  if (process.env.BRAIN_API_KEY && process.env.BRAIN_API_KEY.trim()) {
    return process.env.BRAIN_API_KEY.trim();
  }
  const brainHome = getBrainHomeDir();
  const homeEnvKey = readDotEnvValue('BRAIN_API_KEY', [path.join(brainHome, '.env')]);
  if (homeEnvKey && homeEnvKey.trim()) {
    return homeEnvKey.trim();
  }
  const homeKeyFile = readApiKeyFile(path.join(brainHome, 'data', 'api-key.txt'));
  if (homeKeyFile) {
    return homeKeyFile;
  }
  const repoEnvKey = readDotEnvValue('BRAIN_API_KEY', [path.join(__dirname, '../../.env')]);
  if (repoEnvKey && repoEnvKey.trim()) {
    return repoEnvKey.trim();
  }
  return readApiKeyFile(path.join(__dirname, '../../data/api-key.txt'));
}

function resolveApiUrl(options) {
  if (options && options.apiUrl && typeof options.apiUrl === 'string' && options.apiUrl.trim()) {
    return options.apiUrl.trim().replace(/\/$/, '');
  }
  if (process.env.BRAIN_API_URL && process.env.BRAIN_API_URL.trim()) {
    return process.env.BRAIN_API_URL.trim().replace(/\/$/, '');
  }
  const brainHome = getBrainHomeDir();
  const homeEnvCandidates = [path.join(brainHome, '.env')];
  const homeEnvUrl = readDotEnvValue('BRAIN_API_URL', homeEnvCandidates);
  if (homeEnvUrl && homeEnvUrl.trim()) {
    return homeEnvUrl.trim().replace(/\/$/, '');
  }
  const envOrHomePort =
    (process.env.PORT && process.env.PORT.trim()) ||
    readDotEnvValue('PORT', homeEnvCandidates);
  const envOrHomeHttps =
    (process.env.BRAIN_HTTPS && process.env.BRAIN_HTTPS.trim()) ||
    readDotEnvValue('BRAIN_HTTPS', homeEnvCandidates);
  if (envOrHomePort || envOrHomeHttps) {
    const port = envOrHomePort || '3737';
    const useHttps = envOrHomeHttps === '1' || envOrHomeHttps === 'true';
    return `${useHttps ? 'https' : 'http'}://127.0.0.1:${port}`;
  }
  const repoEnvCandidates = [path.join(__dirname, '../../.env')];
  const repoEnvUrl = readDotEnvValue('BRAIN_API_URL', repoEnvCandidates);
  if (repoEnvUrl && repoEnvUrl.trim()) {
    return repoEnvUrl.trim().replace(/\/$/, '');
  }
  const port = readDotEnvValue('PORT', repoEnvCandidates) || '3737';
  const httpsFlag = readDotEnvValue('BRAIN_HTTPS', repoEnvCandidates);
  const useHttps = httpsFlag === '1' || httpsFlag === 'true';
  return `${useHttps ? 'https' : 'http'}://127.0.0.1:${port}`;
}

function resolveProjectId(cwd) {
  try {
    const slugModule = loadHelperModule('projectSlug');
    if (slugModule && typeof slugModule.resolveCanonicalProjectId === 'function') {
      const resolved = slugModule.resolveCanonicalProjectId({ cwd, fallbackToDirname: true });
      if (resolved) return resolved;
    }
  } catch {
    // Fall back to in-line resolution
  }

  try {
    const sanitizeSeg = (s) =>
      String(s || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '');
    const normalizeSlug = (raw) =>
      String(raw || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/{2,}/g, '/')
        .split('/')
        .map((seg) => seg.trim().toLowerCase().replace(/\s+/g, '-'))
        .filter(Boolean)
        .join('/');

    const startDir = path.resolve(cwd || process.cwd());
    const homeDir = path.resolve(os.homedir());
    const homePrefix = homeDir.endsWith(path.sep) ? homeDir : homeDir + path.sep;
    const stopAtHome = startDir === homeDir || startDir.startsWith(homePrefix);

    let current = startDir;
    for (;;) {
      for (const name of ['.brainrc', '.brain.json']) {
        const fp = path.join(current, name);
        if (fs.existsSync(fp)) {
          const raw = fs.readFileSync(fp, 'utf-8');
          let slug = null;
          let autoSubproject = false;
          let maxDepth;
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
              slug = parsed.project_id || parsed.projectId || parsed.project || null;
              autoSubproject = Boolean(parsed.auto_subproject ?? parsed.autoSubproject);
              const rawMaxDepth = parsed.max_depth ?? parsed.maxDepth;
              if (typeof rawMaxDepth === 'number' && Number.isInteger(rawMaxDepth) && rawMaxDepth > 0) {
                maxDepth = rawMaxDepth;
              }
            } else if (typeof parsed === 'string') {
              slug = parsed;
            }
          } catch {
            if (raw.trim()) slug = raw.trim();
          }

          if (slug && typeof slug === 'string') {
            const baseSlug = normalizeSlug(slug);
            if (baseSlug) {
              if (autoSubproject && startDir !== current) {
                const rel = path.relative(current, startDir);
                let segments = rel
                  .split(path.sep)
                  .map(sanitizeSeg)
                  .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
                if (maxDepth !== undefined) {
                  segments = segments.slice(0, maxDepth);
                }
                if (segments.length > 0) {
                  return `${baseSlug}/${segments.join('/')}`;
                }
              }
              return baseSlug;
            }
          }
        }
      }
      if (stopAtHome && current === homeDir) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const base = path.basename(startDir);
    return sanitizeSeg(base) || null;
  } catch {
    return null;
  }
}

/**
 * The project for this event, fixed per session: the first event of a session
 * resolves it from the project root and pins it, so later events stay in the
 * same project even after the agent changes into a subfolder (see
 * resolveSessionProjectId in src/lib/projectSlug.ts).
 */
function resolveSessionProject(sessionId, cwd, options = {}) {
  try {
    const slugModule = loadHelperModule('projectSlug');
    if (slugModule && typeof slugModule.resolveSessionProjectId === 'function') {
      return slugModule.resolveSessionProjectId({ sessionId, cwd, pinDir: options.pinDir });
    }
  } catch {
    // Fall back to per-event resolution
  }
  return resolveProjectId(cwd);
}

async function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => {
      if (!data.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve({});
      }
    });
    process.stdin.on('error', () => {
      resolve({});
    });
  });
}

const DEFAULT_MAX_INJECT_CHARS = 4000;
const MIN_INJECT_CHARS = 500;
const MAX_INJECT_CHARS_CAP = 16000;
const MAX_ACTION_DESC_CHARS = 140;
const MAX_WARNING_LINE_CHARS = 220;
const MAX_SESSION_SUMMARY_CHARS = 360;
const MAX_MEMORY_BODY_CHARS = 180;
const INJECT_TRUNCATION_TIP = 'Tip: Call brain_search for full details on any memory or action above.';

function neutralizePromptDelimiters(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/<\|/g, '< |')
    .replace(/\|>/g, '| >')
    .replace(
      /\[[ \t]{0,16}(system|assistant|user|inst|\/system|\/assistant|\/user|\/inst)[ \t]{0,16}\]/gi,
      (_match, inner) => `(${inner})`
    )
    .replace(/<<[ \t]{0,16}(sys|\/sys)[ \t]{0,16}>>/gi, (_match, inner) => `(${inner})`);
}

function resolveMaxInjectChars(options = {}) {
  let raw;
  if (options && options.maxChars !== undefined) {
    raw = options.maxChars;
  } else if (
    process.env.BRAIN_INJECT_MAX_CHARS !== undefined &&
    String(process.env.BRAIN_INJECT_MAX_CHARS).trim() !== ''
  ) {
    raw = process.env.BRAIN_INJECT_MAX_CHARS;
  } else {
    return DEFAULT_MAX_INJECT_CHARS;
  }

  let parsed = null;
  if (typeof raw === 'number') {
    if (Number.isInteger(raw)) {
      parsed = raw;
    }
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length <= 20 && /^-?\d+$/.test(trimmed)) {
      const n = Number.parseInt(trimmed, 10);
      if (Number.isSafeInteger(n)) {
        parsed = n;
      }
    }
  }

  if (parsed === null || !Number.isFinite(parsed)) {
    return DEFAULT_MAX_INJECT_CHARS;
  }
  return Math.max(MIN_INJECT_CHARS, Math.min(MAX_INJECT_CHARS_CAP, parsed));
}

function safeSliceUtf16Prefix(str, maxEnd) {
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
 * Collapses whitespace runs to single spaces and trims cleanly (linear O(n), no ReDoS),
 * optionally truncating within `maxLen` at a safe UTF-16 boundary with `'...'`.
 */
function compactText(text, maxLen) {
  if (text === null || text === undefined) return '';
  const raw = String(text);
  const chars = [];
  let inSpace = true;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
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
      chars.push(raw[i]);
      inSpace = false;
    }
  }
  if (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
  }
  const collapsed = chars.join('');

  if (maxLen === undefined || typeof maxLen !== 'number' || !Number.isFinite(maxLen)) {
    return collapsed;
  }
  const limit = Math.max(0, Math.trunc(maxLen));
  if (collapsed.length <= limit) {
    return collapsed;
  }
  if (limit === 0) {
    return '';
  }
  if (limit <= 3) {
    return safeSliceUtf16Prefix(collapsed, limit);
  }
  let sliced = safeSliceUtf16Prefix(collapsed, limit - 3);
  while (sliced.length > 0 && sliced[sliced.length - 1] === ' ') {
    sliced = sliced.slice(0, -1);
  }
  return `${sliced}...`;
}

function assembleBudgetedSections(sections, maxChars, itemTruncated) {
  if (!Array.isArray(sections) || sections.length === 0) {
    return '';
  }

  const fullText = sections.map((s) => s.rawBlock).join('\n\n');
  if (!itemTruncated && fullText.length <= maxChars) {
    return fullText;
  }

  const tipSuffix = `\n\n${INJECT_TRUNCATION_TIP}`;
  const contentBudget = Math.max(0, maxChars - tipSuffix.length);
  const outBlocks = [];
  let used = 0;

  for (const section of sections) {
    const sepCost = outBlocks.length > 0 ? 2 : 0;

    if (used + sepCost + section.rawBlock.length <= contentBudget) {
      outBlocks.push(section.rawBlock);
      used += sepCost + section.rawBlock.length;
      continue;
    }

    const headerPrefix = section.header ? `${section.header}\n` : '';
    if (used + sepCost + headerPrefix.length >= contentBudget) {
      // Cannot fit even this section's header + 1 char; continue scanning smaller trailing sections
      continue;
    }

    const keptLines = [];
    let sectionUsed = 0;
    for (const line of section.lines) {
      const prefixCost = keptLines.length === 0 ? headerPrefix.length : 1;
      if (used + sepCost + sectionUsed + prefixCost + line.length <= contentBudget) {
        keptLines.push(line);
        sectionUsed += prefixCost + line.length;
      } else if (outBlocks.length === 0 && keptLines.length === 0) {
        const availForLine = contentBudget - used - sepCost - headerPrefix.length;
        if (availForLine >= 20) {
          const clipped = compactText(line, availForLine);
          if (clipped) {
            keptLines.push(clipped);
            sectionUsed += headerPrefix.length + clipped.length;
          }
        }
      }
    }

    if (keptLines.length > 0) {
      const block = `${headerPrefix}${keptLines.join('\n')}`;
      outBlocks.push(block);
      used += sepCost + block.length;
    }
  }

  const body = outBlocks.join('\n\n');
  return body ? `${body}${tipSuffix}` : safeSliceUtf16Prefix(INJECT_TRUNCATION_TIP, maxChars);
}

function isCaptureDisabled(options = {}) {
  const env = options.env || process.env;
  const raw = env && env.BRAIN_CAPTURE !== undefined ? String(env.BRAIN_CAPTURE).trim().toLowerCase() : '';
  return raw === '0' || raw === 'false' || raw === 'no' || raw === 'off';
}

async function runSessionStart(inputObj = {}, options = {}) {
  try {
    if (isCaptureDisabled(options)) {
      return {};
    }
    const cwd =
      options.cwd ||
      inputObj.cwd ||
      (Array.isArray(inputObj.workspacePaths) && inputObj.workspacePaths[0]) ||
      process.cwd();

    const sessionId =
      inputObj?.conversationId ||
      inputObj?.session_id ||
      inputObj?.sessionId ||
      undefined;
    const projectId = options.projectId || resolveSessionProject(sessionId, cwd, options);
    const scope = projectId ? 'project' : 'unknown';
    const agentName =
      inputObj?.agent_name ||
      inputObj?.agent ||
      process.env.BRAIN_AGENT_NAME ||
      (inputObj?.transcript_path && String(inputObj.transcript_path).includes('.claude')
        ? 'claude'
        : inputObj?.conversationId
          ? 'antigravity'
          : 'unknown');

    const apiUrl = resolveApiUrl(options);
    const apiKey = resolveApiKey(options);
    const fetchFn = options.fetchFn || getHookFetch();

    const headers = { Accept: 'application/json' };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    // Non-blocking session registration
    try {
      const postHeaders = { 'Content-Type': 'application/json' };
      if (apiKey) {
        postHeaders['Authorization'] = `Bearer ${apiKey}`;
      }
      await fetchFn(`${apiUrl}/sessions/start`, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify({
          id: sessionId,
          project_id: projectId || undefined,
          scope,
          agent_name: agentName,
          cwd,
        }),
        signal: AbortSignal.timeout(1500),
      });
    } catch {
      // Non-blocking if offline
    }

    const query = new URLSearchParams();
    if (projectId) {
      query.set('project_id', projectId);
    }
    query.set('limit', '5');

    const res = await fetchFn(`${apiUrl}/inject?${query.toString()}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(2500),
    });

    if (!res.ok) {
      return {};
    }

    const data = await res.json().catch(() => ({}));
    const maxChars = resolveMaxInjectChars(options);
    let itemTruncated = false;

    const clipWithFlag = (text, maxLen) => {
      const full = compactText(text);
      if (!full) return '';
      const capped = compactText(full, maxLen);
      if (capped.length < full.length) {
        itemTruncated = true;
      }
      return capped;
    };

    const makeSection = (header, lines) => {
      if (!Array.isArray(lines) || lines.length === 0) return null;
      return {
        header,
        lines,
        rawBlock: header ? `${header}\n${lines.join('\n')}` : lines.join('\n'),
      };
    };

    let dueActionsSection = null;
    if (Array.isArray(data.due_actions) && data.due_actions.length > 0) {
      const lines = data.due_actions.map((a) => {
        const overdueTag = a.overdue ? '[OVERDUE] ' : '';
        const prio =
          a.priority !== undefined && a.priority !== null && String(a.priority).trim()
            ? `[${String(a.priority).toUpperCase()}] `
            : '';
        const timeLabel = a.due_at
          ? `due ${a.due_at}`
          : a.remind_at
            ? `remind ${a.remind_at}`
            : '';
        const tier = a.match_tier;
        const tierTag =
          tier === 'ancestor' || tier === 'child'
            ? ` [${tier}: ${a.project_id || ''}]`
            : tier === 'global'
              ? ' [global]'
              : '';
        const timePart = timeLabel ? ` (${timeLabel})` : '';
        const descBody = a.description
          ? clipWithFlag(neutralizePromptDelimiters(a.description), MAX_ACTION_DESC_CHARS)
          : '';
        const desc = descBody ? `: ${descBody}` : '';
        return `- ${overdueTag}${prio}${compactText(neutralizePromptDelimiters(a.title || ''))}${timePart}${tierTag}${desc}`;
      });
      dueActionsSection = makeSection('DUE / OVERDUE ACTIONS:', lines);
    }

    const warningsRaw = neutralizePromptDelimiters(
      String(
        data.formatted_warnings ||
          data.prompt_injection ||
          data.critical_warnings ||
          ''
      )
    ).trim();
    let warningsSection = null;
    if (warningsRaw) {
      const wLines = warningsRaw.split('\n').map((l) => l.trim()).filter(Boolean);
      const wHeader = wLines.length > 1 ? wLines[0] : null;
      const wBodyLines = wLines.length > 1 ? wLines.slice(1) : wLines;
      const clippedWLines = wBodyLines
        .map((line) => clipWithFlag(line, MAX_WARNING_LINE_CHARS))
        .filter(Boolean);
      warningsSection = makeSection(wHeader, clippedWLines);
    }

    const consolidationWarning =
      typeof data.consolidation_warning === 'string' && data.consolidation_warning.trim()
        ? neutralizePromptDelimiters(data.consolidation_warning).trim()
        : '';
    let consolidationSection = null;
    if (consolidationWarning) {
      const cLines = consolidationWarning.split('\n').map((l) => l.trim()).filter(Boolean);
      consolidationSection = {
        header: null,
        lines: cLines,
        rawBlock: consolidationWarning,
      };
    }

    let readyActionsSection = null;
    if (Array.isArray(data.ready_actions) && data.ready_actions.length > 0) {
      const lines = data.ready_actions.map((a) => {
        const prio =
          a.priority !== undefined && a.priority !== null && String(a.priority).trim()
            ? `[${String(a.priority).toUpperCase()}] `
            : '';
        const status = a.status ? ` (${a.status})` : '';
        const descBody = a.description
          ? clipWithFlag(neutralizePromptDelimiters(a.description), MAX_ACTION_DESC_CHARS)
          : '';
        const desc = descBody ? `: ${descBody}` : '';
        return `- ${prio}${compactText(neutralizePromptDelimiters(a.title || ''))}${status}${desc}`;
      });
      readyActionsSection = makeSection('READY NEXT ACTIONS:', lines);
    }

    let lastSessionSection = null;
    if (data.latest_session_summary) {
      let summarySource = '';
      if (typeof data.latest_session_summary === 'string' && data.latest_session_summary.trim()) {
        summarySource = data.latest_session_summary.trim();
      } else if (typeof data.latest_session_summary === 'object') {
        const s = data.latest_session_summary;
        summarySource =
          s.summary ||
          s.description ||
          s.content ||
          (Array.isArray(s.claims) ? s.claims.map((c) => `- ${c.text}`).join('\n') : '') ||
          '';
      }
      const summaryCapped = clipWithFlag(
        neutralizePromptDelimiters(summarySource),
        MAX_SESSION_SUMMARY_CHARS
      );
      if (summaryCapped) {
        lastSessionSection = makeSection('LAST SESSION SUMMARY:', [summaryCapped]);
      }
    }

    let lessonsSection = null;
    if (Array.isArray(data.lessons) && data.lessons.length > 0) {
      const lines = [];
      for (const l of data.lessons) {
        if (typeof l === 'string') {
          const capped = clipWithFlag(neutralizePromptDelimiters(l), MAX_MEMORY_BODY_CHARS);
          if (capped) lines.push(`- ${capped}`);
        } else if (l && typeof l === 'object') {
          const title = l.title ? compactText(neutralizePromptDelimiters(l.title)) : '';
          const body = clipWithFlag(
            neutralizePromptDelimiters(l.content || l.text || l.description || ''),
            MAX_MEMORY_BODY_CHARS
          );
          const line =
            title && body
              ? `- ${title}: ${body}`
              : title
                ? `- ${title}`
                : body
                  ? `- ${body}`
                  : '';
          if (line) lines.push(line);
        }
      }
      lessonsSection = makeSection('LESSONS:', lines);
    } else if (typeof data.lessons === 'string' && data.lessons.trim()) {
      const capped = clipWithFlag(
        neutralizePromptDelimiters(data.lessons),
        MAX_MEMORY_BODY_CHARS
      );
      if (capped) {
        lessonsSection = makeSection('LESSONS:', [capped]);
      }
    }

    let notesSection = null;
    if (Array.isArray(data.notes) && data.notes.length > 0) {
      const lines = [];
      for (const n of data.notes) {
        if (!n || typeof n !== 'object') continue;
        const typeTag = compactText(n.type || 'note') || 'note';
        const title = n.title ? compactText(neutralizePromptDelimiters(n.title)) : '';
        const body = clipWithFlag(
          neutralizePromptDelimiters(n.content || ''),
          MAX_MEMORY_BODY_CHARS
        );
        const label = title ? `${title}: ` : '';
        lines.push(`- [${typeTag}] ${label}${body}`.trim());
      }
      notesSection = makeSection('CURATED MEMORIES:', lines);
    }

    const orderedSections = [
      dueActionsSection,
      warningsSection,
      consolidationSection,
      readyActionsSection,
      lastSessionSection,
      lessonsSection,
      notesSection,
    ].filter(Boolean);

    if (orderedSections.length === 0) {
      return {};
    }

    const systemMessage = assembleBudgetedSections(orderedSections, maxChars, itemTruncated);
    if (!systemMessage) {
      return {};
    }

    // Antigravity parses SessionStart stdout with strict protojson, which rejects
    // unknown top-level fields (like Claude Code's systemMessage/hookSpecificOutput)
    // and silently drops the entire injection. Emit only injectSteps for Antigravity.
    const isAntigravity =
      String(agentName).toLowerCase() === 'antigravity' ||
      Boolean(inputObj?.conversationId);

    if (isAntigravity) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage,
            },
          },
        ],
      };
    }

    // Claude Code / non-Antigravity receives single-copy additionalContext only
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: systemMessage,
      },
    };
  } catch {
    return {};
  }
}

if (require.main === module) {
  (async () => {
    try {
      const input = await readStdin();
      const output = await runSessionStart(input);
      console.log(JSON.stringify(output || {}));
    } catch {
      console.log(JSON.stringify({}));
    }
    process.exit(0);
  })();
}

module.exports = {
  DEFAULT_MAX_INJECT_CHARS,
  MAX_WARNING_LINE_CHARS,
  compactText,
  isCaptureDisabled,
  neutralizePromptDelimiters,
  resolveMaxInjectChars,
  runSessionStart,
  readDotEnvValue,
  resolveApiKey,
  resolveApiUrl,
  resolveProjectId,
  resolveSessionProject,
};
