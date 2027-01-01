import { computeOnboardingState } from './onboarding';

export const dashboardJs = `
// Neuralbrain - Operator Command Center Frontend Logic
// Built with 100% safe DOM methods (createElement, textContent, replaceChildren)
// ZERO innerHTML, ZERO outerHTML, ZERO localStorage, ZERO alert/confirm/prompt

(function () {
  'use strict';

  // State
  let statsData = null;
  let activeTab = 'overview';
  let activeSubTab = 'trajectories';
  let activeNotesCategory = 'all';
  let latestNotesHygiene = null;
  let activeShortSubTab = 'sessions';
  let graphData = null;
  let selectedGraphNodeId = null;
  let isReembedding = false;
  const expandedProjectIds = new Set();
  const tabHistoryStack = ['overview'];
  const tabDisplayNames = {
    overview: 'Overview',
    notes: 'Long Term',
    shortTerm: 'Short Term',
    trajectories: 'Observations',
    graph: 'Graph',
    search: 'Search & Inject',
    conformance: 'System & AI'
  };

  // Stale-While-Revalidate (SWR) & Pre-render Cache
  const swrCache = {
    stats: null,
    notes: new Map(),
    sessions: new Map(),
    actions: new Map(),
    trajectories: null,
    observations: null,
    summaries: null,
    graph: new Map()
  };
  const prerenderInFlight = new Set();

  // In-memory authentication state (zero localStorage per SecureCoder rules)
  let inMemoryApiKey = '';
  let isBootstrapRequired = false;
  let isSessionAuthenticated = false;
  let sessionKeyName = '';
  let authRequiredFlag = true;

  // In-session onboarding dismissal (intentionally resets on full page reload:
  // zero localStorage and zero new DB table by design).
  let onboardingDismissed = false;
  ${computeOnboardingState.toString()}

  // Real-time SSE Live Feed state
  const MAX_LIVE_FEED_ROWS = 100;
  const LIVE_DEBOUNCE_MS = 400;
  const LIVE_MAX_WAIT_MS = 2000;
  const LIVE_RECONNECT_BASE_MS = 1500;
  const LIVE_RECONNECT_MAX_MS = 30000;
  const LIVE_DISCONNECT_FALLBACK_MS = 30000;
  let liveEventSource = null;
  let liveFeedDebounceTimer = null;
  let liveFeedMaxWaitTimer = null;
  let liveFeedTimeTimer = null;
  let shouldMaintainLiveFeed = false;
  let liveReconnectTimer = null;
  let liveReconnectAttempt = 0;
  let liveFallbackTimer = null;
  const pendingLiveDomains = new Set();
  const liveFeedEvents = [];
  const liveFeedSeenSeqs = new Set();
  let liveFeedFilterQuery = '';

  function formatRelativeAge(isoStr) {
    if (!isoStr) return 'now';
    const ms = Date.parse(isoStr);
    if (Number.isNaN(ms)) return 'now';
    const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (sec < 45) return 'just now';
    if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
    if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
    return Math.floor(sec / 86400) + 'd ago';
  }

  function setLiveFeedStatus(label, variant) {
    const badge = document.getElementById('liveFeedStatusBadge');
    if (!badge) return;
    const safeVariant = ['emerald', 'amber', 'rose', 'subtle'].includes(variant) ? variant : 'subtle';
    badge.className = 'badge badge-' + safeVariant + ' badge-mono live-feed-status-badge';
    badge.replaceChildren(
      el('span', { className: 'badge-dot' }),
      'LIVE: ' + label
    );
  }

  function buildLiveFeedRow(ev) {
    const safeVariant = ['emerald', 'amber', 'rose', 'neutral'].includes(ev.variant) ? ev.variant : 'neutral';
    const catText = String(ev.category || 'EVENT').toUpperCase();
    const msgText = String(ev.message || '');
    const tsIso = String(ev.timestamp || '');
    const glyph = safeVariant === 'rose' ? '×' : safeVariant === 'emerald' ? '›' : safeVariant === 'amber' ? '‹' : '·';
    return el(
      'div',
      { className: 'live-feed-row', 'data-seq': String(ev.seq || 0) },
      el('span', { className: 'live-feed-glyph live-feed-glyph-' + safeVariant, 'aria-hidden': 'true' }, glyph),
      el('span', { className: 'live-feed-badge live-feed-badge-' + safeVariant }, catText),
      el('span', { className: 'live-feed-msg', title: msgText, textContent: msgText }),
      el('span', { className: 'live-feed-time', 'data-ts': tsIso, title: tsIso }, formatRelativeAge(tsIso))
    );
  }

  function renderLiveFeed() {
    const listEl = document.getElementById('liveFeedList');
    if (!listEl) return;
    listEl.replaceChildren();
    if (liveFeedEvents.length === 0) {
      listEl.appendChild(
        el('div', { className: 'live-feed-empty' }, 'Waiting for live events...')
      );
      return;
    }
    const q = liveFeedFilterQuery.trim().toLowerCase();
    const filtered = q
      ? liveFeedEvents.filter((ev) => {
          const cat = String(ev.category || '').toLowerCase();
          const msg = String(ev.message || '').toLowerCase();
          return cat.includes(q) || msg.includes(q);
        })
      : liveFeedEvents;
    if (filtered.length === 0) {
      listEl.appendChild(
        el('div', { className: 'live-feed-empty' }, 'No live events match "' + liveFeedFilterQuery.trim() + '"')
      );
      return;
    }
    for (const ev of filtered) {
      listEl.appendChild(buildLiveFeedRow(ev));
    }
  }

  function updateLiveFeedTimestamps() {
    const nodes = document.querySelectorAll('#liveFeedList .live-feed-time[data-ts]');
    nodes.forEach((node) => {
      const ts = node.getAttribute('data-ts');
      if (ts) node.textContent = formatRelativeAge(ts);
    });
  }

  function invalidateCacheForDomain(domain) {
    swrCache.stats = null;
    if (domain === 'notes') {
      swrCache.notes.clear();
    } else if (domain === 'sessions') {
      swrCache.sessions.clear();
    } else if (domain === 'actions') {
      swrCache.actions.clear();
    } else if (domain === 'trajectories') {
      swrCache.trajectories = null;
    } else if (domain === 'observations') {
      swrCache.observations = null;
    } else if (domain === 'summaries') {
      swrCache.summaries = null;
    } else if (domain === 'graph') {
      swrCache.graph.clear();
    }
  }

  function shouldRefreshActiveTabForDomains(domains) {
    if (!domains || domains.size === 0) return false;
    if (activeTab === 'overview' || activeTab === 'search') return false;
    if (activeTab === 'notes') return domains.has('notes');
    if (activeTab === 'shortTerm') return domains.has('sessions') || domains.has('actions');
    if (activeTab === 'trajectories') {
      return domains.has('observations') || domains.has('trajectories') || domains.has('summaries');
    }
    if (activeTab === 'graph') return domains.has('graph');
    if (activeTab === 'conformance') return domains.has('dead_letters') || domains.has('observations');
    return false;
  }

  function flushLiveRefresh() {
    if (liveFeedDebounceTimer) {
      clearTimeout(liveFeedDebounceTimer);
      liveFeedDebounceTimer = null;
    }
    if (liveFeedMaxWaitTimer) {
      clearTimeout(liveFeedMaxWaitTimer);
      liveFeedMaxWaitTimer = null;
    }
    const flushedDomains = new Set(pendingLiveDomains);
    pendingLiveDomains.clear();
    fetchStats();
    if (shouldRefreshActiveTabForDomains(flushedDomains)) {
      refreshActiveTab();
    }
  }

  function scheduleLiveDebouncedRefresh(domain) {
    if (typeof domain === 'string' && domain) {
      pendingLiveDomains.add(domain);
    }
    if (liveFeedDebounceTimer) {
      clearTimeout(liveFeedDebounceTimer);
    }
    liveFeedDebounceTimer = setTimeout(flushLiveRefresh, LIVE_DEBOUNCE_MS);
    if (liveFeedMaxWaitTimer === null) {
      liveFeedMaxWaitTimer = setTimeout(flushLiveRefresh, LIVE_MAX_WAIT_MS);
    }
  }

  function clearLiveRecoveryTimers() {
    liveReconnectAttempt = 0;
    if (liveReconnectTimer) {
      clearTimeout(liveReconnectTimer);
      liveReconnectTimer = null;
    }
    if (liveFallbackTimer) {
      clearInterval(liveFallbackTimer);
      liveFallbackTimer = null;
    }
  }

  function disconnectLiveFeed() {
    shouldMaintainLiveFeed = false;
    if (liveEventSource) {
      try {
        liveEventSource.close();
      } catch {
        // ignore close errors
      }
      liveEventSource = null;
    }
    if (liveFeedDebounceTimer) {
      clearTimeout(liveFeedDebounceTimer);
      liveFeedDebounceTimer = null;
    }
    if (liveFeedMaxWaitTimer) {
      clearTimeout(liveFeedMaxWaitTimer);
      liveFeedMaxWaitTimer = null;
    }
    clearLiveRecoveryTimers();
    pendingLiveDomains.clear();
    setLiveFeedStatus('paused', 'subtle');
  }

  function connectLiveFeed() {
    shouldMaintainLiveFeed = true;
    if (typeof EventSource !== 'function') {
      setLiveFeedStatus('paused', 'subtle');
      return;
    }
    if (liveEventSource && liveEventSource.readyState !== 2) {
      return;
    }
    if (liveReconnectTimer) {
      clearTimeout(liveReconnectTimer);
      liveReconnectTimer = null;
    }

    setLiveFeedStatus('connecting', 'subtle');
    const es = new EventSource('/dashboard/api/events');
    liveEventSource = es;

    es.addEventListener('open', () => {
      if (liveEventSource !== es) return;
      clearLiveRecoveryTimers();
      setLiveFeedStatus('connected', 'emerald');
    });

    es.addEventListener('snapshot', (e) => {
      if (liveEventSource !== es) return;
      clearLiveRecoveryTimers();
      try {
        const rows = JSON.parse(e.data);
        if (Array.isArray(rows)) {
          liveFeedEvents.length = 0;
          liveFeedSeenSeqs.clear();
          for (const ev of rows.slice(0, MAX_LIVE_FEED_ROWS)) {
            if (!ev || typeof ev !== 'object') continue;
            if (typeof ev.seq === 'number') {
              if (liveFeedSeenSeqs.has(ev.seq)) continue;
              liveFeedSeenSeqs.add(ev.seq);
            }
            liveFeedEvents.push(ev);
          }
          renderLiveFeed();
        }
      } catch {
        // ignore malformed snapshot JSON
      }
      setLiveFeedStatus('connected', 'emerald');
    });

    es.addEventListener('brain_event', (e) => {
      if (liveEventSource !== es) return;
      clearLiveRecoveryTimers();
      try {
        const ev = JSON.parse(e.data);
        if (!ev || typeof ev !== 'object') return;
        if (typeof ev.seq === 'number') {
          if (liveFeedSeenSeqs.has(ev.seq)) return;
          liveFeedSeenSeqs.add(ev.seq);
        }
        liveFeedEvents.unshift(ev);
        if (liveFeedEvents.length > MAX_LIVE_FEED_ROWS) {
          const evicted = liveFeedEvents.splice(MAX_LIVE_FEED_ROWS);
          for (const oldEv of evicted) {
            if (oldEv && typeof oldEv.seq === 'number') {
              liveFeedSeenSeqs.delete(oldEv.seq);
            }
          }
        }
        renderLiveFeed();
        invalidateCacheForDomain(ev.domain);
        scheduleLiveDebouncedRefresh(ev.domain);
        if (typeof triggerGraphLivePulse === 'function') {
          triggerGraphLivePulse(ev);
        }
      } catch {
        // ignore malformed event JSON
      }
      setLiveFeedStatus('connected', 'emerald');
    });

    es.addEventListener('auth_expired', () => {
      if (liveEventSource !== es) return;
      disconnectLiveFeed();
      isSessionAuthenticated = false;
      sessionKeyName = '';
      updateAuthStatusUI();
      showToast('Live feed session expired. Re-authenticate to resume live updates.', 'amber', 6000);
    });

    es.addEventListener('error', () => {
      if (liveEventSource !== es) return;
      if (authRequiredFlag && !isSessionAuthenticated) {
        disconnectLiveFeed();
        return;
      }
      setLiveFeedStatus('reconnecting', 'amber');
      if (es.readyState === 2) {
        try {
          es.close();
        } catch {
          // ignore close errors
        }
        liveEventSource = null;
        if (shouldMaintainLiveFeed) {
          if (!liveReconnectTimer) {
            const delay = Math.min(
              LIVE_RECONNECT_MAX_MS,
              LIVE_RECONNECT_BASE_MS * Math.pow(2, liveReconnectAttempt++)
            );
            liveReconnectTimer = setTimeout(() => {
              liveReconnectTimer = null;
              if (shouldMaintainLiveFeed) {
                connectLiveFeed();
              }
            }, delay);
          }
          if (!liveFallbackTimer) {
            liveFallbackTimer = setInterval(() => {
              if (!liveEventSource && shouldMaintainLiveFeed) {
                fetchStats();
              }
            }, LIVE_DISCONNECT_FALLBACK_MS);
          }
        }
      }
    });
  }

  function closeLiveFeedInfoPopover() {
    const btn = document.getElementById('btnLiveFeedInfo');
    const pop = document.getElementById('liveFeedInfoPopover');
    if (pop) pop.classList.add('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function initLiveFeed() {
    renderLiveFeed();
    const infoBtn = document.getElementById('btnLiveFeedInfo');
    const infoPop = document.getElementById('liveFeedInfoPopover');
    if (infoBtn && infoPop) {
      infoBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = !infoPop.classList.contains('hidden');
        if (isOpen) {
          closeLiveFeedInfoPopover();
        } else {
          infoPop.classList.remove('hidden');
          infoBtn.setAttribute('aria-expanded', 'true');
        }
      });
      infoPop.addEventListener('click', (e) => {
        e.stopPropagation();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !infoPop.classList.contains('hidden')) {
          closeLiveFeedInfoPopover();
          infoBtn.focus();
        }
      });
    }

    const filterInput = document.getElementById('liveFeedFilterInput');
    if (filterInput) {
      filterInput.addEventListener('input', () => {
        liveFeedFilterQuery = filterInput.value || '';
        renderLiveFeed();
      });
    }

    if (!liveFeedTimeTimer) {
      liveFeedTimeTimer = setInterval(updateLiveFeedTimestamps, 30000);
    }
    window.addEventListener('beforeunload', disconnectLiveFeed);
  }

  // Idempotency key generator for safe mutation retries
  function generateIdempotencyKey() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'idem_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  async function apiFetch(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    const idempotencyKey = isMutating
      ? (options.idempotencyKey || generateIdempotencyKey())
      : null;

    const headers = new Headers(options.headers || {});
    if (inMemoryApiKey && !headers.has('Authorization')) {
      headers.set('Authorization', 'Bearer ' + inMemoryApiKey);
    }
    if (!headers.has('X-Requested-With')) {
      headers.set('X-Requested-With', 'XMLHttpRequest');
    }
    if (idempotencyKey && !headers.has('Idempotency-Key')) {
      headers.set('Idempotency-Key', idempotencyKey);
    }

    const fetchOpts = { ...options };
    delete fetchOpts.idempotencyKey;
    delete fetchOpts.maxRetries;

    const maxRetries = typeof options.maxRetries === 'number' ? options.maxRetries : (isMutating ? 1 : 0);
    let attempt = 0;
    while (true) {
      try {
        const resp = await fetch(url, { credentials: 'same-origin', ...fetchOpts, headers });
        if (resp.status === 401 && !url.includes('/dashboard/api/session')) {
          isSessionAuthenticated = false;
          updateAuthStatusUI();
          disconnectLiveFeed();
        }
        if (resp.status >= 500 && attempt < maxRetries) {
          attempt++;
          continue;
        }
        return resp;
      } catch (err) {
        if (attempt < maxRetries) {
          attempt++;
          continue;
        }
        throw err;
      }
    }
  }

  async function checkAuthStatus() {
    try {
      const resp = await fetch('/dashboard/api/auth-status', {
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      });
      if (resp.ok) {
        const data = await resp.json();
        isBootstrapRequired = Boolean(data.bootstrap_required);
        authRequiredFlag = data.auth_required !== false;
        if (data.authenticated) {
          isSessionAuthenticated = true;
          sessionKeyName = data.session_key_name || 'Active';
        } else {
          isSessionAuthenticated = false;
        }
        updateAuthStatusUI();
        if (isSessionAuthenticated || !authRequiredFlag) {
          connectLiveFeed();
          await fetchStats();
          if (activeTab !== 'overview') {
            refreshActiveTab();
          }
        } else if (!inMemoryApiKey) {
          disconnectLiveFeed();
        }
      } else {
        updateAuthStatusUI();
      }
    } catch {
      updateAuthStatusUI();
    }
  }

  function setLoginError(msg) {
    const errEl = document.getElementById('loginErrorText');
    if (!errEl) return;
    if (msg) {
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    } else {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  }

  function updateAuthStatusUI() {
    const apiKeyInput = document.getElementById('inputDashboardApiKey');
    const btnSubmit = document.getElementById('btnSubmitApiKey');
    const btnClaim = document.getElementById('btnLoginClaimKey');
    const loginPrompt = document.getElementById('loginPromptText');
    const sessionCluster = document.getElementById('authSessionCluster');
    const sessionBadge = document.getElementById('authSessionBadge');
    const sessionText = document.getElementById('authSessionText');

    const isAuthed = Boolean(isSessionAuthenticated || inMemoryApiKey || !authRequiredFlag);
    document.body.classList.remove('auth-checking');
    document.body.classList.toggle('auth-locked', !isAuthed);

    if (isBootstrapRequired) {
      if (sessionCluster) sessionCluster.classList.add('hidden');
      if (sessionBadge) sessionBadge.classList.add('hidden');
      if (loginPrompt) loginPrompt.textContent = 'No API keys exist yet. Claim the initial operator key to set up this Brain.';
      if (apiKeyInput) {
        apiKeyInput.classList.add('hidden');
        apiKeyInput.disabled = true;
      }
      if (btnSubmit) btnSubmit.classList.add('hidden');
      if (btnClaim) btnClaim.classList.remove('hidden');
    } else if (isAuthed) {
      setLoginError('');
      if (apiKeyInput) {
        apiKeyInput.value = '';
        apiKeyInput.disabled = false;
        apiKeyInput.classList.remove('hidden');
      }
      if (btnClaim) btnClaim.classList.add('hidden');
      if (btnSubmit) btnSubmit.classList.remove('hidden');
      if (sessionCluster) {
        sessionCluster.classList.toggle('hidden', !authRequiredFlag);
      }
      if (sessionBadge) {
        sessionBadge.classList.toggle('hidden', !authRequiredFlag);
      }
      if (sessionText) {
        sessionText.textContent = 'KEY: ' + (sessionKeyName || 'Active');
      }
    } else {
      if (sessionCluster) sessionCluster.classList.add('hidden');
      if (sessionBadge) sessionBadge.classList.add('hidden');
      if (loginPrompt) loginPrompt.textContent = 'Enter your operator API key to access the dashboard.';
      if (apiKeyInput) {
        apiKeyInput.classList.remove('hidden');
        apiKeyInput.disabled = false;
        apiKeyInput.placeholder = 'Paste API key...';
      }
      if (btnClaim) btnClaim.classList.add('hidden');
      if (btnSubmit) {
        btnSubmit.classList.remove('hidden');
        setButtonLabel(btnSubmit, 'Log In');
      }
    }
  }

  // DOM Helper: Safe Element Construction
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, val] of Object.entries(attrs)) {
        if (key === 'className' || key === 'class') {
          node.className = val;
        } else if (key === 'textContent') {
          node.textContent = val;
        } else if (key.startsWith('on') && typeof val === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), val);
        } else if (key === 'style' && typeof val === 'object') {
          Object.assign(node.style, val);
        } else if (val !== null && val !== undefined && val !== false) {
          node.setAttribute(key, val === true ? '' : String(val));
        }
      }
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        node.appendChild(document.createTextNode(String(child)));
      } else if (child instanceof Node) {
        node.appendChild(child);
      } else if (Array.isArray(child)) {
        for (const c of child) {
          if (c instanceof Node) node.appendChild(c);
          else if (typeof c === 'string' || typeof c === 'number') {
            node.appendChild(document.createTextNode(String(c)));
          }
        }
      }
    }
    return node;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SVG_ICON_DEFS = {
    check: [['path', { d: 'M20 6 9 17l-5-5' }]],
    alert: [
      ['path', { d: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z' }],
      ['path', { d: 'M12 9v4' }],
      ['path', { d: 'M12 17h.01' }]
    ],
    wrench: [['path', { d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z' }]],
    copy: [
      ['rect', { width: '14', height: '14', x: '8', y: '8', rx: '2', ry: '2' }],
      ['path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' }]
    ],
    search: [
      ['circle', { cx: '11', cy: '11', r: '8' }],
      ['path', { d: 'm21 21-4.3-4.3' }]
    ],
    folder: [['path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }]],
    edit: [
      ['path', { d: 'M12 20h9' }],
      ['path', { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' }]
    ],
    close: [
      ['path', { d: 'M18 6 6 18' }],
      ['path', { d: 'm6 6 12 12' }]
    ],
    refresh: [
      ['path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }],
      ['path', { d: 'M21 3v6h-6' }]
    ],
    download: [
      ['path', { d: 'M12 3v12' }],
      ['path', { d: 'm7 10 5 5 5-5' }],
      ['path', { d: 'M5 21h14' }]
    ],
    layers: [
      ['path', { d: 'm12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z' }],
      ['path', { d: 'm22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65' }],
      ['path', { d: 'm22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65' }]
    ],
    tag: [
      ['path', { d: 'M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42Z' }],
      ['circle', { cx: '7.5', cy: '7.5', r: '.5' }]
    ],
    clock: [
      ['circle', { cx: '12', cy: '12', r: '10' }],
      ['polyline', { points: '12 6 12 12 16 14' }]
    ],
    terminal: [
      ['polyline', { points: '4 17 10 11 4 5' }],
      ['line', { x1: '12', x2: '20', y1: '19', y2: '19' }]
    ],
    chevron: [['path', { d: 'm6 9 6 6 6-6' }]],
    plus: [
      ['path', { d: 'M5 12h14' }],
      ['path', { d: 'M12 5v14' }]
    ],
    trash: [
      ['path', { d: 'M3 6h18' }],
      ['path', { d: 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6' }],
      ['path', { d: 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2' }]
    ]
  };

  function createSvgIcon(name, className = 'icon-svg') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const shapes = SVG_ICON_DEFS[name] || SVG_ICON_DEFS.alert;
    for (const [tag, attrs] of shapes) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) {
        node.setAttribute(k, v);
      }
      svg.appendChild(node);
    }
    return svg;
  }

  // Safe Badge Helper
  function createBadge(text, variant = 'subtle', isMono = false, iconName = null) {
    const safeVariant = ['emerald', 'amber', 'rose', 'subtle'].includes(variant) ? variant : 'subtle';
    const iconEl = iconName ? createSvgIcon(iconName, 'icon-svg') : null;
    if (iconEl) {
      iconEl.style.width = '12px';
      iconEl.style.height = '12px';
    }
    const dotEl = (safeVariant !== 'subtle' && !iconName) ? el('span', { className: 'badge-dot' }) : null;
    return el('span', { className: 'badge badge-' + safeVariant + (isMono ? ' badge-mono' : '') },
      dotEl,
      iconEl,
      text
    );
  }

  function createMatchTierBadge(tier) {
    if (!tier) return null;
    const safeTier = ['exact', 'ancestor', 'child', 'global', 'unknown'].includes(tier) ? tier : 'exact';
    return el('span', {
      className: 'badge badge-mono tier-badge tier-' + safeTier,
      textContent: safeTier
    });
  }

  function createSafeExternalRefNode(rawRef) {
    if (typeof rawRef !== 'string') return null;
    const trimmed = rawRef.trim();
    if (!trimmed) return null;
    let isSafeHttp = false;
    if (/^https?:\\/\\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          isSafeHttp = true;
        }
      } catch {
        isSafeHttp = false;
      }
    }
    if (isSafeHttp) {
      return el('a', {
        href: trimmed,
        target: '_blank',
        rel: 'noopener noreferrer',
        className: 'external-ref-link',
        textContent: trimmed
      });
    }
    return el('span', { className: 'code-pill text-mono', textContent: trimmed });
  }

  function isActionOverdue(act) {
    if (!act || act.status === 'done' || act.status === 'dismissed') return false;
    if (typeof act.overdue === 'boolean') return act.overdue;
    if (!act.due_at) return false;
    const ms = Date.parse(act.due_at);
    return Number.isFinite(ms) && ms <= Date.now();
  }

  function openDueActionsView() {
    const dueChk = document.getElementById('shortActionsCheckDueOnly');
    if (dueChk) dueChk.checked = true;
    const statusSel = document.getElementById('shortActionsStatus');
    if (statusSel) statusSel.value = '';
    activeShortSubTab = 'actions';
    const buttons = document.querySelectorAll('#paneShortTerm button[data-short-subtab]');
    buttons.forEach((btn) => {
      const isSelected = btn.getAttribute('data-short-subtab') === 'actions';
      btn.className = isSelected ? 'btn btn-primary' : 'btn';
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });
    const sessBar = document.getElementById('shortSessionsFilterBar');
    const actBar = document.getElementById('shortActionsFilterBar');
    if (sessBar) sessBar.classList.add('hidden');
    if (actBar) actBar.classList.remove('hidden');
    switchTab('shortTerm');
  }

  // Always-Visible Provenance Line in Cool Pewter
  function createProvenanceLine(text) {
    const clockIcon = createSvgIcon('clock', 'icon-svg');
    clockIcon.style.width = '12px';
    clockIcon.style.height = '12px';
    return el('div', {
      className: 'provenance-line',
      style: { marginTop: '8px' }
    }, clockIcon, el('span', { textContent: text }));
  }

  // Skeleton Loader Builder (replaces text/spinner loading indicators)
  function createSkeletonLoader(kind = 'list', count = 3, label = 'Loading...') {
    const wrapper = el('div', { className: 'skeleton-loader', role: 'status', 'aria-live': 'polite' },
      el('span', { className: 'sr-only', textContent: label })
    );
    if (kind === 'kpi') {
      for (let i = 0; i < count; i++) {
        wrapper.appendChild(el('div', { className: 'skeleton skeleton-kpi kpi-card' }));
      }
      return wrapper;
    }
    for (let i = 0; i < count; i++) {
      wrapper.appendChild(
        el('div', { className: 'skeleton-card' },
          el('div', { className: 'skeleton skeleton-line', style: { width: '38%' } }),
          el('div', { className: 'skeleton skeleton-line', style: { width: '92%' } }),
          el('div', { className: 'skeleton skeleton-line', style: { width: '64%' } })
        )
      );
    }
    return wrapper;
  }

  // View Transition Wrapper (graceful fallback if unsupported)
  function runViewTransition(updateFn) {
    if (typeof document !== 'undefined' && typeof document.startViewTransition === 'function') {
      try {
        return document.startViewTransition(() => updateFn());
      } catch {
        updateFn();
        return null;
      }
    }
    updateFn();
    return null;
  }

  // Blurred Icon Swap Helper (filter: blur(4px) on outgoing icon)
  function setButtonLabel(buttonEl, label) {
    if (!buttonEl) return;
    const labelEl = buttonEl.querySelector('.btn-label');
    if (labelEl) {
      labelEl.textContent = label;
    } else {
      buttonEl.textContent = label;
    }
  }

  function swapIconWithBlur(buttonEl, nextLabel, nextIconName = null, durationMs = 180) {
    if (!buttonEl) return;
    if (buttonEl._iconSwapTimer) {
      clearTimeout(buttonEl._iconSwapTimer);
      buttonEl._iconSwapTimer = null;
    }
    const iconSlot = buttonEl.querySelector('.icon-swap-slot');
    const labelEl = buttonEl.querySelector('.btn-label') || (iconSlot ? null : buttonEl);
    if (iconSlot) {
      iconSlot.classList.remove('icon-swap-in');
      iconSlot.classList.add('icon-swap-out');
      iconSlot.style.filter = 'blur(4px)';
      buttonEl._iconSwapTimer = setTimeout(() => {
        buttonEl._iconSwapTimer = null;
        if (nextLabel !== null && nextLabel !== undefined && labelEl) {
          labelEl.textContent = nextLabel;
        }
        if (nextIconName) {
          iconSlot.replaceChildren(createSvgIcon(nextIconName));
        }
        iconSlot.style.filter = '';
        iconSlot.classList.remove('icon-swap-out');
        iconSlot.classList.add('icon-swap-in');
      }, durationMs);
    } else if (nextLabel !== null && nextLabel !== undefined && labelEl) {
      labelEl.textContent = nextLabel;
    }
  }

  // Toast & Undo Toast Notification System (replaces native alert/confirm)
  function showToast(message, variant = 'emerald', durationMs = 4500, options = {}) {
    const container = document.getElementById('toastContainer');
    if (!container) return null;

    let dismissed = false;
    let undone = false;
    const toast = el('div', { className: 'toast toast-' + variant });
    const toastIconName = variant === 'rose' ? 'close' : (variant === 'amber' ? 'alert' : 'check');
    const toastIcon = createSvgIcon(toastIconName);
    toastIcon.style.color = variant === 'rose'
      ? 'var(--accent-rose)'
      : (variant === 'amber' ? 'var(--accent-amber)' : 'var(--accent-emerald)');
    const textSpan = el('span', { textContent: message });
    const contentWrap = el('div', { className: 'toast-content' }, toastIcon, textSpan);
    const actionsWrap = el('div', { className: 'toast-actions' });

    const closeToast = () => {
      if (dismissed) return;
      dismissed = true;
      if (toast.parentElement) toast.remove();
    };

    if (typeof options.onUndo === 'function') {
      const undoBtn = el('button', {
        type: 'button',
        className: 'toast-undo-btn hit-slop',
        textContent: options.undoLabel || 'Undo',
        onClick: async () => {
          if (undone) return;
          undone = true;
          closeToast();
          await options.onUndo();
        }
      });
      actionsWrap.appendChild(undoBtn);
    }

    const closeIcon = createSvgIcon('close');
    closeIcon.style.width = '12px';
    closeIcon.style.height = '12px';
    const closeBtn = el('button', {
      type: 'button',
      className: 'toast-close-btn',
      title: 'Dismiss',
      'aria-label': 'Dismiss notification',
      onClick: closeToast
    }, closeIcon);
    actionsWrap.appendChild(closeBtn);

    toast.appendChild(contentWrap);
    toast.appendChild(actionsWrap);
    container.appendChild(toast);

    setTimeout(() => {
      if (!undone && typeof options.onCommit === 'function') {
        options.onCommit();
      }
      closeToast();
    }, durationMs);

    return toast;
  }

  function showUndoToast(message, onUndo, onCommit, durationMs = 5000) {
    return showToast(message, 'emerald', durationMs, {
      undoLabel: 'Undo',
      onUndo,
      onCommit
    });
  }

  // Swipe-to-Dismiss & Interruptible Animation Controller for Modal Sheets
  function attachSwipeToDismiss(dialog) {
    if (!dialog) return;
    let startY = 0;
    let currentY = 0;
    let startTime = 0;
    let dragging = false;
    let activeAnim = null;

    const onPointerDown = (e) => {
      const target = e.target;
      const isHandle = target && target.closest && (target.closest('.sheet-drag-handle') || target.closest('.modal-header'));
      if (!isHandle) return;
      if (target.closest('button')) return;

      // Interrupt any running spring-back animation mid-way
      if (typeof dialog.getAnimations === 'function') {
        dialog.getAnimations().forEach((anim) => anim.pause());
      }
      if (activeAnim && typeof activeAnim.pause === 'function') {
        activeAnim.pause();
      }

      const computed = window.getComputedStyle(dialog).transform;
      let offsetY = 0;
      if (computed && computed !== 'none') {
        const match = computed.match(/matrix\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\s*([^)]+)\)/);
        if (match && match[1]) offsetY = parseFloat(match[1]) || 0;
      }

      dragging = true;
      startY = e.clientY - offsetY;
      currentY = offsetY;
      startTime = performance.now();
      dialog.style.transition = 'none';
      if (dialog.setPointerCapture && e.pointerId !== undefined) {
        try { dialog.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
    };

    const onPointerMove = (e) => {
      if (!dragging) return;
      const dy = Math.max(0, e.clientY - startY);
      currentY = dy;
      dialog.style.transform = 'translateY(' + dy + 'px)';
      dialog.style.opacity = String(Math.max(0.25, 1 - dy / 360));
    };

    const onPointerUp = () => {
      if (!dragging) return;
      dragging = false;
      const elapsed = Math.max(1, performance.now() - startTime);
      const velocityY = currentY / elapsed;

      if (currentY > 110 || velocityY > 0.65) {
        if (typeof dialog.animate === 'function') {
          const outAnim = dialog.animate(
            [
              { transform: 'translateY(' + currentY + 'px)', opacity: dialog.style.opacity || '1' },
              { transform: 'translateY(100%)', opacity: '0' }
            ],
            { duration: 160, easing: 'ease-in', fill: 'forwards' }
          );
          outAnim.onfinish = () => closeModal();
        } else {
          closeModal();
        }
      } else if (typeof dialog.animate === 'function') {
        activeAnim = dialog.animate(
          [
            { transform: 'translateY(' + currentY + 'px)', opacity: dialog.style.opacity || '1' },
            { transform: 'translateY(0px)', opacity: '1' }
          ],
          { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' }
        );
        activeAnim.onfinish = () => {
          dialog.style.transform = '';
          dialog.style.opacity = '';
          activeAnim = null;
        };
      } else {
        dialog.style.transform = '';
        dialog.style.opacity = '';
      }
    };

    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointermove', onPointerMove);
    dialog.addEventListener('pointerup', onPointerUp);
    dialog.addEventListener('pointercancel', onPointerUp);
  }

  // Modal Dialog System (replaces native alert/confirm/prompt)
  let lastFocusedBeforeModal = null;
  let lastFocusedBeforeCommandMenu = null;

  function getFocusableElements(root) {
    if (!root) return [];
    const selector = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return Array.from(root.querySelectorAll(selector)).filter((node) => {
      if (node.classList && node.classList.contains('hidden')) return false;
      const style = window.getComputedStyle ? window.getComputedStyle(node) : null;
      return !style || (style.display !== 'none' && style.visibility !== 'hidden');
    });
  }

  function trapDialogFocus(e, root) {
    if (e.key !== 'Tab' || !root) return;
    const focusables = getFocusableElements(root);
    if (focusables.length === 0) {
      e.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first || !root.contains(document.activeElement)) {
        e.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last || !root.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  }

  function showModal(title, bodyNodes, footerButtons = []) {
    const container = document.getElementById('modalContainer');
    if (!container) return;

    if (!container.classList.contains('open')) {
      lastFocusedBeforeModal = document.activeElement;
    }

    const renderDialog = () => {
      container.replaceChildren();

      const dialog = el('div', { className: 'modal-dialog swipe-sheet', tabindex: '-1' });
      const dragHandle = el('div', { className: 'sheet-drag-handle', title: 'Drag down to dismiss' });

      // Header
      const header = el('div', { className: 'modal-header' },
        el('h3', { id: 'modalDialogTitle', className: 'modal-title', textContent: title }),
        el('button', {
          type: 'button',
          className: 'btn hit-slop',
          'aria-label': 'Close modal',
          style: { height: '32px', width: '32px', padding: '0' },
          onClick: closeModal
        }, createSvgIcon('close'))
      );

      // Body
      const body = el('div', { className: 'modal-body' });
      if (Array.isArray(bodyNodes)) {
        body.append(...bodyNodes);
      } else if (bodyNodes instanceof Node) {
        body.appendChild(bodyNodes);
      }

      // Footer
      const footer = el('div', { className: 'modal-footer' });
      const defaultCancel = el('button', { type: 'button', className: 'btn', onClick: closeModal }, 'Cancel');
      footer.appendChild(defaultCancel);

      for (const btnDef of footerButtons) {
        const btn = el('button', {
          type: 'button',
          className: 'btn ' + (btnDef.variant ? 'btn-' + btnDef.variant : 'btn-primary'),
          textContent: btnDef.label,
          onClick: async (e) => {
            if (btnDef.onClick) {
              await btnDef.onClick(e, closeModal);
            }
          }
        });
        footer.appendChild(btn);
      }

      dialog.appendChild(dragHandle);
      dialog.appendChild(header);
      dialog.appendChild(body);
      dialog.appendChild(footer);

      attachSwipeToDismiss(dialog);

      container.appendChild(dialog);
      container.classList.add('open');
      container.setAttribute('aria-labelledby', 'modalDialogTitle');
      container.removeAttribute('aria-hidden');
      container.style.display = 'flex';

      const firstInput = body.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled])');
      const focusTarget = firstInput || getFocusableElements(dialog)[0] || dialog;
      if (focusTarget && typeof focusTarget.focus === 'function') {
        focusTarget.focus();
      }
    };

    runViewTransition(renderDialog);
  }

  function closeModal() {
    const container = document.getElementById('modalContainer');
    if (container) {
      container.classList.remove('open');
      container.setAttribute('aria-hidden', 'true');
      container.removeAttribute('aria-labelledby');
      container.style.display = 'none';
      container.replaceChildren();
    }
    const toRestore = lastFocusedBeforeModal;
    lastFocusedBeforeModal = null;
    if (toRestore && document.contains(toRestore) && typeof toRestore.focus === 'function') {
      toRestore.focus();
    }
  }

  // Format Unix Timestamp or ISO/SQLite Datetime String
  function formatTimestamp(ts) {
    if (ts === null || ts === undefined || ts === '') return 'never';
    let d;
    if (typeof ts === 'number') {
      d = new Date(ts * 1000);
    } else if (typeof ts === 'string') {
      const trimmed = ts.trim();
      if (!trimmed) return 'never';
      if (/^\\d+(\\.\\d+)?$/.test(trimmed)) {
        d = new Date(Number(trimmed) * 1000);
      } else if (/^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}/.test(trimmed)) {
        const normalized = trimmed.replace(' ', 'T');
        d = new Date(/[zZ]|[+-]\\d{2}:?\\d{2}$/.test(normalized) ? normalized : normalized + 'Z');
      } else {
        d = new Date(trimmed);
      }
    } else {
      return String(ts);
    }
    if (Number.isNaN(d.getTime())) return String(ts);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  }

  function formatShortId(id) {
    if (!id) return '';
    const s = String(id);
    return s.length > 18 ? (s.slice(0, 8) + '…' + s.slice(-4)) : s;
  }

  // Pre-rendering (Prefetch likely next tabs on pointerenter/focus or idle)
  async function prerenderTab(tabKey) {
    if (!tabKey || tabKey === 'overview' || tabKey === 'search' || tabKey === 'conformance') return;
    if (!isSessionAuthenticated && !inMemoryApiKey) return;
    if (prerenderInFlight.has(tabKey)) return;
    prerenderInFlight.add(tabKey);
    try {
      if (tabKey === 'notes' && !swrCache.notes.has('default')) {
        const resp = await apiFetch('/notes?limit=50');
        if (resp.ok) {
          swrCache.notes.set('default', await resp.json());
        }
      } else if (tabKey === 'shortTerm' && !swrCache.sessions.has('default')) {
        const resp = await apiFetch('/sessions?limit=50');
        if (resp.ok) {
          const data = await resp.json();
          swrCache.sessions.set('default', Array.isArray(data.sessions) ? data.sessions : []);
        }
      } else if (tabKey === 'trajectories' && !swrCache.trajectories) {
        const resp = await apiFetch('/trajectories?limit=50');
        if (resp.ok) {
          swrCache.trajectories = await resp.json();
        }
      } else if (tabKey === 'graph' && !swrCache.graph.has('default')) {
        const resp = await apiFetch('/dashboard/api/graph?limit=80');
        if (resp.ok) {
          swrCache.graph.set('default', await resp.json());
        }
      }
    } catch {
      // ignore pre-render network failures
    } finally {
      prerenderInFlight.delete(tabKey);
    }
  }

  // Tab Navigation Handling
  function getTabFromHash() {
    const hash = window.location.hash || '';
    if (!hash.startsWith('#tab-')) return null;
    const candidate = hash.slice('#tab-'.length);
    const validTabs = ['overview', 'notes', 'shortTerm', 'trajectories', 'graph', 'search', 'conformance'];
    return validTabs.includes(candidate) ? candidate : null;
  }

  function initTabs() {
    const tabButtons = Array.from(document.querySelectorAll('.nav-tab-btn'));
    window.addEventListener('hashchange', () => {
      const targetTab = getTabFromHash();
      if (targetTab && targetTab !== activeTab) {
        switchTab(targetTab, false);
      }
    });
    tabButtons.forEach((btn, idx) => {
      btn.addEventListener('click', () => {
        const tabKey = btn.getAttribute('data-tab');
        if (!tabKey) return;
        switchTab(tabKey);
      });
      btn.addEventListener('keydown', (e) => {
        let nextIdx = -1;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabButtons.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = tabButtons.length - 1;
        if (nextIdx >= 0) {
          e.preventDefault();
          const targetBtn = tabButtons[nextIdx];
          const tabKey = targetBtn && targetBtn.getAttribute('data-tab');
          if (targetBtn && tabKey) {
            switchTab(tabKey);
            targetBtn.focus();
          }
        }
      });
      btn.addEventListener('pointerenter', () => {
        const tabKey = btn.getAttribute('data-tab');
        if (tabKey) prerenderTab(tabKey);
      });
      btn.addEventListener('focus', () => {
        const tabKey = btn.getAttribute('data-tab');
        if (tabKey) prerenderTab(tabKey);
      });
    });

    const subTabButtons = document.querySelectorAll('#paneTrajectories button[data-subtab]');
    subTabButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const subTabKey = btn.getAttribute('data-subtab');
        if (!subTabKey) return;
        switchSubTab(subTabKey);
      });
    });

    const shortSubTabButtons = document.querySelectorAll('#paneShortTerm button[data-short-subtab]');
    shortSubTabButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const subTabKey = btn.getAttribute('data-short-subtab');
        if (!subTabKey) return;
        switchShortSubTab(subTabKey);
      });
    });

    const btnScopeRepair = document.getElementById('btnScopeGoRepair');
    if (btnScopeRepair) {
      btnScopeRepair.addEventListener('click', () => {
        switchTab('notes');
        activeNotesCategory = 'unknown';
        updateNotesCategoryPills();
        const filterSelect = document.getElementById('notesFilterScope');
        if (filterSelect) filterSelect.value = 'unknown';
        applyNotesFilter();
      });
    }

    const btnShowRepairQueue = document.getElementById('btnShowRepairQueue');
    if (btnShowRepairQueue) {
      btnShowRepairQueue.addEventListener('click', () => {
        activeNotesCategory = 'unknown';
        updateNotesCategoryPills();
        const filterSelect = document.getElementById('notesFilterScope');
        if (filterSelect) filterSelect.value = 'unknown';
        applyNotesFilter();
      });
    }
  }

  function switchTab(tabKey, pushHistory = true) {
    const targetHash = '#tab-' + tabKey;
    if (pushHistory) {
      if (tabHistoryStack[tabHistoryStack.length - 1] !== tabKey) {
        tabHistoryStack.push(tabKey);
        if (tabHistoryStack.length > 20) tabHistoryStack.shift();
      }
      if (
        window.location.hash !== targetHash &&
        window.history &&
        typeof window.history.pushState === 'function'
      ) {
        try {
          window.history.pushState({ tab: tabKey }, '', targetHash);
        } catch {
          // ignore
        }
      }
    } else if (tabHistoryStack[tabHistoryStack.length - 1] !== tabKey) {
      tabHistoryStack.push(tabKey);
      if (tabHistoryStack.length > 20) tabHistoryStack.shift();
    }

    activeTab = tabKey;
    const applyTabDom = () => {
      document.querySelectorAll('.nav-tab-btn').forEach((btn) => {
        const isTarget = btn.getAttribute('data-tab') === tabKey;
        btn.classList.toggle('active', isTarget);
        btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
        if (isTarget) {
          btn.setAttribute('aria-current', 'page');
        } else {
          btn.removeAttribute('aria-current');
        }
      });

      document.querySelectorAll('.tab-pane').forEach((pane) => {
        pane.classList.remove('active');
      });

      const targetPane = document.getElementById('pane' + tabKey.charAt(0).toUpperCase() + tabKey.slice(1));
      if (targetPane) {
        targetPane.classList.add('active');
      }
    };

    runViewTransition(applyTabDom);

    if (tabKey === 'notes') {
      renderNotesTab();
    } else if (tabKey === 'shortTerm') {
      renderShortTermSubView();
    } else if (tabKey === 'trajectories') {
      renderTrajectoriesSubView();
    } else if (tabKey === 'graph') {
      loadGraph();
    } else if (tabKey === 'conformance') {
      renderFailurePatternsTable();
      renderDeadLettersSection();
      loadEmbedQueueInspector();
      loadBackupsList();
    }
  }

  function refreshActiveTab() {
    if (activeTab === 'notes') {
      renderNotesTab();
    } else if (activeTab === 'shortTerm') {
      renderShortTermSubView();
    } else if (activeTab === 'trajectories') {
      renderTrajectoriesSubView();
    } else if (activeTab === 'graph') {
      loadGraph();
    } else if (activeTab === 'conformance') {
      renderFailurePatternsTable();
      renderDeadLettersSection();
      loadEmbedQueueInspector();
      loadBackupsList();
    }
  }

  function switchSubTab(subTabKey, highlightId = null) {
    activeSubTab = subTabKey;
    const subTabButtons = document.querySelectorAll('#paneTrajectories button[data-subtab]');
    subTabButtons.forEach((btn) => {
      const isSelected = btn.getAttribute('data-subtab') === subTabKey;
      btn.className = isSelected ? 'btn btn-primary' : 'btn';
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });
    renderTrajectoriesSubView(highlightId);
  }

  // Fetch Full Dashboard Stats Snapshot (Stale-While-Revalidate)
  let isFetchingStats = false;
  async function fetchStats() {
    if (isFetchingStats) return;
    isFetchingStats = true;

    const kpiGrid = document.getElementById('overviewKpiGrid');
    if (swrCache.stats) {
      statsData = swrCache.stats;
      renderHeaderAndOverview(true);
    } else if (kpiGrid && kpiGrid.children.length === 0) {
      kpiGrid.replaceChildren(
        el('div', { className: 'skeleton skeleton-kpi' })
      );
    }

    try {
      const resp = await apiFetch('/dashboard/api/stats');
      if (resp.status === 401) {
        isSessionAuthenticated = false;
        updateAuthStatusUI();
        if (kpiGrid && !swrCache.stats) {
          kpiGrid.replaceChildren(
            el('div', { className: 'health-score-header' },
              el('h2', { className: 'card-title overview-panel-kicker' }, 'BRAIN HEALTH')
            ),
            el('div', { className: 'live-feed-empty' }, 'Log in with your API key in the main bar to load Brain Health and store telemetry.')
          );
        }
        showToast('Authentication required: Enter Bearer API key in the top header.', 'amber', 8000);
        const apiKeyInput = document.getElementById('inputDashboardApiKey');
        if (apiKeyInput) {
          apiKeyInput.focus();
        }
        return;
      }
      if (!resp.ok) {
        throw new Error('Stats request failed: ' + resp.status + ' ' + resp.statusText);
      }
      statsData = await resp.json();
      swrCache.stats = statsData;
      syncKnownProjects();
      syncTaskTypes();
      renderHeaderAndOverview(false);
      if (activeTab === 'conformance') {
        renderFailurePatternsTable();
        renderDeadLettersSection();
      }
    } catch (err) {
      if (swrCache.stats) renderHeaderAndOverview(false);
      showToast('Error fetching dashboard stats: ' + err.message, 'rose');
    } finally {
      isFetchingStats = false;
    }
  }

  function renderOnboardingChecklist() {
    const container = document.getElementById('onboardingChecklistContainer');
    if (!container) return;

    const authStatus = {
      bootstrap_required: isBootstrapRequired,
      auth_required: authRequiredFlag
    };
    const state = computeOnboardingState(authStatus, statsData, onboardingDismissed);

    if (!state.visible) {
      container.classList.add('hidden');
      container.replaceChildren();
      return;
    }

    const createCopyCmdRow = (cmdText, label) => {
      const btnCopy = el('button', {
        type: 'button',
        className: 'btn onboarding-copy-btn',
        title: 'Copy ' + label
      }, el('span', { className: 'btn-label' }, 'Copy'));
      btnCopy.addEventListener('click', async () => {
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(cmdText);
            setButtonLabel(btnCopy, 'Copied');
            showToast('Copied command: ' + cmdText, 'emerald', 2500);
            setTimeout(() => setButtonLabel(btnCopy, 'Copy'), 1800);
          } else {
            showToast('Clipboard unavailable. Copy manually: ' + cmdText, 'amber', 4000);
          }
        } catch {
          showToast('Copy failed. Copy manually: ' + cmdText, 'amber', 4000);
        }
      });
      return el('div', { className: 'onboarding-cmd-row' },
        el('code', { className: 'onboarding-cmd-code', textContent: cmdText }),
        btnCopy
      );
    };

    const step1Done = state.steps.apiKey.done;
    const step1Actions = [];
    if (state.steps.apiKey.showClaimCta) {
      const btnClaim = el('button', {
        id: 'btnOnboardingClaimKey',
        type: 'button',
        className: 'btn btn-primary onboarding-action-btn',
        title: 'Claim initial operator API key'
      }, el('span', { className: 'btn-label' }, 'Claim First API Key'));
      btnClaim.addEventListener('click', () => runGenerateApiKey());
      step1Actions.push(btnClaim);
    }

    const step2Done = state.steps.firstMemory.done;

    const btnSearchCta = el('button', {
      id: 'btnOnboardingTrySearch',
      type: 'button',
      className: 'btn onboarding-action-btn',
      title: 'Open Search & Inject workbench'
    }, el('span', { className: 'btn-label' }, 'Open Search & Inject'));
    btnSearchCta.addEventListener('click', () => switchTab('search'));

    const btnDismiss = el('button', {
      id: 'btnOnboardingDismiss',
      type: 'button',
      className: 'btn onboarding-dismiss-btn',
      title: 'Hide checklist for this browser session'
    }, el('span', { className: 'btn-label' }, 'Dismiss'));
    btnDismiss.addEventListener('click', () => {
      onboardingDismissed = true;
      renderOnboardingChecklist();
    });

    const card = el('section', {
      className: 'card onboarding-card',
      'aria-labelledby': 'onboardingHeading'
    },
      el('div', { className: 'card-header onboarding-header' },
        el('div', {},
          el('h2', { id: 'onboardingHeading', className: 'card-title onboarding-title' }, 'First-run setup'),
          el('div', { className: 'card-subtitle' },
            'Complete these steps to verify your store and capture your first memory. Dismissal applies to this browser session only.'
          )
        ),
        el('div', { className: 'onboarding-header-actions' },
          createBadge('FRESH STORE', 'amber', true),
          btnDismiss
        )
      ),
      el('ol', { className: 'onboarding-steps' },
        el('li', { className: 'onboarding-step' + (step1Done ? ' is-done' : '') },
          el('div', { className: 'onboarding-step-head' },
            el('span', { className: 'onboarding-step-index', 'aria-hidden': 'true' }, step1Done ? '✓' : '1'),
            el('span', { className: 'onboarding-step-title' }, 'Claim or verify API key'),
            createBadge(step1Done ? 'DONE' : 'PENDING', step1Done ? 'emerald' : 'amber', true)
          ),
          el('p', { className: 'onboarding-step-desc' },
            step1Done
              ? 'An active API key is configured. Keys are never displayed here.'
              : state.steps.apiKey.showClaimCta
                ? 'No active API key exists yet. Claim the initial operator key to protect this instance.'
                : 'No active API key is registered yet. Sign in or create a key from your CLI before connecting agents.'
          ),
          step1Actions.length > 0 ? el('div', { className: 'onboarding-step-actions' }, ...step1Actions) : null
        ),
        el('li', { className: 'onboarding-step' + (step2Done ? ' is-done' : '') },
          el('div', { className: 'onboarding-step-head' },
            el('span', { className: 'onboarding-step-index', 'aria-hidden': 'true' }, step2Done ? '✓' : '2'),
            el('span', { className: 'onboarding-step-title' }, 'Connect an agent or store your first memory'),
            createBadge(step2Done ? 'DONE' : 'WAITING', step2Done ? 'emerald' : 'subtle', true)
          ),
          el('p', { className: 'onboarding-step-desc' },
            'Connect Antigravity, Claude Code, or Cursor with the CLI below. Saving a note via MCP brain_save (or a capture hook) completes this step, even if BRAIN_CAPTURE=0 is set.'
          ),
          el('div', { className: 'onboarding-cmd-list' },
            createCopyCmdRow('neuralbrain install-agent', 'install-agent command'),
            createCopyCmdRow('neuralbrain install-agent --check', 'agent check command')
          )
        ),
        el('li', { className: 'onboarding-step' },
          el('div', { className: 'onboarding-step-head' },
            el('span', { className: 'onboarding-step-index', 'aria-hidden': 'true' }, '3'),
            el('span', { className: 'onboarding-step-title' }, 'Run a test search'),
            createBadge('OPTIONAL', 'subtle', true)
          ),
          el('p', { className: 'onboarding-step-desc' },
            'Inspect hybrid dense + BM25 retrieval and /inject payloads in the Search & Inject tab.'
          ),
          el('div', { className: 'onboarding-step-actions' }, btnSearchCta)
        )
      )
    );

    container.classList.remove('hidden');
    container.replaceChildren(card);
  }

  // Render Header & Tab 1 Overview (supports SWR 'updating' label)
  function renderHeaderAndOverview(isStaleRevalidating = false) {
    renderOnboardingChecklist();
    if (!statsData) return;

    const health = statsData.health || {};
    const counts = statsData.counts || {};
    const storeMeta = health.store_meta || {};

    // 1. Header Badges
    const versionBadge = document.getElementById('versionBadge');
    if (versionBadge && typeof health.version === 'string' && health.version) {
      versionBadge.textContent = 'v' + health.version;
    }

    const healthBadge = document.getElementById('healthBadge');
    const healthText = document.getElementById('healthText');
    if (healthBadge && healthText) {
      if (health.status === 'ok') {
        healthBadge.className = 'badge badge-emerald';
        healthText.textContent = isStaleRevalidating ? 'HEALTH: OK (updating)' : 'HEALTH: OK';
      } else {
        healthBadge.className = 'badge badge-rose';
        healthText.textContent = isStaleRevalidating ? 'HEALTH: DEGRADED (updating)' : 'HEALTH: DEGRADED';
      }
    }

    const storeMetaBadge = document.getElementById('storeMetaBadge');
    const storeMetaText = document.getElementById('storeMetaText');
    if (storeMetaBadge && storeMetaText) {
      const tier = storeMeta.embed_tier || 'none';
      const dim = storeMeta.embed_dim || 0;
      const modelId = storeMeta.embed_model_id || 'none';
      storeMetaText.textContent = 'STORE: ' + tier + ' (' + dim + 'd: ' + modelId + ')';
      if (storeMeta.match === false) {
        storeMetaBadge.className = 'badge badge-rose badge-mono';
      } else {
        storeMetaBadge.className = 'badge badge-subtle badge-mono';
      }
    }

    const qdrantBadge = document.getElementById('qdrantBadge');
    const qdrantText = document.getElementById('qdrantText');
    if (qdrantBadge && qdrantText) {
      const qStatus = health.qdrant || 'offline';
      qdrantText.textContent = 'QDRANT: ' + qStatus.toUpperCase();
      qdrantBadge.className = qStatus === 'ok' ? 'badge badge-emerald badge-mono' : 'badge badge-amber badge-mono';
      qdrantBadge.title = qStatus === 'ok'
        ? 'Qdrant vector index is connected on port 6333'
        : 'Qdrant is offline (BM25 + SQL search active). For vector search, run: docker compose up -d qdrant';
    }

    // 1b. Re-embed Status Badge & Auto-resume Polling
    const reembedStatus = health.reembed_status || null;
    updateReembedUI(reembedStatus);
    if (reembedStatus && reembedStatus.status === 'running' && !isReembedding) {
      pollReembedProgress();
    }

    // 2. Loud Mismatch Warning Banner
    const mismatchBanner = document.getElementById('mismatchBanner');
    const mismatchReasonText = document.getElementById('mismatchReasonText');
    if (mismatchBanner && mismatchReasonText) {
      if (storeMeta.match === false) {
        mismatchBanner.classList.add('visible');
        mismatchBanner.style.display = 'flex';
        mismatchReasonText.textContent = storeMeta.mismatch_reason ||
          'Configured embedder differs from pinned store_meta. Vector search is disabled (SQL and BM25 remain active).';
      } else {
        mismatchBanner.classList.remove('visible');
        mismatchBanner.style.display = 'none';
      }
    }

    // 3. Tab Badge for Repair Queue & Calm Repair Button State
    const repairBadge = document.getElementById('repairQueueBadge');
    const unknownNotesCount = counts.notes ? counts.notes.unknown : 0;
    if (repairBadge) {
      repairBadge.textContent = String(unknownNotesCount);
      if (unknownNotesCount > 0) {
        repairBadge.classList.add('visible');
        repairBadge.style.display = 'inline-block';
      } else {
        repairBadge.classList.remove('visible');
        repairBadge.style.display = 'none';
      }
    }

    const btnScopeRepair = document.getElementById('btnScopeGoRepair');
    if (btnScopeRepair) {
      btnScopeRepair.className = unknownNotesCount > 0 ? 'btn btn-amber' : 'btn';
    }
    const btnShowRepairQueue = document.getElementById('btnShowRepairQueue');
    if (btnShowRepairQueue) {
      btnShowRepairQueue.className = unknownNotesCount > 0 ? 'btn btn-amber' : 'btn';
    }

    // 4. Brain Health Score & Compact Store Stats (Right 1/2 Column)
    const healthCard = document.getElementById('overviewKpiGrid');
    if (healthCard) {
      healthCard.replaceChildren();

      const typeDist = Array.isArray(statsData.type_distribution) ? statsData.type_distribution : [];
      const sumTypes = (types) => typeDist
        .filter((t) => types.includes(t.type))
        .reduce((acc, t) => acc + (Number(t.count) || 0), 0);

      const activeSessions = (statsData.sessions && typeof statsData.sessions.active === 'number')
        ? statsData.sessions.active
        : (counts.sessions && typeof counts.sessions.active === 'number')
          ? counts.sessions.active
          : (statsData.short_term && typeof statsData.short_term.active_sessions === 'number' ? statsData.short_term.active_sessions : 0);
      const readyActions = (statsData.actions && typeof statsData.actions.ready === 'number')
        ? statsData.actions.ready
        : (counts.actions && typeof counts.actions.ready === 'number')
          ? counts.actions.ready
          : (statsData.short_term && typeof statsData.short_term.ready_actions === 'number' ? statsData.short_term.ready_actions : 0);
      const memoriesCount = (counts.notes && typeof counts.notes.memories === 'number')
        ? counts.notes.memories
        : (statsData.long_term && typeof statsData.long_term.memories === 'number'
          ? statsData.long_term.memories
          : sumTypes(['fact', 'architecture', 'pattern', 'workflow', 'preference']));
      const lessonsCount = (counts.notes && typeof counts.notes.lessons === 'number')
        ? counts.notes.lessons
        : (statsData.long_term && typeof statsData.long_term.lessons === 'number'
          ? statsData.long_term.lessons
          : sumTypes(['lesson', 'bug']));
      const notesTotal = counts.notes ? counts.notes.total : (memoriesCount + lessonsCount);
      const notesUnknown = counts.notes ? counts.notes.unknown : 0;
      const trajTotal = counts.trajectories ? counts.trajectories.total : 0;
      const obsTotal = counts.observations ? counts.observations.total : 0;
      const sumTotal = counts.summaries ? counts.summaries.total : 0;
      const fpCount = counts.failure_patterns || 0;
      const eqPending = health.embed_queue_pending || 0;
      const eqStats = health.embed_queue_stats || {};
      const consolidation = health.consolidation || {};
      const unconsolidatedSessions = consolidation.unconsolidated_sessions || 0;
      const unconsolidatedObs = consolidation.unconsolidated_observations || 0;
      const eqFailed = eqStats.failed || 0;
      const dlCount = counts.dead_letters || 0;
      // Rejected summaries whose session was later summarized no longer need attention
      const dlUnresolved = typeof counts.dead_letters_unresolved === 'number'
        ? counts.dead_letters_unresolved
        : dlCount;
      const entitiesCount = typeof statsData.entities_count === 'number' ? statsData.entities_count : 0;
      const dueActionsCount = typeof statsData.due_actions_count === 'number' ? statsData.due_actions_count : 0;
      const spoolPending = statsData.spool && typeof statsData.spool.pending_entries === 'number' ? statsData.spool.pending_entries : 0;

      const openEmbedQueueView = () => {
        switchTab('conformance');
        loadEmbedQueueInspector();
        requestAnimationFrame(() => {
          const card = document.getElementById('embedQueueCard');
          if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      };

      const openDeadLettersView = () => {
        switchTab('conformance');
        requestAnimationFrame(() => {
          const card = document.getElementById('deadLettersCard');
          if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      };

      const openRepairQueueView = () => {
        switchTab('notes');
        const btnRepair = document.getElementById('btnShowRepairQueue');
        if (btnRepair) btnRepair.click();
      };

      const openConsolidationModal = () => {
        const autoCfg = consolidation.auto_consolidate || {};
        const autoStatusText = autoCfg.enabled
          ? 'Enabled' + (autoCfg.provider ? ' (' + autoCfg.provider + ')' : '')
          : 'Disabled';

        const summaryText = unconsolidatedSessions > 0
          ? unconsolidatedSessions +
            ' unconsolidated ' +
            (unconsolidatedSessions === 1 ? 'session' : 'sessions') +
            ' (' +
            unconsolidatedObs +
            ' observations) are waiting to be consolidated into verified summaries.'
          : 'All sessions are currently consolidated (0 pending).';

        const bodyNodes = [
          el('p', { className: 'modal-note', style: { marginBottom: '12px' } }, summaryText),
          el(
            'div',
            { className: 'card', style: { padding: '12px', marginBottom: '12px' } },
            el('div', { style: { fontWeight: '600', marginBottom: '6px' } }, '1. Ask your agent to consolidate'),
            el(
              'p',
              { className: 'modal-note', style: { margin: '0 0 8px 0' } },
              'Open a new chat with your coding agent and ask:'
            ),
            el(
              'code',
              { className: 'badge badge-subtle badge-mono', style: { display: 'block', padding: '8px 10px', whiteSpace: 'normal' } },
              'Consolidate the brain observations for this project.'
            )
          ),
          el(
            'div',
            { className: 'card', style: { padding: '12px' } },
            el(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' } },
              el('span', { style: { fontWeight: '600' } }, '2. Or enable Auto-Consolidate in .env'),
              el(
                'span',
                { className: 'badge ' + (autoCfg.enabled ? 'badge-emerald' : 'badge-subtle') },
                'Auto: ' + autoStatusText
              )
            ),
            el(
              'p',
              { className: 'modal-note', style: { margin: '0 0 8px 0' } },
              'Set BRAIN_AUTO_CONSOLIDATE=1 and BRAIN_AUTO_CONSOLIDATE_PROVIDER=vendor|remote|claude|gemini|codex in your .env file. For host CLIs with Docker, run "neuralbrain consolidate --if-enabled" on the host.'
            )
          )
        ];

        showModal('Pending Consolidation', bodyNodes, [
          {
            label: 'View Summaries',
            variant: 'primary',
            onClick: (_e, close) => {
              close();
              switchTab('trajectories');
            }
          }
        ]);
      };

      // Compute transparent Brain Health Score (0-100) from real telemetry
      let score = 100;
      const factors = [];

      if (storeMeta && storeMeta.match === false) {
        score -= 35;
        factors.push({
          label: 'Store meta mismatch (vector search paused)',
          delta: '-35',
          tone: 'rose',
          onClick: null
        });
      }
      if (storeMeta && storeMeta.embed_tier !== 'none' && health.qdrant !== 'ok') {
        score -= 25;
        factors.push({
          label: 'Qdrant vector index unreachable',
          delta: '-25',
          tone: 'rose',
          onClick: () => switchTab('conformance')
        });
      }
      if (eqFailed > 0) {
        score -= 15;
        factors.push({
          label: eqFailed + ' failed embed queue ' + (eqFailed === 1 ? 'item' : 'items'),
          delta: '-15',
          tone: 'rose',
          onClick: openEmbedQueueView
        });
      } else if (eqPending > 0) {
        const penalty = eqPending > 50 ? 10 : 5;
        score -= penalty;
        factors.push({
          label: eqPending + ' pending embed queue ' + (eqPending === 1 ? 'item' : 'items'),
          delta: '-' + penalty,
          tone: 'amber',
          onClick: openEmbedQueueView
        });
      }
      if (dlUnresolved > 0) {
        const penalty = dlUnresolved > 10 ? 12 : 8;
        score -= penalty;
        factors.push({
          label: dlUnresolved + ' unresolved dead ' + (dlUnresolved === 1 ? 'letter' : 'letters'),
          delta: '-' + penalty,
          tone: 'rose',
          onClick: openDeadLettersView
        });
      }
      if (notesUnknown > 0) {
        const penalty = notesUnknown > 10 ? 10 : 5;
        score -= penalty;
        factors.push({
          label: notesUnknown + ' unknown-scope ' + (notesUnknown === 1 ? 'note' : 'notes') + ' to repair',
          delta: '-' + penalty,
          tone: 'amber',
          onClick: openRepairQueueView
        });
      }
      if (dueActionsCount > 0) {
        score -= 5;
        factors.push({
          label: dueActionsCount + ' due / overdue ' + (dueActionsCount === 1 ? 'action' : 'actions'),
          delta: '-5',
          tone: 'amber',
          onClick: openDueActionsView
        });
      }
      if (spoolPending > 0) {
        score -= 5;
        factors.push({
          label: spoolPending + ' client spool entries buffered',
          delta: '-5',
          tone: 'amber',
          onClick: null
        });
      }
      if (fpCount > 0) {
        score -= 4;
        factors.push({
          label: fpCount + ' recurring failure ' + (fpCount === 1 ? 'pattern' : 'patterns'),
          delta: '-4',
          tone: 'amber',
          onClick: () => switchTab('conformance')
        });
      }
      if (unconsolidatedSessions >= 3 || unconsolidatedObs >= 50) {
        score -= 3;
        factors.push({
          label:
            unconsolidatedSessions +
            ' unconsolidated ' +
            (unconsolidatedSessions === 1 ? 'session' : 'sessions') +
            ' (' +
            unconsolidatedObs +
            ' obs)',
          delta: '-3',
          tone: 'amber',
          onClick: openConsolidationModal
        });
      }

      score = Math.max(0, Math.min(100, score));
      const healthTone = score >= 85 ? 'emerald' : score >= 60 ? 'amber' : 'rose';
      const healthLabel = score >= 85 ? 'Healthy' : score >= 60 ? 'Attention' : 'Degraded';
      const healthSub = factors.length === 0
        ? 'All checks nominal'
        : factors.length + ' active ' + (factors.length === 1 ? 'factor' : 'factors');

      // Header
      healthCard.appendChild(
        el(
          'div',
          { className: 'health-score-header' },
          el('h2', { className: 'card-title overview-panel-kicker' }, 'BRAIN HEALTH'),
          el(
            'span',
            { className: 'badge badge-subtle badge-mono' },
            isStaleRevalidating ? 'updating...' : (storeMeta && storeMeta.embed_tier ? storeMeta.embed_tier : 'store')
          )
        )
      );

      // Circular SVG Gauge + Factors
      const svgNs = 'http://www.w3.org/2000/svg';
      const radius = 42;
      const circumference = 2 * Math.PI * radius;
      const dashOffset = circumference * (1 - score / 100);

      const ringSvg = document.createElementNS(svgNs, 'svg');
      ringSvg.setAttribute('class', 'health-ring-svg');
      ringSvg.setAttribute('viewBox', '0 0 100 100');
      ringSvg.setAttribute('aria-hidden', 'true');

      const trackCircle = document.createElementNS(svgNs, 'circle');
      trackCircle.setAttribute('class', 'health-ring-track');
      trackCircle.setAttribute('cx', '50');
      trackCircle.setAttribute('cy', '50');
      trackCircle.setAttribute('r', String(radius));
      ringSvg.appendChild(trackCircle);

      const progCircle = document.createElementNS(svgNs, 'circle');
      progCircle.setAttribute('class', 'health-ring-progress health-ring-' + healthTone);
      progCircle.setAttribute('cx', '50');
      progCircle.setAttribute('cy', '50');
      progCircle.setAttribute('r', String(radius));
      progCircle.setAttribute('stroke-dasharray', circumference.toFixed(2));
      progCircle.setAttribute('stroke-dashoffset', dashOffset.toFixed(2));
      ringSvg.appendChild(progCircle);

      const ringWrap = el(
        'div',
        { className: 'health-ring-wrap', 'aria-label': 'Brain health score ' + score + ' out of 100' },
        ringSvg,
        el('span', { className: 'health-ring-value health-tone-' + healthTone }, String(score))
      );

      const factorsListEl = el('div', { className: 'health-factors-list' });
      const visibleFactors = factors.length > 0
        ? factors.slice(0, 3)
        : [
            { label: 'Store meta & embedder verified', delta: 'OK', tone: 'emerald', onClick: null },
            { label: 'Qdrant vector index online', delta: 'OK', tone: 'emerald', onClick: null },
            { label: '0 dead letters · 0 pending embeds', delta: 'OK', tone: 'emerald', onClick: null }
          ];

      for (const f of visibleFactors) {
        const row = el(
          'div',
          {
            className: 'health-factor-row' + (f.onClick ? ' is-clickable' : ''),
            ...(f.onClick ? { role: 'button', tabindex: '0' } : {})
          },
          el(
            'span',
            { className: 'health-factor-left' },
            el('span', { className: 'health-factor-dot health-factor-dot-' + f.tone }),
            el('span', { className: 'health-factor-text', title: f.label }, f.label)
          ),
          el('span', { className: 'health-factor-delta health-tone-' + f.tone }, f.delta)
        );
        if (f.onClick) {
          row.addEventListener('click', f.onClick);
          row.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              f.onClick();
            }
          });
        }
        factorsListEl.appendChild(row);
      }
      if (factors.length > 3) {
        factorsListEl.appendChild(
          el('div', { className: 'health-status-sub' }, '+' + (factors.length - 3) + ' more factors')
        );
      }

      const factorsCol = el(
        'div',
        { className: 'health-factors-col' },
        el(
          'div',
          { className: 'health-status-heading' },
          el('span', { className: 'health-status-label health-tone-' + healthTone }, healthLabel),
          el('span', { className: 'health-status-sub' }, healthSub)
        ),
        factorsListEl
      );

      healthCard.appendChild(el('div', { className: 'health-score-main' }, ringWrap, factorsCol));

      // Spectrum bar (Critical -> Healthy)
      const markerEl = el('div', { className: 'health-spectrum-marker' });
      markerEl.style.left = score + '%';
      healthCard.appendChild(
        el(
          'div',
          { className: 'health-spectrum-wrap' },
          el('div', { className: 'health-spectrum-track' }, markerEl),
          el(
            'div',
            { className: 'health-spectrum-labels' },
            el('span', { className: 'health-tone-rose' }, 'Critical'),
            el('span', { className: 'health-tone-emerald' }, 'Healthy')
          )
        )
      );

      // Compact Store Stats List
      healthCard.appendChild(el('hr', { className: 'health-stats-divider' }));
      const statsGrid = el('div', { className: 'health-stats-grid' });
      const statItems = [
        { label: 'Curated Notes', value: String(notesTotal), tone: '', onClick: () => switchTab('notes') },
        { label: 'Active Sessions', value: String(activeSessions), tone: activeSessions > 0 ? 'emerald' : '', onClick: () => switchTab('shortTerm') },
        { label: 'Next Actions', value: dueActionsCount > 0 ? readyActions + ' (' + dueActionsCount + ' due)' : String(readyActions), tone: dueActionsCount > 0 ? 'rose' : '', onClick: () => { switchTab('shortTerm'); } },
        { label: 'Observations', value: String(obsTotal), tone: '', onClick: () => switchTab('trajectories') },
        { label: 'Trajectories', value: String(trajTotal), tone: '', onClick: () => switchTab('trajectories') },
        { label: 'Summaries', value: String(sumTotal), tone: '', onClick: () => switchTab('trajectories') },
        { label: 'Graph Entities', value: String(entitiesCount), tone: '', onClick: () => switchTab('graph') },
        { label: 'Embed Queue', value: eqPending + ' pending', tone: eqFailed > 0 ? 'rose' : eqPending > 0 ? 'amber' : '', onClick: openEmbedQueueView },
        {
          label: 'Pending Consolidation',
          value:
            unconsolidatedSessions > 0
              ? unconsolidatedSessions + ' sess · ' + unconsolidatedObs + ' obs'
              : '0 pending',
          tone: unconsolidatedSessions >= 3 || unconsolidatedObs >= 50 ? 'amber' : '',
          onClick: openConsolidationModal
        },
        { label: 'Failure Patterns', value: String(fpCount), tone: fpCount > 0 ? 'amber' : '', onClick: () => switchTab('conformance') },
        { label: 'Dead Letters', value: dlCount > dlUnresolved ? dlUnresolved + ' open · ' + dlCount + ' total' : String(dlCount), tone: dlUnresolved > 0 ? 'rose' : '', onClick: openDeadLettersView }
      ];
      for (const item of statItems) {
        const valClass = 'health-stat-value' + (item.tone ? ' health-stat-value-' + item.tone : '');
        const btn = el(
          'button',
          { type: 'button', className: 'health-stat-row' },
          el('span', { className: 'health-stat-label' }, item.label),
          el('span', { className: valClass }, item.value)
        );
        btn.addEventListener('click', item.onClick);
        statsGrid.appendChild(btn);
      }
      healthCard.appendChild(statsGrid);
    }

    // 5. Scope Progress Bar (Rule 4 Telemetry)
    const progressBar = document.getElementById('scopeProgressBar');
    const legendProject = document.getElementById('legendCountProject');
    const legendGlobal = document.getElementById('legendCountGlobal');
    const legendUnknown = document.getElementById('legendCountUnknown');

    const pCount = counts.notes ? counts.notes.project : 0;
    const gCount = counts.notes ? counts.notes.global : 0;
    const uCount = counts.notes ? counts.notes.unknown : 0;
    const totalNotes = pCount + gCount + uCount;

    if (legendProject) legendProject.textContent = String(pCount);
    if (legendGlobal) legendGlobal.textContent = String(gCount);
    if (legendUnknown) legendUnknown.textContent = String(uCount);

    if (progressBar) {
      progressBar.replaceChildren();
      if (totalNotes > 0) {
        const pPct = ((pCount / totalNotes) * 100).toFixed(1);
        const gPct = ((gCount / totalNotes) * 100).toFixed(1);
        const uPct = ((uCount / totalNotes) * 100).toFixed(1);

        if (pCount > 0) {
          progressBar.appendChild(el('div', {
            className: 'scope-bar-segment scope-bar-project',
            style: { width: pPct + '%' },
            title: 'Project Scoped: ' + pCount + ' (' + pPct + '%)'
          }));
        }
        if (gCount > 0) {
          progressBar.appendChild(el('div', {
            className: 'scope-bar-segment scope-bar-global',
            style: { width: gPct + '%' },
            title: 'Global Scoped: ' + gCount + ' (' + gPct + '%)'
          }));
        }
        if (uCount > 0) {
          progressBar.appendChild(el('div', {
            className: 'scope-bar-segment scope-bar-unknown',
            style: { width: uPct + '%' },
            title: 'Unknown Scoped (Repair Queue): ' + uCount + ' (' + uPct + '%)'
          }));
        }
      }
    }

    // 6. Note Type Distribution
    const typeContainer = document.getElementById('typeDistributionContainer');
    if (typeContainer && statsData.type_distribution) {
      typeContainer.replaceChildren();
      const list = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });

      const maxCount = Math.max(...statsData.type_distribution.map((t) => t.count), 1);

      statsData.type_distribution.forEach((item) => {
        const pct = ((item.count / maxCount) * 100).toFixed(0);
        const row = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          el('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '14px' } },
            el('span', { style: { fontWeight: '600', textTransform: 'capitalize' } }, item.type),
            el('span', { className: 'code-pill' }, item.count + ' notes')
          ),
          el('div', { style: { height: '8px', background: 'var(--bg-subtle)', borderRadius: '4px', overflow: 'hidden' } },
            el('div', {
              style: {
                height: '100%',
                width: pct + '%',
                background: getTypeColor(item.type),
                borderRadius: '4px'
              }
            })
          )
        );
        list.appendChild(row);
      });
      typeContainer.appendChild(list);
    }

    // 7. Client Spool Telemetry
    const spoolContainer = document.getElementById('spoolStatsContainer');
    if (spoolContainer && statsData.spool) {
      spoolContainer.replaceChildren();
      const spool = statsData.spool;
      const kbSize = (spool.bytes / 1024).toFixed(1);
      const maxMb = (spool.maxBytes / (1024 * 1024)).toFixed(0);

      const grid = el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '16px' } },
        createSubMetricCard('Spool Records', String(spool.count), 'Pending flush'),
        createSubMetricCard('Buffer Size', kbSize + ' KB / ' + maxMb + ' MB', 'Max disk cap'),
        createSubMetricCard('Max Retention', spool.maxAgeHours + ' hours', 'Auto-prune window'),
        createSubMetricCard('Oldest Buffer Age', formatTimestamp(spool.oldestTimestamp), 'Spool epoch')
      );
      spoolContainer.appendChild(grid);
    }

    // 8. Discovered Projects Breakdown Table
    const projectsContainer = document.getElementById('projectsTableContainer');
    if (projectsContainer && statsData.projects) {
      projectsContainer.replaceChildren();
      const projectRoots = buildProjectTree(statsData.projects);
      const tbody = el('tbody', {});
      renderProjectsTableBody(tbody, projectRoots);
      const table = el('table', { className: 'data-table' },
        el('thead', {},
          el('tr', {},
            el('th', {}, 'Project Identifier'),
            el('th', {}, 'Notes'),
            el('th', {}, 'Trajectories'),
            el('th', {}, 'Observations'),
            el('th', {}, 'Entities'),
            el('th', {}, 'Total Records'),
            el('th', {}, 'Actions')
          )
        ),
        tbody
      );
      projectsContainer.appendChild(table);
    }
  }

  function buildProjectTree(projects) {
    const nodeMap = new Map();
    const ensureNode = (projectId) => {
      if (nodeMap.has(projectId)) return nodeMap.get(projectId);
      const node = {
        project_id: projectId,
        notes_count: 0,
        trajectories_count: 0,
        observations_count: 0,
        entities_count: 0,
        children: [],
        totalDirect: 0,
        totalWithChildren: 0
      };
      nodeMap.set(projectId, node);
      return node;
    };

    for (const proj of projects) {
      const pid = String(proj.project_id || '').trim();
      if (!pid) continue;
      const node = ensureNode(pid);
      node.notes_count = Number(proj.notes_count) || 0;
      node.trajectories_count = Number(proj.trajectories_count) || 0;
      node.observations_count = Number(proj.observations_count) || 0;
      node.entities_count = Number(proj.entities_count) || 0;
      node.totalDirect = node.notes_count + node.trajectories_count + node.observations_count + node.entities_count;
    }

    // Synthesize any missing ancestor parent nodes
    for (const pid of Array.from(nodeMap.keys())) {
      const segments = pid.split('/').filter(Boolean);
      for (let i = 1; i < segments.length; i++) {
        ensureNode(segments.slice(0, i).join('/'));
      }
    }

    const roots = [];
    for (const node of nodeMap.values()) {
      const segments = node.project_id.split('/').filter(Boolean);
      if (segments.length > 1) {
        const parent = nodeMap.get(segments.slice(0, -1).join('/'));
        if (parent) {
          parent.children.push(node);
          continue;
        }
      }
      roots.push(node);
    }

    const computeSubtreeTotals = (node) => {
      let sum = node.totalDirect;
      for (const child of node.children) {
        sum += computeSubtreeTotals(child);
      }
      node.totalWithChildren = sum;
      node.children.sort((a, b) => (b.totalWithChildren - a.totalWithChildren) || a.project_id.localeCompare(b.project_id));
      return sum;
    };

    for (const root of roots) {
      computeSubtreeTotals(root);
    }
    roots.sort((a, b) => (b.totalWithChildren - a.totalWithChildren) || a.project_id.localeCompare(b.project_id));
    return roots;
  }

  function renderProjectsTableBody(tbody, roots) {
    tbody.replaceChildren();

    const appendNodeRows = (node, depth) => {
      const segments = String(node.project_id || '').split('/').filter(Boolean);
      const hasChildren = node.children.length > 0;
      const isExpanded = hasChildren && expandedProjectIds.has(node.project_id);
      const projCellChildren = [];

      if (depth > 1) {
        projCellChildren.push(
          el('span', {
            className: 'project-hierarchy-indent',
            style: { marginLeft: ((depth - 2) * 12) + 'px' }
          })
        );
      }

      if (hasChildren) {
        projCellChildren.push(
          el('span', {
            className: 'project-expand-toggle' + (isExpanded ? ' is-expanded' : ''),
            'aria-hidden': 'true',
            textContent: isExpanded ? '▾' : '▸'
          })
        );
      }

      if (depth > 1) {
        projCellChildren.push(
          el('strong', { className: 'text-mono' },
            el('span', { className: 'project-prefix-badge', textContent: segments.slice(0, -1).join('/') + '/' }),
            el('span', { className: 'project-segment-leaf', textContent: segments[segments.length - 1] })
          )
        );
      } else {
        projCellChildren.push(
          el('strong', { className: 'text-mono', style: { color: 'var(--text-primary)' } }, node.project_id)
        );
      }

      if (hasChildren) {
        projCellChildren.push(
          el('span', {
            className: 'badge badge-subtle badge-mono project-children-badge',
            textContent: node.children.length + (node.children.length === 1 ? ' child' : ' children')
          })
        );
      }

      const rowProps = hasChildren
        ? {
            className: 'project-row-expandable',
            'aria-expanded': isExpanded ? 'true' : 'false',
            onClick: () => {
              if (expandedProjectIds.has(node.project_id)) {
                expandedProjectIds.delete(node.project_id);
              } else {
                expandedProjectIds.add(node.project_id);
              }
              renderProjectsTableBody(tbody, roots);
            }
          }
        : {};

      tbody.appendChild(
        el('tr', rowProps,
          el('td', {}, el('div', { className: 'project-hierarchy-cell' }, ...projCellChildren)),
          el('td', {}, el('span', { className: 'code-pill' }, String(node.notes_count))),
          el('td', {}, el('span', { className: 'code-pill' }, String(node.trajectories_count))),
          el('td', {}, el('span', { className: 'code-pill' }, String(node.observations_count))),
          el('td', {}, el('span', { className: 'code-pill' }, String(node.entities_count))),
          el('td', {}, el('span', { className: 'badge badge-subtle badge-mono' }, String(node.totalDirect))),
          el('td', {},
            el('button', {
              type: 'button',
              className: 'btn hit-slop',
              style: { height: '28px', padding: '0 10px', fontSize: '12px' },
              onClick: (e) => {
                e.stopPropagation();
                switchTab('notes');
                const projInput = document.getElementById('notesFilterProject');
                if (projInput) projInput.value = node.project_id;
                const scopeSelect = document.getElementById('notesFilterScope');
                if (scopeSelect) scopeSelect.value = 'project';
                applyNotesFilter();
              }
            }, 'Explore Notes')
          )
        )
      );

      if (isExpanded) {
        for (const child of node.children) {
          appendNodeRows(child, depth + 1);
        }
      }
    };

    for (const root of roots) {
      appendNodeRows(root, 1);
    }
  }

  function createKpiCard(label, value, breakdownNodes = [], isUpdating = false) {
    const card = el('div', { className: 'kpi-card' });
    const top = el('div', { className: 'kpi-top' },
      el('span', { className: 'kpi-label', textContent: label }),
      isUpdating ? el('span', { className: 'swr-updating-badge', textContent: 'updating' }) : null
    );
    const val = el('div', { className: 'kpi-value tabular-nums', textContent: String(value) });
    const breakdown = el('div', { className: 'kpi-breakdown' });
    breakdown.append(...breakdownNodes);

    card.appendChild(top);
    card.appendChild(val);
    card.appendChild(breakdown);
    return card;
  }

  function createSubMetricCard(title, value, sub) {
    return el('div', {
      style: {
        backgroundColor: 'var(--bg-subtle)',
        padding: '12px',
        borderRadius: '8px',
        border: '1px solid var(--border-color)'
      }
    },
      el('div', { style: { fontSize: '12px', color: 'var(--text-muted)', textTransform: 'uppercase' } }, title),
      el('div', { className: 'tabular-nums', style: { fontSize: '16px', fontWeight: '700', color: 'var(--text-primary)', margin: '4px 0' } }, value),
      el('div', { style: { fontSize: '12px', color: 'var(--text-secondary)' } }, sub)
    );
  }

  function getTypeColor(type) {
    switch (type) {
      case 'bug': return 'var(--accent-rose)';
      case 'lesson': return 'var(--accent-amber)';
      case 'preference': return 'var(--accent-amber)';
      case 'architecture': return 'var(--accent-emerald-deep)';
      case 'pattern': return 'var(--text-secondary)';
      case 'workflow': return 'var(--accent-emerald)';
      case 'fact':
      default: return 'var(--accent-emerald)';
    }
  }

  // Amazon Safe Triangle Geometry for Diagonal Submenu Hover Protection
  let prevMousePoint = { x: 0, y: 0 };
  let currMousePoint = { x: 0, y: 0 };

  function pointCrossSign(p1, p2, p3) {
    return (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
  }

  function isPointInTriangle(pt, v1, v2, v3) {
    const d1 = pointCrossSign(pt, v1, v2);
    const d2 = pointCrossSign(pt, v2, v3);
    const d3 = pointCrossSign(pt, v3, v1);
    const hasNeg = (d1 < 0) || (d2 < 0) || (d3 < 0);
    const hasPos = (d1 > 0) || (d2 > 0) || (d3 > 0);
    return !(hasNeg && hasPos);
  }

  function isInSafeTriangle(point, apex, menuRect) {
    if (!point || !apex || !menuRect) return false;
    const upperLeft = { x: menuRect.left, y: menuRect.top };
    const upperRight = { x: menuRect.right, y: menuRect.top };
    const lowerLeft = { x: menuRect.left, y: menuRect.bottom };
    const lowerRight = { x: menuRect.right, y: menuRect.bottom };
    return isPointInTriangle(point, apex, upperLeft, upperRight) ||
      isPointInTriangle(point, apex, upperLeft, lowerLeft) ||
      isPointInTriangle(point, apex, lowerLeft, lowerRight);
  }

  // Reusable Searchable Project Dropdown Controller & Known Projects Registry
  const knownProjects = new Map(); // project_id -> { notes_count, total }
  const activeDropdownControllers = new Set();

  function notifyDropdowns() {
    activeDropdownControllers.forEach((ctrl) => {
      try {
        if (ctrl.wrapper && document.body.contains(ctrl.wrapper)) {
          ctrl.render();
        } else {
          activeDropdownControllers.delete(ctrl);
        }
      } catch {
        activeDropdownControllers.delete(ctrl);
      }
    });
  }

  function renderProjectDropdown() {
    notifyDropdowns();
  }

  function attachSearchableProjectDropdown(wrapperEl, inputEl, options = {}) {
    if (!wrapperEl || !inputEl) return null;

    wrapperEl.classList.add('searchable-dropdown');

    inputEl.setAttribute('autocomplete', 'off');
    inputEl.setAttribute('role', 'combobox');
    inputEl.setAttribute('aria-autocomplete', 'list');
    inputEl.setAttribute('aria-expanded', 'false');

    let chevron = wrapperEl.querySelector('.dropdown-chevron');
    if (!chevron) {
      const chevSvg = createSvgIcon('chevron');
      chevSvg.style.width = '12px';
      chevSvg.style.height = '12px';
      chevron = el('span', { className: 'dropdown-chevron', title: 'Toggle project dropdown' }, chevSvg);
      wrapperEl.appendChild(chevron);
    }
    chevron.setAttribute('role', 'button');
    chevron.setAttribute('tabindex', '0');
    chevron.setAttribute('aria-label', 'Toggle project dropdown');
    chevron.setAttribute('aria-expanded', 'false');

    let menu = wrapperEl.querySelector('.dropdown-menu');
    if (!menu) {
      menu = el('div', { className: 'dropdown-menu' });
      wrapperEl.appendChild(menu);
    }
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', 'Project options');

    const includeAllOption = Boolean(options.includeAllOption);
    const allOptionLabel = options.allOptionLabel || 'All Projects';
    let safeTriangleTimer = null;

    function renderMenu(filterText = '') {
      menu.replaceChildren();
      const currentVal = inputEl.value.trim();
      const normFilter = filterText.trim().toLowerCase();

      // 1. "All Projects" option
      if (includeAllOption) {
        const isAllSelected = !currentVal || currentVal.toLowerCase() === allOptionLabel.toLowerCase() || currentVal.toLowerCase() === 'all projects';
        const selectAll = (e) => {
          e.stopPropagation();
          inputEl.value = '';
          closeDropdown();
          if (options.onSelect) options.onSelect('');
        };
        const allItem = el('div', {
          className: 'dropdown-item' + (isAllSelected ? ' selected' : ''),
          role: 'option',
          tabindex: '0',
          'aria-selected': isAllSelected ? 'true' : 'false',
          onClick: selectAll,
          onKeydown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              selectAll(e);
              inputEl.focus();
            } else if (e.key === 'Escape') {
              e.stopPropagation();
              closeDropdown();
              inputEl.focus();
            }
          }
        },
          el('span', { className: 'font-semibold' }, allOptionLabel),
          el('span', { className: 'badge badge-subtle badge-clear' }, 'Clear')
        );
        menu.appendChild(allItem);
      }

      // 2. Filter distinct project IDs from knownProjects
      const projectIds = Array.from(knownProjects.keys()).sort();
      let matches = 0;

      for (const pid of projectIds) {
        if (normFilter && normFilter !== 'all projects' && normFilter !== allOptionLabel.toLowerCase() && !pid.toLowerCase().includes(normFilter)) {
          continue;
        }
        matches++;
        const meta = knownProjects.get(pid);
        const isSelected = currentVal.toLowerCase() === pid.toLowerCase();

        const selectPid = (e) => {
          e.stopPropagation();
          inputEl.value = pid;
          closeDropdown();
          if (options.onSelect) options.onSelect(pid);
        };
        const item = el('div', {
          className: 'dropdown-item' + (isSelected ? ' selected' : ''),
          role: 'option',
          tabindex: '0',
          'aria-selected': isSelected ? 'true' : 'false',
          onClick: selectPid,
          onKeydown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              selectPid(e);
              inputEl.focus();
            } else if (e.key === 'Escape') {
              e.stopPropagation();
              closeDropdown();
              inputEl.focus();
            }
          }
        },
          el('span', { className: 'text-mono' }, pid),
          meta && meta.notes_count ? el('span', { className: 'badge badge-subtle badge-count' }, meta.notes_count + ' notes') : null
        );
        menu.appendChild(item);
      }

      if (normFilter && normFilter !== 'all projects' && normFilter !== allOptionLabel.toLowerCase() && matches === 0) {
        menu.appendChild(
          el('div', { className: 'dropdown-empty' }, 'No matching projects (type to create)')
        );
      }
    }

    function openDropdown() {
      if (safeTriangleTimer) {
        clearTimeout(safeTriangleTimer);
        safeTriangleTimer = null;
      }
      // Close other open dropdowns first to prevent overlap
      document.querySelectorAll('.searchable-dropdown.open').forEach((w) => {
        if (w !== wrapperEl) {
          w.classList.remove('open');
          const m = w.querySelector('.dropdown-menu');
          if (m) m.classList.remove('open');
          const inp = w.querySelector('input');
          if (inp) inp.setAttribute('aria-expanded', 'false');
          const chv = w.querySelector('.dropdown-chevron');
          if (chv) chv.setAttribute('aria-expanded', 'false');
        }
      });

      wrapperEl.classList.add('open');
      menu.classList.add('open');
      inputEl.setAttribute('aria-expanded', 'true');
      chevron.setAttribute('aria-expanded', 'true');
      const val = inputEl.value.trim();
      renderMenu(val.toLowerCase() === 'all projects' || val.toLowerCase() === allOptionLabel.toLowerCase() ? '' : val);
    }

    function closeDropdown() {
      if (safeTriangleTimer) {
        clearTimeout(safeTriangleTimer);
        safeTriangleTimer = null;
      }
      wrapperEl.classList.remove('open');
      menu.classList.remove('open');
      inputEl.setAttribute('aria-expanded', 'false');
      chevron.setAttribute('aria-expanded', 'false');
    }

    function toggleDropdown() {
      if (wrapperEl.classList.contains('open')) {
        closeDropdown();
      } else {
        openDropdown();
      }
    }

    wrapperEl.addEventListener('mouseleave', (e) => {
      if (!wrapperEl.classList.contains('open')) return;
      if (document.activeElement === inputEl) return;
      const menuRect = menu.getBoundingClientRect();
      const pointer = { x: e.clientX, y: e.clientY };
      if (isInSafeTriangle(pointer, prevMousePoint, menuRect)) {
        safeTriangleTimer = setTimeout(() => {
          if (!wrapperEl.matches(':hover') && document.activeElement !== inputEl) {
            closeDropdown();
          }
        }, 260);
      }
    });

    menu.addEventListener('mouseenter', () => {
      if (safeTriangleTimer) {
        clearTimeout(safeTriangleTimer);
        safeTriangleTimer = null;
      }
    });

    chevron.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleDropdown();
    });

    chevron.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        toggleDropdown();
      } else if (e.key === 'Escape' && wrapperEl.classList.contains('open')) {
        e.stopPropagation();
        closeDropdown();
      }
    });

    inputEl.addEventListener('focus', () => {
      openDropdown();
    });

    inputEl.addEventListener('click', (e) => {
      e.stopPropagation();
      openDropdown();
    });

    inputEl.addEventListener('input', () => {
      openDropdown();
      renderMenu(inputEl.value.trim());
      if (options.onInput) options.onInput(inputEl.value.trim());
    });

    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (wrapperEl.classList.contains('open')) {
          e.stopPropagation();
          closeDropdown();
        }
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!wrapperEl.classList.contains('open')) {
          openDropdown();
        }
        const firstOpt = menu.querySelector('.dropdown-item');
        if (firstOpt && typeof firstOpt.focus === 'function') {
          firstOpt.focus();
        }
      } else if (e.key === 'Enter') {
        closeDropdown();
        if (options.onEnter) options.onEnter(inputEl.value.trim());
      }
    });

    const controller = {
      open: openDropdown,
      close: closeDropdown,
      render: () => renderMenu(inputEl.value.trim()),
      input: inputEl,
      wrapper: wrapperEl,
    };
    activeDropdownControllers.add(controller);
    return controller;
  }

  function renderProjectCarousel() {
    const carousel = document.getElementById('projectQuickCarousel');
    const track = document.getElementById('projectCarouselTrack');
    if (!track) return;
    if (carousel) carousel.classList.remove('hidden');

    const projInput = document.getElementById('notesFilterProject');
    const currentFilter = projInput ? projInput.value.trim() : '';
    const normFilter = currentFilter.toLowerCase() === 'all projects' ? '' : currentFilter;

    track.replaceChildren();

    const totalNotes = Array.from(knownProjects.values()).reduce((sum, m) => sum + (m.notes_count || 0), 0);
    const selectCarouselProject = (pid) => {
      const notesProjInput = document.getElementById('notesFilterProject');
      const notesScopeSel = document.getElementById('notesFilterScope');
      if (notesProjInput) notesProjInput.value = pid;
      if (notesScopeSel) notesScopeSel.value = pid ? 'project' : '';
      activeNotesCategory = 'all';
      updateNotesCategoryPills();
      renderProjectCarousel();
      if (activeTab !== 'notes') {
        switchTab('notes');
      } else {
        applyNotesFilter();
      }
    };

    track.appendChild(
      el('button', {
        type: 'button',
        className: 'carousel-pill' + (!normFilter ? ' active' : ''),
        onClick: () => selectCarouselProject('')
      },
        createSvgIcon('layers'),
        el('span', {}, 'All Projects'),
        el('span', { className: 'code-pill' }, String(totalNotes))
      )
    );

    const sortedProjects = Array.from(knownProjects.entries()).sort((a, b) => {
      const diff = (b[1].notes_count || 0) - (a[1].notes_count || 0);
      return diff !== 0 ? diff : a[0].localeCompare(b[0]);
    });

    sortedProjects.forEach(([pid, meta]) => {
      const isSelected = normFilter.toLowerCase() === pid.toLowerCase();
      track.appendChild(
        el('button', {
          type: 'button',
          className: 'carousel-pill' + (isSelected ? ' active' : ''),
          onClick: () => selectCarouselProject(pid)
        },
          createSvgIcon('folder'),
          el('span', { className: 'text-mono' }, pid),
          el('span', { className: 'code-pill' }, String(meta.notes_count || 0))
        )
      );
    });

    initBlurHashPlaceholders();
  }

  function syncKnownProjects() {
    if (statsData && Array.isArray(statsData.projects)) {
      statsData.projects.forEach((p) => {
        if (p.project_id) {
          knownProjects.set(p.project_id, {
            notes_count: p.notes_count || 0,
            total: (p.notes_count || 0) + (p.trajectories_count || 0) + (p.observations_count || 0) + (p.entities_count || 0)
          });
        }
      });
    }
    notifyDropdowns();
    renderProjectCarousel();
  }

  const standardTaskTypes = [
    'general',
    'implementation',
    'bugfix',
    'refactor',
    'migration',
    'testing',
    'security',
    'deployment'
  ];

  function syncTaskTypes() {
    const select = document.getElementById('injectInputTaskType');
    if (!select) return;
    const currentVal = select.value || 'migration';
    const discovered = new Set(standardTaskTypes);

    if (statsData) {
      if (Array.isArray(statsData.failure_patterns)) {
        statsData.failure_patterns.forEach((fp) => {
          if (fp.task_type) discovered.add(fp.task_type);
        });
      }
      if (Array.isArray(statsData.recent_trajectories)) {
        statsData.recent_trajectories.forEach((t) => {
          if (t.task_type) discovered.add(t.task_type);
        });
      }
    }

    select.replaceChildren();
    const allOpt = el('option', { value: '' }, 'All / Any Task Type');
    select.appendChild(allOpt);

    const sorted = Array.from(discovered).sort();
    sorted.forEach((tt) => {
      const opt = el('option', { value: tt }, tt);
      if (tt === currentVal) {
        opt.selected = true;
      }
      select.appendChild(opt);
    });
  }

  // Tab 2: Hybrid Search & Push Injection Workbench
  function initSearchWorkbench() {
    const searchForm = document.getElementById('searchForm');
    if (searchForm) {
      searchForm.addEventListener('submit', (e) => {
        e.preventDefault();
        executeSearch();
      });
    }

    const btnSearch = document.getElementById('btnExecuteSearch');
    if (btnSearch) {
      btnSearch.addEventListener('click', executeSearch);
    }

    const searchInput = document.getElementById('searchInputQ');
    if (searchInput) {
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          executeSearch();
        }
      });
    }

    const searchProjectWrapper = document.getElementById('searchProjectDropdownWrapper');
    const searchProjectInput = document.getElementById('searchInputProject');
    if (searchProjectWrapper && searchProjectInput) {
      attachSearchableProjectDropdown(searchProjectWrapper, searchProjectInput, {
        includeAllOption: true,
        allOptionLabel: 'All Projects (Global)',
        onSelect: () => executeSearch(),
        onEnter: () => executeSearch()
      });
    }

    const injectProjectWrapper = document.getElementById('injectProjectDropdownWrapper');
    const injectProjectInput = document.getElementById('injectInputProject');
    if (injectProjectWrapper && injectProjectInput) {
      attachSearchableProjectDropdown(injectProjectWrapper, injectProjectInput, {
        includeAllOption: false
      });
    }

    const injectForm = document.getElementById('injectForm');
    if (injectForm) {
      injectForm.addEventListener('submit', (e) => {
        e.preventDefault();
        executeInjection();
      });
    }

    const btnInject = document.getElementById('btnExecuteInject');
    if (btnInject) {
      btnInject.addEventListener('click', executeInjection);
    }
  }

  async function executeSearch() {
    const queryInput = document.getElementById('searchInputQ');
    const q = queryInput ? queryInput.value.trim() : '';
    if (!q) {
      showToast('Please enter a search query', 'amber');
      return;
    }

    const scopeSelect = document.getElementById('searchSelectScope');
    const projectInput = document.getElementById('searchInputProject');
    const checkGlobal = document.getElementById('searchCheckGlobal');
    const checkAncestors = document.getElementById('searchCheckAncestors');
    const checkChildren = document.getElementById('searchCheckChildren');
    const checkHistory = document.getElementById('searchCheckHistory');
    const checkDebug = document.getElementById('searchCheckDebug');
    const fileInput = document.getElementById('searchInputFilePath');
    const userInput = document.getElementById('searchInputUserId');
    const afterInput = document.getElementById('searchInputAfter');
    const beforeInput = document.getElementById('searchInputBefore');
    const temporalBiasSelect = document.getElementById('searchSelectTemporalBias');
    const noteTypeSelect = document.getElementById('searchNoteType');

    const recordTypes = [];
    if (document.getElementById('recordTypeCheckNote')?.checked) recordTypes.push('note');
    if (document.getElementById('recordTypeCheckTrajectory')?.checked) recordTypes.push('trajectory');
    if (document.getElementById('recordTypeCheckObservation')?.checked) recordTypes.push('observation');
    if (document.getElementById('recordTypeCheckSummary')?.checked) recordTypes.push('summary');
    if (document.getElementById('recordTypeCheckEntity')?.checked) recordTypes.push('entity');
    if (document.getElementById('recordTypeCheckAction')?.checked) recordTypes.push('action');

    let proj = projectInput ? projectInput.value.trim() : '';
    if (proj.toLowerCase() === 'all projects (global)' || proj.toLowerCase() === 'all projects') {
      proj = '';
    }

    const selectedNoteType = noteTypeSelect && noteTypeSelect.value ? noteTypeSelect.value.trim() : '';
    const filters = {};
    if (fileInput && fileInput.value.trim()) {
      filters.file_path = fileInput.value.trim();
    }
    if (selectedNoteType) {
      filters.type = [selectedNoteType];
    }

    const userVal = userInput ? userInput.value.trim() : '';
    const afterVal = afterInput ? afterInput.value.trim() : '';
    const beforeVal = beforeInput ? beforeInput.value.trim() : '';
    const temporalBiasVal = temporalBiasSelect && temporalBiasSelect.value ? temporalBiasSelect.value : 'none';

    const payload = {
      q,
      record_types: recordTypes.length > 0 ? recordTypes : undefined,
      scope: scopeSelect && scopeSelect.value ? scopeSelect.value : undefined,
      project_id: proj || undefined,
      include_global: checkGlobal ? checkGlobal.checked : true,
      include_ancestors: checkAncestors ? checkAncestors.checked : true,
      include_children: checkChildren ? checkChildren.checked : false,
      include_history: checkHistory ? checkHistory.checked : false,
      user_id: userVal || undefined,
      after: afterVal || undefined,
      before: beforeVal || undefined,
      temporal_bias: temporalBiasVal,
      filters: Object.keys(filters).length > 0 ? filters : undefined,
      limit: 20
    };
    if (checkDebug && checkDebug.checked) {
      payload.debug = true;
    }

    const resultsContainer = document.getElementById('searchResultsContainer');
    const metaBar = document.getElementById('searchMetaBar');
    if (resultsContainer) {
      resultsContainer.replaceChildren(
        createSkeletonLoader('list', 3, 'Searching brain with RRF fusion...')
      );
    }

    try {
      const startTime = performance.now();
      const resp = await apiFetch('/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const durationMs = Math.round(performance.now() - startTime);

      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.error?.message || 'Search failed with status ' + resp.status);
      }

      const data = await resp.json();
      renderSearchResults(data, durationMs);
    } catch (err) {
      if (resultsContainer) {
        resultsContainer.replaceChildren(
          el('div', { className: 'toast toast-rose', style: { position: 'static' } },
            el('span', {}, 'Search Error: ' + err.message)
          )
        );
      }
    }
  }

  function formatScoreNumber(val) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return String(val);
    return val.toFixed(4);
  }

  function createScoreBreakdownRow(label, value) {
    return el('div', { className: 'score-breakdown-row' },
      el('span', { className: 'score-breakdown-key' }, label),
      el('span', { className: 'score-breakdown-val' }, value)
    );
  }

  function createScoreBreakdownSection(title, entries) {
    const valid = entries.filter((pair) => pair[1] !== undefined && pair[1] !== null && pair[1] !== '');
    if (valid.length === 0) return null;
    const rows = valid.map((pair) => createScoreBreakdownRow(pair[0], String(pair[1])));
    return el('div', { className: 'score-breakdown-section' },
      el('div', { className: 'score-breakdown-section-title' }, title),
      el('div', { className: 'score-breakdown-grid' }, rows)
    );
  }

  function createScoreBreakdownDetails(breakdown) {
    if (!breakdown || typeof breakdown !== 'object') return null;

    const isBm25Only = breakdown.mode === 'bm25_only';
    const summaryText = 'Score details · ' + breakdown.mode + ' · rerank: ' + (breakdown.rerank_status || 'skipped');

    const signalEntries = [
      breakdown.rank_dense !== undefined ? ['rank_dense', breakdown.rank_dense] : null,
      breakdown.rank_bm25 !== undefined ? ['rank_bm25', breakdown.rank_bm25] : null,
      breakdown.rank_entity !== undefined ? ['rank_entity', breakdown.rank_entity] : null,
      breakdown.rank_replacement !== undefined ? ['rank_replacement', breakdown.rank_replacement] : null,
      breakdown.rank_temporal !== undefined ? ['rank_temporal', breakdown.rank_temporal] : null,
      breakdown.rank_neighbor !== undefined ? ['rank_neighbor', breakdown.rank_neighbor] : null,
      breakdown.dense_score !== undefined ? ['dense_score', formatScoreNumber(breakdown.dense_score)] : null,
      breakdown.bm25_score !== undefined ? ['bm25_score', formatScoreNumber(breakdown.bm25_score)] : null,
      breakdown.entity_link_score !== undefined ? ['entity_link_score', formatScoreNumber(breakdown.entity_link_score)] : null,
      breakdown.temporal_recall_score !== undefined ? ['temporal_recall_score', formatScoreNumber(breakdown.temporal_recall_score)] : null,
      breakdown.session_neighbor_score !== undefined ? ['session_neighbor_score', formatScoreNumber(breakdown.session_neighbor_score)] : null,
      breakdown.bm25_lexical_scale !== undefined ? ['bm25_lexical_scale', formatScoreNumber(breakdown.bm25_lexical_scale)] : null
    ].filter(Boolean);

    const contribEntries = isBm25Only
      ? [
          breakdown.bm25_norm !== undefined ? ['bm25_norm', formatScoreNumber(breakdown.bm25_norm)] : null,
          breakdown.entity_boost !== undefined ? ['entity_boost', formatScoreNumber(breakdown.entity_boost)] : null,
          breakdown.replacement_boost !== undefined ? ['replacement_boost', formatScoreNumber(breakdown.replacement_boost)] : null,
          breakdown.temporal_boost !== undefined ? ['temporal_boost', formatScoreNumber(breakdown.temporal_boost)] : null,
          breakdown.neighbor_boost !== undefined ? ['neighbor_boost', formatScoreNumber(breakdown.neighbor_boost)] : null,
          ['base_score', formatScoreNumber(breakdown.base_score)]
        ].filter(Boolean)
      : [
          breakdown.dense_rrf !== undefined ? ['dense_rrf', formatScoreNumber(breakdown.dense_rrf)] : null,
          breakdown.bm25_rrf !== undefined ? ['bm25_rrf', formatScoreNumber(breakdown.bm25_rrf)] : null,
          breakdown.entity_graph_rrf !== undefined ? ['entity_graph_rrf', formatScoreNumber(breakdown.entity_graph_rrf)] : null,
          breakdown.replacement_rrf !== undefined ? ['replacement_rrf', formatScoreNumber(breakdown.replacement_rrf)] : null,
          breakdown.temporal_rrf !== undefined ? ['temporal_rrf', formatScoreNumber(breakdown.temporal_rrf)] : null,
          breakdown.neighbor_rrf !== undefined ? ['neighbor_rrf', formatScoreNumber(breakdown.neighbor_rrf)] : null,
          ['base_score', formatScoreNumber(breakdown.base_score)]
        ].filter(Boolean);

    const multEntries = [
      ['tier_multiplier', formatScoreNumber(breakdown.tier_multiplier)],
      ['temporal_multiplier', formatScoreNumber(breakdown.temporal_multiplier)],
      ['kind_multiplier', formatScoreNumber(breakdown.kind_multiplier)],
      ['density_multiplier', formatScoreNumber(breakdown.density_multiplier)],
      ['signal_multiplier', formatScoreNumber(breakdown.signal_multiplier)],
      ['combined_multiplier', formatScoreNumber(breakdown.combined_multiplier)]
    ];

    const rerankEntries = [
      ['rerank_status', breakdown.rerank_status || 'skipped'],
      breakdown.pre_rerank_score !== undefined ? ['pre_rerank_score', formatScoreNumber(breakdown.pre_rerank_score)] : null,
      breakdown.reranker_ce_score !== undefined ? ['reranker_ce_score', formatScoreNumber(breakdown.reranker_ce_score)] : null,
      breakdown.tail_scale !== undefined ? ['tail_scale', formatScoreNumber(breakdown.tail_scale)] : null
    ].filter(Boolean);

    const body = el('div', { className: 'score-breakdown-body' });
    const sigSection = createScoreBreakdownSection('SIGNALS & RANKS', signalEntries);
    const contribSection = createScoreBreakdownSection(isBm25Only ? 'BM25-ONLY CONTRIBUTIONS' : 'RRF CONTRIBUTIONS', contribEntries);
    const multSection = createScoreBreakdownSection('MULTIPLIERS', multEntries);
    const rerankSection = createScoreBreakdownSection('RERANK', rerankEntries);

    if (sigSection) body.appendChild(sigSection);
    if (contribSection) body.appendChild(contribSection);
    if (multSection) body.appendChild(multSection);
    if (rerankSection) body.appendChild(rerankSection);

    return el('details', { className: 'accordion-card score-breakdown-details' },
      el('summary', { className: 'accordion-summary score-breakdown-summary' }, summaryText),
      body
    );
  }

  function createTimingsDetails(timings) {
    if (!timings || typeof timings !== 'object') return null;
    const keys = Object.keys(timings).filter((k) => typeof timings[k] === 'number' && Number.isFinite(timings[k]));
    if (keys.length === 0) return null;
    const entries = keys.map((k) => [k, timings[k] + 'ms']);
    const totalLabel = typeof timings.total === 'number' ? 'Stage timings (' + timings.total + 'ms total)' : 'Stage timings';
    return el('details', { className: 'accordion-card score-timings-details' },
      el('summary', { className: 'accordion-summary score-breakdown-summary' }, totalLabel),
      el('div', { className: 'score-breakdown-body' },
        createScoreBreakdownSection('STAGE LATENCIES', entries)
      )
    );
  }

  function renderSearchResults(data, durationMs) {
    const resultsContainer = document.getElementById('searchResultsContainer');
    const metaBar = document.getElementById('searchMetaBar');
    if (!resultsContainer || !metaBar) return;

    metaBar.style.display = 'flex';
    metaBar.replaceChildren();

    const mode = data.mode || (data.degraded ? 'bm25-degraded' : 'hybrid');
    const modeBadge = createBadge('MODE: ' + mode.toUpperCase(), mode.includes('bm25') ? 'amber' : 'emerald', true);
    const countBadge = createBadge((data.results ? data.results.length : 0) + ' results (' + durationMs + 'ms)', 'subtle', true);

    metaBar.appendChild(modeBadge);
    metaBar.appendChild(countBadge);

    if (typeof data.reranked === 'boolean') {
      metaBar.appendChild(
        createBadge(data.reranked ? 'RERANKED: YES' : 'RERANKED: NO', data.reranked ? 'emerald' : 'subtle', true)
      );
    }

    if (data.degraded) {
      const degradedBanner = createBadge(data.degraded, 'rose', true, 'alert');
      degradedBanner.style.marginLeft = 'auto';
      metaBar.appendChild(degradedBanner);
    }

    resultsContainer.replaceChildren();

    const timingsDetails = createTimingsDetails(data.timings_ms);
    if (timingsDetails) {
      resultsContainer.appendChild(timingsDetails);
    }

    if (!data.results || data.results.length === 0) {
      resultsContainer.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } },
          'No matching records found. Try broader keywords or toggle scope to global/unknown.'
        )
      );
      return;
    }

    data.results.forEach((item, index) => {
      const rec = item.record || item;
      const card = el('div', { className: 'result-card' });

      // Header row
      const recordType = item.record_type || 'record';
      const typeVariant = (recordType === 'note' || recordType === 'summary' || recordType === 'entity')
        ? 'emerald'
        : (recordType === 'action' ? 'rose' : (recordType === 'trajectory' ? 'subtle' : 'amber'));
      const typeBadge = createBadge(recordType.toUpperCase(), typeVariant, true);

      const scopeVal = rec.scope || item.scope;
      const projectVal = item.project_id !== undefined ? item.project_id : rec.project_id;
      const scopeVariant = scopeVal === 'project' ? 'emerald' : (scopeVal === 'unknown' ? 'rose' : 'subtle');
      const matchTier = item.match_tier || rec.match_tier;
      const overdueBadge = recordType === 'action' && isActionOverdue(rec)
        ? el('span', { className: 'overdue-pill' }, '[OVERDUE]')
        : null;

      const rrfScore = typeof item.score === 'number' ? item.score.toFixed(4) : String(item.score || '');
      const scoreSpan = el('span', { className: 'result-score' }, 'RRF Score: ' + rrfScore);

      const header = el('div', { className: 'result-header' },
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          el('span', { className: 'code-pill' }, '#' + (index + 1)),
          typeBadge,
          scopeVal ? createBadge(scopeVal + (projectVal ? ': ' + projectVal : ''), scopeVariant, true) : (projectVal ? createBadge(projectVal, 'emerald', true) : null),
          createMatchTierBadge(matchTier),
          recordType === 'entity' && rec.entity_type ? createBadge(rec.entity_type, 'amber', true) : null,
          recordType === 'action' && rec.status ? createBadge(String(rec.status).toUpperCase(), getActionStatusVariant(rec.status), true) : null,
          overdueBadge
        ),
        scoreSpan
      );

      // Title & Content
      const titleText = rec.title || rec.name || rec.task_type || rec.tool_name || item.title || item.id;
      const bodyText = recordType === 'observation'
        ? (item.snippet || rec.input || rec.output || rec.condensed_text || '')
        : (rec.content || rec.description || item.snippet || rec.input || rec.output || rec.condensed_text || item.content || '');

      const titleEl = el('div', { className: 'result-title', textContent: titleText });
      const bodyEl = el('div', { className: 'result-body', textContent: bodyText });

      // Tag list (concepts, files, matched_entities, temporal metadata)
      const tagList = el('div', { className: 'tag-list' });
      const conceptsList = Array.isArray(rec.concepts) ? rec.concepts : (Array.isArray(item.concepts) ? item.concepts : []);
      const filesList = Array.isArray(rec.files) ? rec.files : (Array.isArray(item.files) ? item.files : []);
      const matchedEntities = Array.isArray(item.matched_entities) ? item.matched_entities : [];
      const filePath = rec.file_path || item.file_path;

      conceptsList.forEach((c) => tagList.appendChild(createBadge('#' + c, 'subtle', true)));
      filesList.forEach((f) => tagList.appendChild(createBadge(f, 'subtle', true, 'folder')));
      if (filePath) {
        tagList.appendChild(createBadge(filePath, 'subtle', true, 'folder'));
      }
      matchedEntities.forEach((entName) => tagList.appendChild(createBadge('entity: ' + entName, 'emerald', true)));
      if (rec.due_at) {
        tagList.appendChild(createBadge('due: ' + formatTimestamp(rec.due_at), isActionOverdue(rec) ? 'rose' : 'amber', true));
      }
      if (rec.remind_at) {
        tagList.appendChild(createBadge('remind: ' + formatTimestamp(rec.remind_at), 'subtle', true));
      }
      if (rec.event_at) {
        tagList.appendChild(createBadge('event: ' + formatTimestamp(rec.event_at), 'subtle', true));
      }
      if (rec.valid_until) {
        tagList.appendChild(createBadge('until: ' + formatTimestamp(rec.valid_until), 'subtle', true));
      }
      if (rec.user_id) {
        tagList.appendChild(createBadge('user: ' + rec.user_id, 'subtle', true));
      }

      const extRef = rec.external_ref || item.external_ref;
      const extRefNode = extRef ? createSafeExternalRefNode(extRef) : null;

      const tsVal = rec.created_at || rec.updated_at || item.created_at || item.updated_at;

      card.appendChild(header);
      card.appendChild(titleEl);
      card.appendChild(bodyEl);
      if (tagList.children.length > 0) {
        card.appendChild(tagList);
      }
      if (extRefNode) {
        card.appendChild(
          el('div', { className: 'external-ref-row' },
            el('span', { className: 'text-muted form-label-inline' }, 'EXTERNAL REF:'),
            extRefNode
          )
        );
      }
      card.appendChild(createProvenanceLine(
        'source: ' + recordType + ' · ' + item.id + ' · ' + formatTimestamp(tsVal)
      ));

      const scoreDetails = createScoreBreakdownDetails(item.score_breakdown);
      if (scoreDetails) {
        card.appendChild(scoreDetails);
      }

      resultsContainer.appendChild(card);
    });
  }

  async function executeInjection() {
    const projectInput = document.getElementById('injectInputProject');
    const taskTypeInput = document.getElementById('injectInputTaskType');
    const checkAncestors = document.getElementById('injectCheckAncestors');
    const checkChildren = document.getElementById('injectCheckChildren');
    const userInput = document.getElementById('injectInputUserId');
    const container = document.getElementById('injectOutputContainer');
    if (!container) return;

    const proj = projectInput ? projectInput.value.trim() : '';
    const task = taskTypeInput ? taskTypeInput.value.trim() : '';
    const userVal = userInput ? userInput.value.trim() : '';

    if (!proj) {
      showToast('Please specify a project_id for injection simulation', 'amber');
      return;
    }

    container.replaceChildren(
      createSkeletonLoader('list', 3, 'Simulating task-start injection...')
    );

    try {
      const params = new URLSearchParams();
      params.set('project_id', proj);
      if (task) params.set('task_type', task);
      params.set('include_ancestors', checkAncestors ? (checkAncestors.checked ? 'true' : 'false') : 'true');
      if (checkChildren && checkChildren.checked) params.set('include_children', 'true');
      if (userVal) params.set('user_id', userVal);
      params.set('limit', '5');
      const resp = await apiFetch('/inject?' + params.toString());
      if (!resp.ok) {
        throw new Error('Injection request failed: ' + resp.status);
      }

      const data = await resp.json();
      renderInjectionOutput(data, proj, task);
    } catch (err) {
      container.replaceChildren(
        el('div', { className: 'toast toast-rose', style: { position: 'static' } },
          el('span', {}, 'Injection Error: ' + err.message)
        )
      );
    }
  }

  function renderInjectionOutput(data, proj, task) {
    const container = document.getElementById('injectOutputContainer');
    if (!container) return;
    container.replaceChildren();

    // 0. Due / Overdue Actions Section
    const dueActions = Array.isArray(data.due_actions) ? data.due_actions : [];
    const dueSection = el('div', { style: { marginBottom: '16px' } },
      el('div', { style: { fontSize: '14px', fontWeight: '700', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '8px' } },
        createSvgIcon('clock'),
        el('span', {}, 'Due / Overdue Actions (' + dueActions.length + ')')
      )
    );
    if (dueActions.length === 0) {
      dueSection.appendChild(el('div', { className: 'text-muted', style: { fontSize: '12px' } }, 'No due or overdue reminders for this scope.'));
    } else {
      dueActions.forEach((act) => {
        const overdue = isActionOverdue(act);
        const dueCard = el('div', { className: 'result-card', style: { padding: '12px' } },
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' } },
            overdue ? el('span', { className: 'overdue-pill' }, '[OVERDUE]') : null,
            createBadge((act.priority || 'normal').toUpperCase(), getActionPriorityVariant(act.priority), true),
            createMatchTierBadge(act.match_tier),
            act.project_id ? createBadge(act.project_id, 'subtle', true) : null
          ),
          el('div', { className: 'font-semibold', style: { fontSize: '14px', marginBottom: '4px' }, textContent: act.title || act.id }),
          act.description ? el('div', { style: { fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '6px' }, textContent: act.description }) : null,
          el('div', { className: 'tag-list' },
            act.due_at ? createBadge('due: ' + formatTimestamp(act.due_at), overdue ? 'rose' : 'amber', true) : null,
            act.remind_at ? createBadge('remind: ' + formatTimestamp(act.remind_at), 'subtle', true) : null,
            act.recurrence ? createBadge('repeat: ' + act.recurrence, 'emerald', true) : null
          ),
          createProvenanceLine('source: action · ' + act.id + (act.project_id ? ' · project: ' + act.project_id : ''))
        );
        dueSection.appendChild(dueCard);
      });
    }
    container.appendChild(dueSection);

    // 1. Critical Warnings Block (NeuralSwarm reference text)
    const warningBlock = el('div', { style: { marginBottom: '16px' } });
    const warningTitle = el('div', {
      style: {
        fontSize: '14px',
        fontWeight: '700',
        color: 'var(--accent-amber)',
        marginBottom: '8px',
        display: 'flex',
        alignItems: 'center',
        gap: '8px'
      }
    },
      createSvgIcon('alert'),
      el('span', {}, 'CRITICAL WARNINGS (Learn from past failures in project: ' + proj + ')')
    );

    const formattedPre = el('pre', {
      className: 'code-block',
      textContent: data.formatted_warnings || 'No critical failure warnings recorded for this project/task_type.'
    });

    warningBlock.appendChild(warningTitle);
    warningBlock.appendChild(formattedPre);
    container.appendChild(warningBlock);

    // 2. Scoped Failure Patterns Section
    const fpCount = Array.isArray(data.failure_patterns) ? data.failure_patterns.length : 0;
    const fpSection = el('div', { style: { marginBottom: '16px' } },
      el('div', { style: { fontSize: '14px', fontWeight: '700', marginBottom: '8px' } },
        'Scoped Failure Patterns (' + fpCount + ' patterns with SQL counts)'
      )
    );

    if (fpCount === 0) {
      fpSection.appendChild(el('div', { className: 'text-muted', style: { fontSize: '12px' } }, 'None recorded.'));
    } else {
      data.failure_patterns.forEach((fp) => {
        const item = el('div', { className: 'result-card', style: { padding: '12px' } },
          el('div', { style: { display: 'flex', justifyContent: 'space-between', marginBottom: '6px' } },
            createBadge('COUNT: ' + fp.count + ' occurrences', 'rose', true),
            el('span', { className: 'code-pill' }, 'task_type: ' + fp.task_type)
          ),
          el('div', { className: 'code-block', style: { padding: '8px', fontSize: '12px' }, textContent: fp.error_text }),
          createProvenanceLine('source: failure_patterns · last_seen: ' + formatTimestamp(fp.last_seen_at))
        );
        fpSection.appendChild(item);
      });
    }
    container.appendChild(fpSection);

    // 3. Relevant Curated Notes
    const notesCount = Array.isArray(data.notes) ? data.notes.length : 0;
    const notesSection = el('div', {},
      el('div', { style: { fontSize: '14px', fontWeight: '700', marginBottom: '8px' } },
        'Relevant Project Knowledge (' + notesCount + ' bug/pattern/preference notes)'
      )
    );

    if (notesCount === 0) {
      notesSection.appendChild(el('div', { className: 'text-muted', style: { fontSize: '12px' } }, 'No relevant notes found for this scope.'));
    } else {
      data.notes.forEach((note) => {
        const noteVariant = note.type === 'bug' ? 'rose' : (note.type === 'lesson' ? 'amber' : 'subtle');
        const noteCard = el('div', { className: 'result-card', style: { padding: '12px' } },
          el('div', { style: { display: 'flex', gap: '8px', marginBottom: '4px' } },
            createBadge(note.type.toUpperCase(), noteVariant, true),
            el('strong', { textContent: note.title })
          ),
          el('div', { style: { fontSize: '12px', color: 'var(--text-secondary)' }, textContent: note.content }),
          createProvenanceLine('source: note · ' + (note.id || 'injected') + ' · ' + formatTimestamp(note.created_at))
        );
        notesSection.appendChild(noteCard);
      });
    }
    container.appendChild(notesSection);
  }

  function updateNotesCategoryPills() {
    const pillButtons = document.querySelectorAll('#notesCategoryPills button[data-note-category]');
    pillButtons.forEach((btn) => {
      const cat = btn.getAttribute('data-note-category');
      const isSelected = cat === activeNotesCategory;
      btn.className = isSelected ? 'btn btn-primary' : 'btn';
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    });
  }

  // Tab 3: Notes Explorer & Scope Repair Queue
  function initNotesTab() {
    const pillButtons = document.querySelectorAll('#notesCategoryPills button[data-note-category]');
    pillButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = btn.getAttribute('data-note-category') || 'all';
        activeNotesCategory = cat;
        updateNotesCategoryPills();

        const scopeSelect = document.getElementById('notesFilterScope');
        const typeSelect = document.getElementById('notesFilterType');
        if (typeSelect) typeSelect.value = '';
        if (scopeSelect) {
          if (cat === 'unknown') {
            scopeSelect.value = 'unknown';
          } else if (scopeSelect.value === 'unknown') {
            scopeSelect.value = '';
          }
        }
        applyNotesFilter();
      });
    });

    const btnApply = document.getElementById('btnApplyNotesFilter');
    if (btnApply) {
      btnApply.addEventListener('click', applyNotesFilter);
    }

    const chkNotesAncestors = document.getElementById('notesCheckAncestors');
    if (chkNotesAncestors) chkNotesAncestors.addEventListener('change', applyNotesFilter);
    const chkNotesChildren = document.getElementById('notesCheckChildren');
    if (chkNotesChildren) chkNotesChildren.addEventListener('change', applyNotesFilter);
    const inpNotesUserId = document.getElementById('notesInputUserId');
    if (inpNotesUserId) {
      inpNotesUserId.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          applyNotesFilter();
        }
      });
    }

    const btnCreateModal = document.getElementById('btnOpenCreateNoteModal');
    if (btnCreateModal) {
      btnCreateModal.addEventListener('click', openCreateNoteModal);
    }

    const notesProjectWrapper = document.getElementById('notesProjectDropdownWrapper');
    const notesProjectInput = document.getElementById('notesFilterProject');
    if (notesProjectWrapper && notesProjectInput) {
      attachSearchableProjectDropdown(notesProjectWrapper, notesProjectInput, {
        includeAllOption: true,
        allOptionLabel: 'All Projects',
        onSelect: () => applyNotesFilter(),
        onEnter: () => applyNotesFilter()
      });
    }
  }

  function isNoteExpiredNow(note) {
    if (!note || !note.valid_until) return false;
    const ms = Date.parse(note.valid_until);
    return Number.isFinite(ms) && ms <= Date.now();
  }

  function buildHygieneIndex(hygiene) {
    const expiredIds = new Set();
    const conflictByNoteId = new Map();
    const overlapsByNoteId = new Map();

    if (hygiene && Array.isArray(hygiene.expired)) {
      hygiene.expired.forEach((item) => {
        if (item && item.id) expiredIds.add(item.id);
      });
    }

    if (hygiene && Array.isArray(hygiene.sibling_head_conflicts)) {
      hygiene.sibling_head_conflicts.forEach((group) => {
        if (!group || !Array.isArray(group.heads)) return;
        const allIds = group.heads.map((h) => h.id);
        group.heads.forEach((head) => {
          conflictByNoteId.set(head.id, {
            parent_id: group.parent_id,
            peer_ids: allIds.filter((id) => id !== head.id)
          });
        });
      });
    }

    if (hygiene && Array.isArray(hygiene.potential_overlaps)) {
      hygiene.potential_overlaps.forEach((ov) => {
        if (!ov || !ov.note_a || !ov.note_b) return;
        const files = Array.isArray(ov.shared_files) ? ov.shared_files : [];
        const listA = overlapsByNoteId.get(ov.note_a.id) || [];
        listA.push({ other_id: ov.note_b.id, other_title: ov.note_b.title, shared_files: files });
        overlapsByNoteId.set(ov.note_a.id, listA);

        const listB = overlapsByNoteId.get(ov.note_b.id) || [];
        listB.push({ other_id: ov.note_a.id, other_title: ov.note_a.title, shared_files: files });
        overlapsByNoteId.set(ov.note_b.id, listB);
      });
    }

    return { expiredIds, conflictByNoteId, overlapsByNoteId };
  }

  function updateHygienePillCounts(hygiene) {
    const counts = (hygiene && hygiene.counts) ? hygiene.counts : { expired: 0, sibling_head_conflicts: 0, potential_overlaps: 0 };
    const btnExpired = document.getElementById('btnNotesPillExpired');
    const btnConflicts = document.getElementById('btnNotesPillConflicts');
    const btnOverlaps = document.getElementById('btnNotesPillOverlaps');
    if (btnExpired) {
      btnExpired.textContent = counts.expired > 0 ? ('Expired (' + counts.expired + ')') : 'Expired';
    }
    if (btnConflicts) {
      btnConflicts.textContent = counts.sibling_head_conflicts > 0 ? ('Sibling Conflicts (' + counts.sibling_head_conflicts + ')') : 'Sibling Conflicts';
    }
    if (btnOverlaps) {
      btnOverlaps.textContent = counts.potential_overlaps > 0 ? ('Potential Overlaps (' + counts.potential_overlaps + ')') : 'Potential Overlaps';
    }
  }

  function filterNotesForHygieneCategory(notes, hygieneIndex) {
    if (!Array.isArray(notes)) return [];
    if (activeNotesCategory === 'expired') {
      return notes.filter((n) => hygieneIndex.expiredIds.has(n.id) || isNoteExpiredNow(n));
    }
    if (activeNotesCategory === 'conflicts') {
      return notes.filter((n) => hygieneIndex.conflictByNoteId.has(n.id));
    }
    if (activeNotesCategory === 'overlaps') {
      return notes.filter((n) => hygieneIndex.overlapsByNoteId.has(n.id));
    }
    return notes;
  }

  async function applyNotesFilter() {
    const scopeSelect = document.getElementById('notesFilterScope');
    const projectInput = document.getElementById('notesFilterProject');
    const typeSelect = document.getElementById('notesFilterType');
    const fileInput = document.getElementById('notesFilterFile');
    const chkAncestors = document.getElementById('notesCheckAncestors');
    const chkChildren = document.getElementById('notesCheckChildren');
    const userInput = document.getElementById('notesInputUserId');

    let projectVal = projectInput ? projectInput.value.trim() : '';
    if (projectVal.toLowerCase() === 'all projects') projectVal = '';

    const isHygieneCategory = ['expired', 'conflicts', 'overlaps'].includes(activeNotesCategory);

    const params = new URLSearchParams();
    if (scopeSelect && scopeSelect.value) {
      params.set('scope', scopeSelect.value);
    } else if (activeNotesCategory === 'unknown') {
      params.set('scope', 'unknown');
    }
    if (projectVal) params.set('project_id', projectVal);
    params.set('include_ancestors', chkAncestors ? (chkAncestors.checked ? 'true' : 'false') : 'true');
    params.set('include_children', chkChildren && chkChildren.checked ? 'true' : 'false');
    if (userInput && userInput.value.trim()) params.set('user_id', userInput.value.trim());

    if (typeSelect && typeSelect.value) {
      params.set('type', typeSelect.value);
    } else if (activeNotesCategory === 'memories') {
      ['fact', 'architecture', 'pattern', 'workflow', 'preference'].forEach((t) => params.append('type', t));
    } else if (activeNotesCategory === 'lessons') {
      ['lesson', 'bug'].forEach((t) => params.append('type', t));
    }

    if (fileInput && fileInput.value.trim()) params.set('file_path', fileInput.value.trim());
    params.set('limit', isHygieneCategory ? '200' : '50');

    const hygieneParams = new URLSearchParams();
    if (projectVal) hygieneParams.set('project_id', projectVal);
    hygieneParams.set('include_ancestors', chkAncestors ? (chkAncestors.checked ? 'true' : 'false') : 'true');
    hygieneParams.set('include_children', chkChildren && chkChildren.checked ? 'true' : 'false');
    if (userInput && userInput.value.trim()) hygieneParams.set('user_id', userInput.value.trim());
    hygieneParams.set('limit', '200');

    renderProjectCarousel();

    const listContainer = document.getElementById('notesListContainer');
    const cacheKey = params.toString() || 'default';
    const isDefaultNotesQuery = !scopeSelect?.value && activeNotesCategory === 'all' && !projectVal && !typeSelect?.value && !fileInput?.value.trim() && !userInput?.value.trim() && (chkAncestors?.checked !== false) && !chkChildren?.checked;
    const cachedNotes = swrCache.notes.get(cacheKey) || (isDefaultNotesQuery ? swrCache.notes.get('default') : null);
    if (cachedNotes) {
      renderNotesList(cachedNotes, scopeSelect ? scopeSelect.value : '', true, latestNotesHygiene);
    } else if (listContainer) {
      listContainer.replaceChildren(
        createSkeletonLoader('list', 3, 'Loading notes...')
      );
    }

    try {
      const [resp, hygieneResp] = await Promise.all([
        apiFetch('/notes?' + params.toString()),
        apiFetch('/notes/hygiene?' + hygieneParams.toString()).catch(() => null)
      ]);
      if (!resp.ok) throw new Error('Notes query failed: ' + resp.status);
      const notes = await resp.json();
      if (hygieneResp && hygieneResp.ok) {
        latestNotesHygiene = await hygieneResp.json().catch(() => null);
      } else {
        latestNotesHygiene = null;
      }
      updateHygienePillCounts(latestNotesHygiene);
      swrCache.notes.set(cacheKey, notes);
      if (isDefaultNotesQuery) swrCache.notes.set('default', notes);
      renderNotesList(notes, scopeSelect ? scopeSelect.value : '', false, latestNotesHygiene);
    } catch (err) {
      if (listContainer && !cachedNotes) {
        listContainer.replaceChildren(
          el('div', { className: 'toast toast-rose', style: { position: 'static' } },
            el('span', {}, 'Error: ' + err.message)
          )
        );
      }
    }
  }

  function renderNotesTab() {
    applyNotesFilter();
  }

  function renderNotesList(notes, activeScopeFilter, isStaleRevalidating = false, hygieneReport = latestNotesHygiene) {
    const listContainer = document.getElementById('notesListContainer');
    const repairBanner = document.getElementById('repairBannerContainer');
    const hygieneBanner = document.getElementById('hygieneBannerContainer');
    if (!listContainer || !repairBanner) return;

    const hygieneIndex = buildHygieneIndex(hygieneReport);
    const displayedNotes = filterNotesForHygieneCategory(notes, hygieneIndex);

    if (hygieneBanner) {
      hygieneBanner.replaceChildren();
      const hCounts = hygieneReport && hygieneReport.counts ? hygieneReport.counts : null;
      if (hCounts && hCounts.total > 0) {
        const summaryBadges = el('div', { className: 'hygiene-banner-summary' },
          el('strong', { style: { color: 'var(--text-primary)' } }, 'NOTE HYGIENE:')
        );
        if (hCounts.expired > 0) {
          summaryBadges.appendChild(createBadge(hCounts.expired + ' EXPIRED', 'rose', true));
        }
        if (hCounts.sibling_head_conflicts > 0) {
          summaryBadges.appendChild(createBadge(hCounts.sibling_head_conflicts + ' SIBLING CONFLICTS', 'rose', true));
        }
        if (hCounts.potential_overlaps > 0) {
          summaryBadges.appendChild(createBadge(hCounts.potential_overlaps + ' POTENTIAL OVERLAPS', 'amber', true));
        }

        const quickActions = el('div', { className: 'hygiene-banner-actions' });
        const addQuickFilterBtn = (label, cat) => {
          quickActions.appendChild(el('button', {
            type: 'button',
            className: activeNotesCategory === cat ? 'btn btn-primary' : 'btn',
            onClick: () => {
              activeNotesCategory = cat;
              updateNotesCategoryPills();
              applyNotesFilter();
            }
          }, label));
        };
        if (hCounts.expired > 0) addQuickFilterBtn('View Expired', 'expired');
        if (hCounts.sibling_head_conflicts > 0) addQuickFilterBtn('View Conflicts', 'conflicts');
        if (hCounts.potential_overlaps > 0) addQuickFilterBtn('View Overlaps', 'overlaps');
        if (['expired', 'conflicts', 'overlaps'].includes(activeNotesCategory)) {
          addQuickFilterBtn('Show All', 'all');
        }

        hygieneBanner.appendChild(el('div', { className: 'hygiene-banner' }, summaryBadges, quickActions));
      }
    }

    if (Array.isArray(notes)) {
      let anyAdded = false;
      notes.forEach((note) => {
        if (note.project_id && !knownProjects.has(note.project_id)) {
          knownProjects.set(note.project_id, { notes_count: 1, total: 1 });
          anyAdded = true;
        }
      });
      if (anyAdded) {
        notifyDropdowns();
      }
    }

    repairBanner.replaceChildren();

    if (isStaleRevalidating) {
      repairBanner.appendChild(
        el('div', { style: { marginBottom: '8px' } },
          el('span', { className: 'swr-updating-badge', textContent: 'updating' })
        )
      );
    }

    if (activeScopeFilter === 'unknown') {
      const wrenchIcon = createSvgIcon('wrench');
      wrenchIcon.style.color = 'var(--accent-amber)';
      const banner = el('div', {
        className: 'warning-banner',
        style: { borderRadius: '8px', marginBottom: '16px', backgroundColor: 'var(--accent-amber-bg)', borderColor: 'var(--accent-amber-border)' }
      },
        el('div', { className: 'warning-banner-text' },
          wrenchIcon,
          el('div', {},
            el('strong', { style: { color: 'var(--accent-amber)' } }, 'REPAIR QUEUE (Legacy Unscoped Notes): '),
            'These records were imported without a project tag. Under Rule 4, use the inline controls below to assign each note to its proper project or mark as global.'
          )
        )
      );
      repairBanner.appendChild(banner);
    }

    listContainer.replaceChildren();

    if (!displayedNotes || displayedNotes.length === 0) {
      listContainer.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } },
          'No notes match the current filters.'
        )
      );
      return;
    }

    const buildNoteScopeBadge = (sVal, pVal) => createBadge(
      sVal === 'unknown' ? 'UNKNOWN (NEEDS SCOPE)' : (sVal + (pVal ? ': ' + pVal : '')),
      sVal === 'unknown' ? 'rose' : (sVal === 'project' ? 'emerald' : 'subtle'),
      true,
      null
    );

    displayedNotes.forEach((note) => {
      const card = el('div', { className: 'result-card', id: 'noteCard_' + note.id });
      const isExpired = hygieneIndex.expiredIds.has(note.id) || isNoteExpiredNow(note);
      const siblingConflict = hygieneIndex.conflictByNoteId.get(note.id) || null;
      const potentialOverlaps = hygieneIndex.overlapsByNoteId.get(note.id) || [];

      // Note Header
      const typeVariant = note.type === 'bug' ? 'rose' : (['lesson', 'workflow', 'pattern'].includes(note.type) ? 'amber' : 'subtle');
      const typeBadge = createBadge(note.type.toUpperCase(), typeVariant, true);
      let scopeBadge = buildNoteScopeBadge(note.scope, note.project_id);

      // Inline Scope Repair Widget (Hidden by default; consistent control heights: 38px)
      const repairWidget = el('div', {
        className: 'scope-repair-widget hidden'
      });

      // Pencil edit button to toggle scope editing with blurred icon swap (edit <-> close)
      const editIcon = createSvgIcon('edit');
      editIcon.style.width = '14px';
      editIcon.style.height = '14px';
      const btnEditScope = el('button', {
        type: 'button',
        className: 'btn-icon-edit',
        title: 'Edit Scope',
        'aria-label': 'Edit Scope',
        'aria-expanded': 'false',
        onClick: (e) => {
          e.stopPropagation();
          const isHidden = repairWidget.classList.contains('hidden');
          if (isHidden) {
            repairWidget.classList.remove('hidden');
            btnEditScope.classList.add('active');
            btnEditScope.setAttribute('aria-expanded', 'true');
            swapIconWithBlur(btnEditScope, null, 'close');
            if (scopeSelect.value === 'project') {
              projInput.focus();
            }
          } else {
            repairWidget.classList.add('hidden');
            btnEditScope.classList.remove('active');
            btnEditScope.setAttribute('aria-expanded', 'false');
            swapIconWithBlur(btnEditScope, null, 'edit');
            projCtrl.close();
          }
        }
      }, el('span', { className: 'icon-swap-slot icon-swap-in' }, editIcon));

      const headerMetaGroup = el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        typeBadge,
        scopeBadge,
        createMatchTierBadge(note.match_tier)
      );
      if (isExpired) {
        const expBadge = createBadge('EXPIRED', 'rose', true);
        expBadge.title = 'Retired / past valid_until (' + note.valid_until + '). Excluded from /inject.';
        headerMetaGroup.appendChild(expBadge);
      }
      if (siblingConflict) {
        const confBadge = createBadge('SIBLING CONFLICT', 'rose', true);
        confBadge.title = 'Active sibling head sharing supersedes parent ' + siblingConflict.parent_id + ' with: ' + siblingConflict.peer_ids.join(', ');
        headerMetaGroup.appendChild(confBadge);
      }
      if (potentialOverlaps.length > 0) {
        const ovBadge = createBadge('POTENTIAL OVERLAP (' + potentialOverlaps.length + ')', 'amber', true);
        ovBadge.title = potentialOverlaps.map((o) => o.other_title + ' [' + o.shared_files.join(', ') + ']').join('; ');
        headerMetaGroup.appendChild(ovBadge);
      }
      headerMetaGroup.appendChild(btnEditScope);
      headerMetaGroup.appendChild(el('span', { className: 'code-pill' }, 'v' + note.version));
      headerMetaGroup.appendChild(el('span', { className: 'text-muted', style: { fontSize: '12px' } }, formatTimestamp(note.created_at)));

      const header = el('div', { className: 'result-header' },
        headerMetaGroup,
        el('span', { className: 'code-pill text-mono' }, note.id)
      );

      // Title & Content
      const titleEl = el('div', { className: 'result-title', textContent: note.title });
      const contentEl = el('div', { className: 'result-body', textContent: note.content });

      // Hygiene context lines (strictly textContent, zero innerHTML)
      const hygieneLines = [];
      if (siblingConflict) {
        hygieneLines.push(createProvenanceLine(
          'sibling-head conflict: parent ' + siblingConflict.parent_id + ' has concurrent active heads (' + siblingConflict.peer_ids.join(', ') + ')'
        ));
      }
      if (potentialOverlaps.length > 0) {
        const summaryText = potentialOverlaps
          .slice(0, 3)
          .map((o) => '"' + o.other_title + '" (' + o.shared_files.join(', ') + ')')
          .join('; ');
        const extra = potentialOverlaps.length > 3 ? (' +' + (potentialOverlaps.length - 3) + ' more') : '';
        hygieneLines.push(createProvenanceLine('potential overlap: ' + summaryText + extra));
      }

      // Relations & Temporal Metadata
      const tagList = el('div', { className: 'tag-list', style: { marginBottom: '0' } });
      if (Array.isArray(note.concepts)) {
        note.concepts.forEach((c) => tagList.appendChild(createBadge('#' + c, 'subtle', true)));
      }
      if (Array.isArray(note.files)) {
        note.files.forEach((f) => tagList.appendChild(createBadge(f, 'subtle', true, 'folder')));
      }
      if (note.event_at) {
        tagList.appendChild(createBadge('event: ' + formatTimestamp(note.event_at), 'subtle', true));
      }
      if (note.valid_from) {
        tagList.appendChild(createBadge('from: ' + formatTimestamp(note.valid_from), 'subtle', true));
      }
      if (note.valid_until) {
        tagList.appendChild(createBadge('until: ' + formatTimestamp(note.valid_until), isExpired ? 'rose' : 'amber', true));
      }
      if (note.user_id) {
        tagList.appendChild(createBadge('user: ' + note.user_id, 'subtle', true));
      }

      const scopeSelect = el('select', { className: 'form-select', 'aria-label': 'Repair note scope' },
        el('option', { value: 'project', selected: note.scope === 'project' }, 'Assign to Project'),
        el('option', { value: 'global', selected: note.scope === 'global' }, 'Mark Global'),
        el('option', { value: 'unknown', selected: note.scope === 'unknown' }, 'Keep Unknown')
      );

      const projWrapper = el('div', { className: 'searchable-dropdown' });
      const projInput = el('input', {
        type: 'text',
        className: 'form-input input-w-180-pr',
        'aria-label': 'Project ID for scope repair',
        placeholder: 'Select or type project...',
        value: note.project_id || ''
      });
      projWrapper.appendChild(projInput);

      const projCtrl = attachSearchableProjectDropdown(projWrapper, projInput, {
        includeAllOption: false,
        onSelect: (selectedPid) => {
          projInput.value = selectedPid;
        }
      });

      scopeSelect.addEventListener('change', () => {
        const isProj = scopeSelect.value === 'project';
        projWrapper.style.display = isProj ? 'inline-flex' : 'none';
        if (isProj) {
          projInput.focus();
        } else {
          projCtrl.close();
        }
      });
      projWrapper.style.display = note.scope === 'project' ? 'inline-flex' : 'none';

      const btnSaveScope = el('button', {
        type: 'button',
        className: 'btn btn-primary',
        onClick: async () => {
          const prevScope = note.scope;
          const prevProj = note.project_id || null;
          const newScope = scopeSelect.value;
          const newProj = newScope === 'project' ? projInput.value.trim() : null;

          if (newScope === 'project' && !newProj) {
            showToast('Project slug is required when scope is project', 'amber');
            return;
          }

          // Optimistic UI update immediately, reconcile with server after
          const optimisticBadge = buildNoteScopeBadge(newScope, newProj);
          card.setAttribute('data-optimistic', 'true');
          headerMetaGroup.replaceChild(optimisticBadge, scopeBadge);
          scopeBadge = optimisticBadge;

          try {
            btnSaveScope.disabled = true;
            btnSaveScope.textContent = 'Saving...';
            const resp = await apiFetch('/notes/' + encodeURIComponent(note.id) + '/scope', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ scope: newScope, projectId: newProj })
            });

            if (!resp.ok) {
              const err = await resp.json().catch(() => ({}));
              throw new Error(err.error?.message || 'Failed to update scope');
            }

            note.scope = newScope;
            note.project_id = newProj;
            card.removeAttribute('data-optimistic');

            if (newProj && !knownProjects.has(newProj)) {
              knownProjects.set(newProj, { notes_count: 1, total: 1 });
              notifyDropdowns();
            }

            showUndoToast('Scope updated for note ' + note.id, async () => {
              const revertResp = await apiFetch('/notes/' + encodeURIComponent(note.id) + '/scope', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ scope: prevScope, projectId: prevProj })
              });
              if (revertResp.ok) {
                showToast('Reverted scope change for ' + note.id, 'emerald', 2500);
                fetchStats();
                applyNotesFilter();
              }
            });
            fetchStats();
            applyNotesFilter();
          } catch (err) {
            // Rollback optimistic update on failure
            const rollbackBadge = buildNoteScopeBadge(prevScope, prevProj);
            headerMetaGroup.replaceChild(rollbackBadge, scopeBadge);
            scopeBadge = rollbackBadge;
            card.removeAttribute('data-optimistic');
            showToast('Error: ' + err.message, 'rose');
            btnSaveScope.disabled = false;
            btnSaveScope.textContent = 'Assign Scope';
          }
        }
      }, 'Assign Scope');

      repairWidget.appendChild(el('span', { className: 'text-muted form-label-inline' }, 'RULE 4 SCOPE:'));
      repairWidget.appendChild(scopeSelect);
      repairWidget.appendChild(projWrapper);
      repairWidget.appendChild(btnSaveScope);

      // Hygiene Actions: Supersede (fork-guarded) & Retire / Undo Retire
      const btnSupersede = el('button', {
        type: 'button',
        className: 'btn',
        title: 'Create a superseding version of this note (Rule 5)',
        onClick: () => openSupersedeNoteModal(note)
      }, 'Supersede');

      const btnRetire = el('button', {
        type: 'button',
        className: isExpired ? 'btn btn-emerald' : 'btn btn-amber',
        title: isExpired
          ? 'Clear valid_until so this note is active and eligible for /inject again'
          : 'Retire note by setting valid_until to now (excludes from /inject without deleting)',
        onClick: async () => {
          const prevValidUntil = note.valid_until || null;
          btnRetire.disabled = true;
          btnRetire.textContent = isExpired ? 'Restoring...' : 'Retiring...';
          try {
            const payload = isExpired ? { valid_until: null } : {};
            const resp = await apiFetch('/dashboard/api/notes/' + encodeURIComponent(note.id) + '/retire', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload)
            });
            if (!resp.ok) {
              const err = await resp.json().catch(() => ({}));
              throw new Error(err.error?.message || 'Retire action failed: ' + resp.status);
            }
            swrCache.notes.clear();
            if (isExpired) {
              showToast('Restored note ' + note.id, 'emerald', 2500);
            } else {
              showUndoToast('Retired note ' + note.id, async () => {
                const undoResp = await apiFetch('/dashboard/api/notes/' + encodeURIComponent(note.id) + '/retire', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ valid_until: prevValidUntil, restore: true })
                });
                const undoData = undoResp.ok ? await undoResp.json().catch(() => null) : null;
                const restoredValidUntil = undoData && undoData.note ? (undoData.note.valid_until || null) : undefined;
                if (undoResp.ok && restoredValidUntil === prevValidUntil) {
                  swrCache.notes.clear();
                  showToast('Reverted retirement for ' + note.id, 'emerald', 2500);
                  fetchStats();
                  applyNotesFilter();
                } else {
                  showToast('Failed to revert retirement for ' + note.id, 'rose');
                }
              });
            }
            fetchStats();
            applyNotesFilter();
          } catch (err) {
            showToast('Error: ' + err.message, 'rose');
            btnRetire.disabled = false;
            btnRetire.textContent = isExpired ? 'Undo Retire' : 'Retire';
          }
        }
      }, isExpired ? 'Undo Retire' : 'Retire');

      const actionRow = el('div', { className: 'note-card-actions' },
        btnSupersede,
        btnRetire
      );

      card.appendChild(header);
      card.appendChild(titleEl);
      card.appendChild(contentEl);
      hygieneLines.forEach((line) => card.appendChild(line));
      if (tagList.children.length > 0) card.appendChild(tagList);
      card.appendChild(actionRow);
      card.appendChild(repairWidget);

      listContainer.appendChild(card);
    });
  }

  // Supersede Note Modal Form (Rule 5 fork-guarded via /dashboard/api/notes/:id/supersede)
  function openSupersedeNoteModal(parentNote) {
    const typeSelect = el('select', { id: 'supersedeNoteType', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'fact', selected: parentNote.type === 'fact' }, 'fact'),
      el('option', { value: 'architecture', selected: parentNote.type === 'architecture' }, 'architecture'),
      el('option', { value: 'pattern', selected: parentNote.type === 'pattern' }, 'pattern'),
      el('option', { value: 'workflow', selected: parentNote.type === 'workflow' }, 'workflow'),
      el('option', { value: 'bug', selected: parentNote.type === 'bug' }, 'bug'),
      el('option', { value: 'lesson', selected: parentNote.type === 'lesson' }, 'lesson'),
      el('option', { value: 'preference', selected: parentNote.type === 'preference' }, 'preference')
    );

    const titleInput = el('input', {
      id: 'supersedeNoteTitle',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: parentNote.title || ''
    });

    const contentTextarea = el('textarea', {
      id: 'supersedeNoteContent',
      className: 'form-textarea',
      value: parentNote.content || ''
    });
    contentTextarea.value = parentNote.content || '';

    const conceptsInput = el('input', {
      id: 'supersedeNoteConcepts',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: Array.isArray(parentNote.concepts) ? parentNote.concepts.join(', ') : ''
    });

    const filesInput = el('input', {
      id: 'supersedeNoteFiles',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: Array.isArray(parentNote.files) ? parentNote.files.join(', ') : ''
    });

    const validUntilInput = el('input', {
      id: 'supersedeNoteValidUntil',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Leave empty for active note (no expiry)'
    });

    const bodyNodes = [
      createProvenanceLine('Superseding ' + parentNote.id + ' (v' + parentNote.version + ' -> v' + (Number(parentNote.version || 1) + 1) + ')'),
      el('div', {},
        el('label', { for: 'supersedeNoteType', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'NOTE TYPE *'),
        typeSelect
      ),
      el('div', {},
        el('label', { for: 'supersedeNoteTitle', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'TITLE *'),
        titleInput
      ),
      el('div', {},
        el('label', { for: 'supersedeNoteContent', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'CONTENT *'),
        contentTextarea
      ),
      el('div', {},
        el('label', { for: 'supersedeNoteConcepts', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'CONCEPTS'),
        conceptsInput
      ),
      el('div', {},
        el('label', { for: 'supersedeNoteFiles', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'FILES TOUCHED'),
        filesInput
      ),
      el('div', {},
        el('label', { for: 'supersedeNoteValidUntil', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'VALID UNTIL (OPTIONAL)'),
        validUntilInput
      )
    ];

    showModal('Supersede Curated Note (Rule 5)', bodyNodes, [
      {
        label: 'Publish New Version',
        variant: 'primary',
        onClick: async (e, close) => {
          const title = titleInput.value.trim();
          const content = contentTextarea.value.trim();
          if (!title || !content) {
            showToast('Title and content are required', 'amber');
            return;
          }
          const concepts = conceptsInput.value.split(',').map((s) => s.trim()).filter(Boolean);
          const files = filesInput.value.split(',').map((s) => s.trim()).filter(Boolean);
          const validUntilVal = validUntilInput.value.trim() || null;
          const submitBtn = e && e.currentTarget ? e.currentTarget : null;

          try {
            if (submitBtn) {
              submitBtn.disabled = true;
              submitBtn.textContent = 'Publishing...';
            }
            const resp = await apiFetch('/dashboard/api/notes/' + encodeURIComponent(parentNote.id) + '/supersede', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                type: typeSelect.value,
                title,
                content,
                concepts,
                files,
                valid_until: validUntilVal
              })
            });

            if (resp.status === 409) {
              const err = await resp.json().catch(() => ({}));
              showToast(err.error?.message || 'Note was already superseded — refreshing list.', 'amber');
              close();
              swrCache.notes.clear();
              applyNotesFilter();
              return;
            }
            if (!resp.ok) {
              const err = await resp.json().catch(() => ({}));
              throw new Error(err.error?.message || 'Supersede failed: ' + resp.status);
            }

            swrCache.notes.clear();
            showToast('Published superseding note version.', 'emerald');
            close();
            fetchStats();
            applyNotesFilter();
          } catch (err) {
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Publish New Version';
            }
            showToast('Error superseding note: ' + err.message, 'rose');
          }
        }
      }
    ]);
  }

  // Create Note Modal Form (Enforces Rule 4 explicitly)
  function openCreateNoteModal() {
    const scopeSelect = el('select', { id: 'createNoteScope', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'project', selected: true }, 'project (requires projectId)'),
      el('option', { value: 'global' }, 'global (applies everywhere)'),
      el('option', { value: 'unknown' }, 'unknown (unspecified scope)')
    );

    const projWrapper = el('div', { className: 'searchable-dropdown flex-1', style: { width: '100%' } });
    const projectInput = el('input', {
      id: 'createNoteProject',
      type: 'text',
      className: 'form-input input-w-full-pr',
      'aria-label': 'Project ID',
      placeholder: 'Project ID (e.g. example-app, demo-project)...'
    });
    projWrapper.appendChild(projectInput);
    attachSearchableProjectDropdown(projWrapper, projectInput, {
      includeAllOption: false
    });

    scopeSelect.addEventListener('change', () => {
      const isProj = scopeSelect.value === 'project';
      projectInput.disabled = !isProj;
      if (!isProj) {
        projectInput.value = '';
      }
    });

    const typeSelect = el('select', { id: 'createNoteType', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'fact' }, 'fact'),
      el('option', { value: 'architecture' }, 'architecture'),
      el('option', { value: 'pattern' }, 'pattern'),
      el('option', { value: 'workflow' }, 'workflow'),
      el('option', { value: 'bug' }, 'bug'),
      el('option', { value: 'lesson' }, 'lesson'),
      el('option', { value: 'preference' }, 'preference')
    );

    const titleInput = el('input', {
      id: 'createNoteTitle',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Note Title...'
    });

    const contentTextarea = el('textarea', {
      id: 'createNoteContent',
      className: 'form-textarea',
      placeholder: 'Curated knowledge content (will never be auto-deleted)...'
    });

    const conceptsInput = el('input', {
      id: 'createNoteConcepts',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Concepts (comma-separated, e.g. sqlite, schema, migrations)'
    });

    const filesInput = el('input', {
      id: 'createNoteFiles',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Files touched (comma-separated paths, e.g. src/lib/db.ts)'
    });

    const userIdInput = el('input', {
      id: 'createNoteUserId',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Optional user_id (e.g. user-alice)'
    });

    const eventAtInput = el('input', {
      id: 'createNoteEventAt',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Optional ISO timestamp (e.g. 2026-11-22T15:00:00Z)'
    });

    const validFromInput = el('input', {
      id: 'createNoteValidFrom',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Optional ISO start (e.g. 2026-11-01T00:00:00Z)'
    });

    const validUntilInput = el('input', {
      id: 'createNoteValidUntil',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Optional ISO expiry (e.g. 2026-12-31T23:59:59Z)'
    });

    const bodyNodes = [
      el('div', {},
        el('label', { for: 'createNoteScope', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'RULE 4 SCOPE *'),
        scopeSelect
      ),
      el('div', {},
        el('label', { for: 'createNoteProject', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'PROJECT ID'),
        projWrapper
      ),
      el('div', {},
        el('label', { for: 'createNoteType', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'NOTE TYPE *'),
        typeSelect
      ),
      el('div', {},
        el('label', { for: 'createNoteTitle', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'TITLE *'),
        titleInput
      ),
      el('div', {},
        el('label', { for: 'createNoteContent', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'CONTENT *'),
        contentTextarea
      ),
      el('div', {},
        el('label', { for: 'createNoteConcepts', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'CONCEPTS (OPTIONAL)'),
        conceptsInput
      ),
      el('div', {},
        el('label', { for: 'createNoteFiles', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'FILES TOUCHED (OPTIONAL)'),
        filesInput
      ),
      el('div', {},
        el('label', { for: 'createNoteUserId', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'USER ID (OPTIONAL)'),
        userIdInput
      ),
      el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '8px' } },
        el('div', {},
          el('label', { for: 'createNoteEventAt', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'EVENT AT (OPTIONAL)'),
          eventAtInput
        ),
        el('div', {},
          el('label', { for: 'createNoteValidFrom', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'VALID FROM (OPTIONAL)'),
          validFromInput
        ),
        el('div', {},
          el('label', { for: 'createNoteValidUntil', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'VALID UNTIL (OPTIONAL)'),
          validUntilInput
        )
      )
    ];

    showModal('Create Long-Term Memory (Rule 4 Explicit Scope)', bodyNodes, [
      {
        label: 'Commit Note',
        variant: 'primary',
        onClick: async (_e, close) => {
          const scope = scopeSelect.value;
          const projectId = scope === 'project' ? projectInput.value.trim() : null;
          const type = typeSelect.value;
          const title = titleInput.value.trim();
          const content = contentTextarea.value.trim();
          const userIdVal = userIdInput.value.trim() || undefined;
          const eventAtVal = eventAtInput.value.trim() || undefined;
          const validFromVal = validFromInput.value.trim() || undefined;
          const validUntilVal = validUntilInput.value.trim() || undefined;

          if (scope === 'project' && !projectId) {
            showToast('projectId is required when scope is project', 'amber');
            return;
          }
          if (!title || !content) {
            showToast('Title and content are required', 'amber');
            return;
          }

          const concepts = conceptsInput.value.split(',').map((s) => s.trim()).filter(Boolean);
          const files = filesInput.value.split(',').map((s) => s.trim()).filter(Boolean);
          const submitBtn = _e && _e.currentTarget ? _e.currentTarget : null;

          // Optimistic note card while POST /notes is in flight
          const listContainer = document.getElementById('notesListContainer');
          const provScope = scope === 'project' && projectId ? ('project/' + projectId) : scope;
          const optCard = el('div', {
            className: 'result-card',
            'data-optimistic': 'true',
            style: { borderColor: 'var(--accent-emerald-border)', borderStyle: 'dashed' }
          },
            el('div', { className: 'result-header' },
              el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                createBadge(type.toUpperCase(), type === 'bug' ? 'rose' : (type === 'lesson' ? 'amber' : 'subtle'), true),
                createBadge(scope + (projectId ? ': ' + projectId : ''), scope === 'project' ? 'emerald' : (scope === 'unknown' ? 'rose' : 'subtle'), true)
              ),
              el('span', { className: 'code-pill text-mono' }, 'pending')
            ),
            el('div', { className: 'result-title', textContent: title }),
            el('div', { className: 'result-body', textContent: content }),
            createProvenanceLine('provenance: ' + provScope + ' · v1 · pending · ' + formatTimestamp(Math.floor(Date.now() / 1000)))
          );
          if (listContainer) {
            listContainer.prepend(optCard);
          }

          try {
            if (submitBtn) {
              submitBtn.disabled = true;
              submitBtn.textContent = 'Saving...';
            }
            const resp = await apiFetch('/notes', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                scope,
                project_id: projectId,
                type,
                title,
                content,
                concepts,
                files,
                user_id: userIdVal,
                event_at: eventAtVal,
                valid_from: validFromVal,
                valid_until: validUntilVal
              })
            });

            if (!resp.ok) {
              const err = await resp.json().catch(() => ({}));
              throw new Error(err.error?.message || 'Create note failed: ' + resp.status);
            }

            optCard.removeAttribute('data-optimistic');
            optCard.style.borderColor = '';
            optCard.style.borderStyle = '';
            swrCache.notes.clear();
            showToast('Note saved.', 'emerald');
            close();
            fetchStats();
            applyNotesFilter();
          } catch (err) {
            if (optCard.parentElement) optCard.remove();
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Commit Note';
            }
            showToast('Error creating note: ' + err.message, 'rose');
          }
        }
      }
    ]);
  }

  // Tab 4: Trajectories & Observations
  function showTrajectoryModal(t) {
    const isSuccess = t.success === 1;
    const isUnknown = t.success === null || t.success === undefined;
    const outcomeBadge = isUnknown
      ? createBadge('UNKNOWN', 'amber', true)
      : createBadge(isSuccess ? 'SUCCESS' : 'FAILED', isSuccess ? 'emerald' : 'rose', true);

    const bodyNodes = [
      el('div', { className: 'inspector-grid' },
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'TRAJECTORY ID'),
          el('div', { className: 'inspector-value text-mono', style: { color: 'var(--accent-emerald)' } }, t.id)
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'OUTCOME'),
          el('div', { className: 'inspector-value' }, outcomeBadge)
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'SCOPE & PROJECT'),
          el('div', { className: 'inspector-value' },
            createBadge(t.scope + (t.project_id ? ': ' + t.project_id : ''), 'subtle', true)
          )
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'TASK TYPE'),
          el('div', { className: 'inspector-value' },
            el('span', { className: 'code-pill' }, t.task_type || 'unknown')
          )
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'DURATION'),
          el('div', { className: 'inspector-value text-mono' }, (t.duration_ms || 0) + ' ms')
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'RECORDED AT'),
          el('div', { className: 'inspector-value' }, formatTimestamp(t.created_at))
        )
      ),
      el('div', { style: { marginBottom: '16px' } },
        el('div', { className: 'inspector-label' }, 'DESCRIPTION / PROMPT'),
        el('div', { className: 'inspector-code-block' }, t.description || '(no description)')
      ),
      el('div', {},
        el('div', { className: 'inspector-label' }, 'RESULT / OUTCOME SUMMARY'),
        el('div', { className: 'inspector-code-block' }, t.result || '(no result recorded)')
      ),
      createProvenanceLine('scope: ' + (t.scope || 'unknown') + (t.project_id ? '/' + t.project_id : '') + ' · id: ' + t.id + ' · recorded: ' + formatTimestamp(t.created_at))
    ];

    showModal('Trajectory Inspector · ' + t.id, bodyNodes);
  }

  function showObservationModal(obs) {
    const isFailed = obs.failed === 1;
    const bodyNodes = [
      el('div', { className: 'inspector-grid' },
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'OBSERVATION ID'),
          el('div', { className: 'inspector-value text-mono', style: { color: 'var(--accent-emerald)' } }, obs.id)
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'STATUS / OUTCOME'),
          el('div', { className: 'inspector-value' },
            createBadge(isFailed ? 'FAILED' : 'SUCCESS / OK', isFailed ? 'rose' : 'emerald', true)
          )
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'SCOPE & PROJECT'),
          el('div', { className: 'inspector-value' },
            createBadge(obs.scope + (obs.project_id ? ': ' + obs.project_id : ''), 'subtle', true)
          )
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'KIND / TOOL'),
          el('div', { className: 'inspector-value' },
            el('span', { className: 'code-pill', style: { color: 'var(--text-primary)' } }, obs.tool_name || obs.kind || 'unknown')
          )
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'FILE PATH'),
          el('div', { className: 'inspector-value' },
            obs.file_path ? el('span', { className: 'code-pill' }, obs.file_path) : el('span', { className: 'text-muted' }, 'None')
          )
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'SESSION ID'),
          el('div', { className: 'inspector-value text-mono' }, obs.session_id || el('span', { className: 'text-muted' }, 'N/A'))
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'DURATION'),
          el('div', { className: 'inspector-value text-mono' }, (obs.duration_ms || 0) + ' ms')
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'RECORDED AT'),
          el('div', { className: 'inspector-value' }, formatTimestamp(obs.created_at))
        )
      ),
      el('div', { style: { marginBottom: '16px' } },
        el('div', { className: 'inspector-label' }, 'INPUT / PROMPT'),
        el('div', { className: 'inspector-code-block' }, obs.input || '(empty input)')
      ),
      el('div', {},
        el('div', { className: 'inspector-label', style: { color: isFailed ? 'var(--accent-rose)' : 'var(--text-muted)' } }, 'OUTPUT / EXECUTION RESULT'),
        el('div', {
          className: 'inspector-code-block',
          style: isFailed ? { color: 'var(--accent-rose)', borderColor: 'var(--accent-rose-border)' } : {}
        }, obs.output || '(empty output)')
      ),
      createProvenanceLine('scope: ' + (obs.scope || 'unknown') + (obs.project_id ? '/' + obs.project_id : '') + (obs.session_id ? ' · session: ' + obs.session_id : '') + ' · recorded: ' + formatTimestamp(obs.created_at))
    ];

    showModal('Observation Inspector · ' + obs.id, bodyNodes);
  }

  function showObservationNotFoundModal(recordId, recordType = 'observation') {
    const alertIcon = createSvgIcon('alert');
    alertIcon.style.color = 'var(--accent-rose)';
    const bodyNodes = [
      el('div', {
        className: 'warning-banner',
        style: {
          borderRadius: '8px',
          marginBottom: '16px',
          backgroundColor: 'var(--accent-rose-bg)',
          borderColor: 'var(--accent-rose-border)'
        }
      },
        el('div', { className: 'warning-banner-text' },
          alertIcon,
          el('div', {},
            el('strong', { style: { color: 'var(--accent-rose)', display: 'block', marginBottom: '4px' } },
              'Observation ' + recordId + ' not found in active store (may have been archived or cleaned up)'
            ),
            el('span', { className: 'text-muted', style: { fontSize: '12px' } },
              'The cited record ID does not exist in the active observations table.'
            )
          )
        )
      ),
      el('div', { className: 'inspector-grid' },
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'CITED RECORD ID'),
          el('div', { className: 'inspector-value text-mono', style: { color: 'var(--accent-rose)' } }, recordId)
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'RECORD TYPE'),
          el('div', { className: 'inspector-value' },
            createBadge((recordType || 'observation').toUpperCase(), 'subtle', true)
          )
        ),
        el('div', { className: 'inspector-field' },
          el('div', { className: 'inspector-label' }, 'HTTP STATUS'),
          el('div', { className: 'inspector-value' },
            createBadge('404 NOT FOUND', 'rose', true)
          )
        )
      ),
      el('div', {
        style: {
          backgroundColor: 'var(--bg-subtle)',
          padding: '14px 16px',
          borderRadius: '8px',
          border: '1px solid var(--border-color)',
          fontSize: '14px',
          lineHeight: '1.6',
          color: 'var(--text-secondary)'
        }
      },
        el('strong', { style: { color: 'var(--text-primary)', display: 'block', marginBottom: '6px' } },
          'Why is this observation not found?'
        ),
        el('ul', { style: { paddingLeft: '20px', margin: 0 } },
          el('li', { style: { marginBottom: '4px' } },
            'Rule 6 derived summaries cite machine observations as evidence. If this summary originated from an AI conformance fixture (fx1-failure, fx2-success, fx3-sparse), synthetic source IDs are validated during test verification and never committed to the live observation store.'
          ),
          el('li', {},
            'If this was a production tool call, it may have been moved to observations_archive by the background retention sweeper (active observations are archived after 30 days).'
          )
        )
      )
    ];

    showModal('Citation Inspector · ' + recordId, bodyNodes);
  }

  async function inspectCitation(recordId, recordType = 'observation') {
    showToast('Fetching cited ' + (recordType || 'observation') + ': ' + recordId + '...', 'emerald', 2500);

    // 1. Switch to Trajectories tab & Observations subtab
    switchTab('trajectories');

    if (recordType === 'trajectory') {
      switchSubTab('trajectories', recordId);
      try {
        const resp = await apiFetch('/trajectories/' + encodeURIComponent(recordId));
        if (resp.status === 404) {
          showObservationNotFoundModal(recordId, recordType);
          return;
        }
        if (!resp.ok) {
          throw new Error('Server returned HTTP ' + resp.status + ' (' + resp.statusText + ')');
        }
        const traj = await resp.json();
        showTrajectoryModal(traj);
      } catch (err) {
        showToast('Citation fetch failed: ' + err.message, 'rose', 6000);
      }
      return;
    }

    switchSubTab('observations', recordId);

    // 2. Fetch the observation
    try {
      const resp = await apiFetch('/observations/' + encodeURIComponent(recordId));
      if (resp.status === 404) {
        showObservationNotFoundModal(recordId, recordType);
        return;
      }
      if (!resp.ok) {
        throw new Error('Server returned HTTP ' + resp.status + ' (' + resp.statusText + ')');
      }
      const obs = await resp.json();
      showObservationModal(obs);
    } catch (err) {
      showToast('Citation fetch failed: ' + err.message, 'rose', 6000);
    }
  }

  function renderTrajectoriesSubView(highlightId = null) {
    const container = document.getElementById('trajectoriesSubViewContainer');
    if (!container) return;

    container.replaceChildren();

    if (activeSubTab === 'trajectories') {
      renderTrajectoriesTable(container, highlightId);
    } else if (activeSubTab === 'observations') {
      renderObservationsTable(container, highlightId);
    } else if (activeSubTab === 'summaries') {
      renderSummariesList(container);
    }
  }

  function renderTrajectoriesItems(container, list, highlightId = null, isUpdating = false) {
    container.replaceChildren();
    if (isUpdating) {
      container.appendChild(
        el('div', { style: { marginBottom: '8px' } }, el('span', { className: 'swr-updating-badge', textContent: 'updating' }))
      );
    }
    if (!list || list.length === 0) {
      const trajCounts = statsData?.counts?.trajectories || {};
      const archivedCount = trajCounts.archived || 0;
      const emptyIcon = createSvgIcon('layers');
      emptyIcon.style.width = '28px';
      emptyIcon.style.height = '28px';
      const emptyCard = el('div', {
        className: 'result-card',
        style: { padding: '32px 24px', textAlign: 'center', backgroundColor: 'var(--bg-subtle)' }
      },
        el('div', { style: { marginBottom: '12px', color: 'var(--text-muted)' } }, emptyIcon),
        el('h3', { style: { fontSize: '16px', fontWeight: '700', marginBottom: '8px' } }, 'No Active Trajectories Recorded'),
        el('p', { className: 'text-muted', style: { fontSize: '14px', maxWidth: '520px', margin: '0 auto 16px', lineHeight: '1.5' } },
          'Trajectories represent task-level attempts with arithmetic outcome metrics (success rate, duration, and tool count). ' +
          (archivedCount > 0 ? (archivedCount + ' trajectories exist in trajectory_archive (older than 30 days). ') : '') +
          'Use the button below or POST /capture/trajectories to capture task executions.'
        ),
        el('button', {
          className: 'btn btn-emerald',
          onClick: () => openCaptureModal('trajectory')
        }, '+ Capture Test Trajectory')
      );
      container.appendChild(emptyCard);
      return;
    }

    let highlightedRowEl = null;

    const table = el('table', { className: 'data-table' },
      el('thead', {},
        el('tr', {},
          el('th', {}, 'ID'),
          el('th', {}, 'Scope / Project'),
          el('th', {}, 'Task Type'),
          el('th', {}, 'Outcome'),
          el('th', {}, 'Duration'),
          el('th', {}, 'Description & Result'),
          el('th', {}, 'Action')
        )
      ),
      el('tbody', {},
        ...list.map((t) => {
          const isTarget = highlightId && (t.id === highlightId);
          const outcomeBadge =
            t.success === null || t.success === undefined
              ? createBadge('UNKNOWN', 'amber', true)
              : createBadge(t.success === 1 ? 'SUCCESS' : 'FAILED', t.success === 1 ? 'emerald' : 'rose', true);

          const row = el('tr', {
            id: 'traj-row-' + t.id,
            className: isTarget ? 'row-highlight' : '',
            style: { cursor: 'pointer' },
            onClick: () => showTrajectoryModal(t)
          },
            el('td', { className: 'table-cell-nowrap' }, el('span', { className: 'code-pill text-mono' + (isTarget ? ' text-bold' : ''), title: t.id }, formatShortId(t.id))),
            el('td', { className: 'table-cell-nowrap' }, createBadge(t.scope + (t.project_id ? ': ' + t.project_id : ''), 'subtle', true)),
            el('td', { className: 'table-cell-nowrap' }, el('span', { className: 'code-pill' }, t.task_type || 'unknown')),
            el('td', { className: 'table-cell-nowrap' }, outcomeBadge),
            el('td', { className: 'table-cell-nowrap' }, el('span', { className: 'text-mono' }, (t.duration_ms || 0) + 'ms')),
            el('td', { className: 'table-cell-wrap' },
              el('div', { style: { fontWeight: '600', marginBottom: '4px', overflowWrap: 'anywhere', wordBreak: 'break-word' } }, t.description),
              t.result ? el('div', { className: 'text-muted', style: { fontSize: '12px', overflowWrap: 'anywhere', wordBreak: 'break-word' } }, t.result) : null,
              createProvenanceLine('recorded: ' + formatTimestamp(t.created_at) + (t.session_id ? ' · session: ' + t.session_id : ''))
            ),
            el('td', { className: 'table-cell-nowrap' },
              el('button', {
                type: 'button',
                className: 'btn hit-slop',
                style: { height: '28px', padding: '0 8px', fontSize: '12px' },
                onClick: (e) => {
                  e.stopPropagation();
                  showTrajectoryModal(t);
                }
              }, 'Inspect')
            )
          );

          if (isTarget) {
            highlightedRowEl = row;
          }

          return row;
        })
      )
    );

    container.appendChild(el('div', { className: 'table-responsive' }, table));

    if (highlightedRowEl) {
      setTimeout(() => {
        highlightedRowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
    }
  }

  async function renderTrajectoriesTable(container, highlightId = null) {
    if (swrCache.trajectories) {
      renderTrajectoriesItems(container, swrCache.trajectories, highlightId, true);
    } else {
      container.replaceChildren(
        createSkeletonLoader('list', 3, 'Loading trajectories...')
      );
    }

    try {
      const resp = await apiFetch('/trajectories?limit=50');
      if (!resp.ok) throw new Error('Failed to load trajectories: HTTP ' + resp.status);
      const list = await resp.json();
      swrCache.trajectories = list;
      renderTrajectoriesItems(container, list, highlightId, false);
    } catch (err) {
      if (!swrCache.trajectories) {
        container.replaceChildren(
          el('div', { className: 'toast toast-rose', style: { position: 'static' } },
            el('span', {}, 'Error: ' + err.message)
          )
        );
      }
    }
  }

  function renderObservationsItems(container, list, highlightId = null, isUpdating = false) {
    container.replaceChildren();
    if (isUpdating) {
      container.appendChild(
        el('div', { style: { marginBottom: '8px' } }, el('span', { className: 'swr-updating-badge', textContent: 'updating' }))
      );
    }
    if (!list || list.length === 0) {
      const obsCounts = statsData?.counts?.observations || {};
      const archivedCount = obsCounts.archived || 0;
      const emptySearchIcon = createSvgIcon('search');
      emptySearchIcon.style.width = '28px';
      emptySearchIcon.style.height = '28px';
      const emptyCard = el('div', {
        className: 'result-card',
        style: { padding: '32px 24px', textAlign: 'center', backgroundColor: 'var(--bg-subtle)' }
      },
        el('div', { style: { marginBottom: '12px', color: 'var(--text-muted)' } }, emptySearchIcon),
        el('h3', { style: { fontSize: '16px', fontWeight: '700', marginBottom: '8px' } }, 'No Active Observations Recorded'),
        el('p', { className: 'text-muted', style: { fontSize: '14px', maxWidth: '520px', margin: '0 auto 16px', lineHeight: '1.5' } },
          'Observations capture high-volume machine-written tool calls, file edits, and prompts in real time. ' +
          (archivedCount > 0 ? (archivedCount + ' observations exist in observations_archive (older than 30 days). ') : '') +
          'Use the button below or POST /capture/observations to record tool activity.'
        ),
        el('button', {
          className: 'btn btn-emerald',
          onClick: () => openCaptureModal('observation')
        }, '+ Capture Test Observation')
      );
      container.appendChild(emptyCard);
      return;
    }

    let highlightedRowEl = null;

    const table = el('table', { className: 'data-table' },
      el('thead', {},
        el('tr', {},
          el('th', {}, 'ID'),
          el('th', {}, 'Scope / Project'),
          el('th', {}, 'Tool / Kind'),
          el('th', {}, 'File Path'),
          el('th', {}, 'Status'),
          el('th', {}, 'Duration'),
          el('th', {}, 'Preview'),
          el('th', {}, 'Action')
        )
      ),
      el('tbody', {},
        ...list.map((obs) => {
          const isFailed = obs.failed === 1;
          const statusBadge = createBadge(isFailed ? 'FAILED' : 'OK', isFailed ? 'rose' : 'emerald', true);
          const toolStr = obs.tool_name || obs.kind;
          const isTarget = highlightId && (obs.id === highlightId);

          const row = el('tr', {
            id: 'obs-row-' + obs.id,
            className: isTarget ? 'row-highlight' : '',
            style: { cursor: 'pointer' },
            onClick: () => showObservationModal(obs)
          },
            el('td', { className: 'table-cell-nowrap' }, el('span', { className: 'code-pill text-mono' + (isTarget ? ' text-bold' : ''), title: obs.id }, formatShortId(obs.id))),
            el('td', { className: 'table-cell-nowrap' }, createBadge(obs.scope + (obs.project_id ? ': ' + obs.project_id : ''), 'subtle', true)),
            el('td', { className: 'table-cell-nowrap' }, el('span', { className: 'code-pill', style: { color: 'var(--text-primary)' } }, toolStr)),
            el('td', { className: 'table-cell-nowrap' }, obs.file_path ? el('span', { className: 'code-pill code-pill-truncate', title: obs.file_path }, obs.file_path) : el('span', { className: 'text-muted' }, '-')),
            el('td', { className: 'table-cell-nowrap' }, statusBadge),
            el('td', { className: 'table-cell-nowrap' }, el('span', { className: 'text-mono' }, (obs.duration_ms || 0) + 'ms')),
            el('td', { className: 'table-cell-wrap' },
              el('div', { style: { fontSize: '12px', overflowWrap: 'anywhere', wordBreak: 'break-word' } },
                obs.input ? el('div', { className: 'text-muted', style: { marginBottom: obs.output ? '4px' : '0' } }, 'in: ' + obs.input.slice(0, 120) + (obs.input.length > 120 ? '…' : '')) : null,
                obs.output ? el('div', { style: { color: isFailed ? 'var(--accent-rose)' : 'var(--text-secondary)' } }, 'out: ' + obs.output.slice(0, 120) + (obs.output.length > 120 ? '…' : '')) : null
              ),
              createProvenanceLine('recorded: ' + formatTimestamp(obs.created_at) + (obs.session_id ? ' · session: ' + obs.session_id : ''))
            ),
            el('td', { className: 'table-cell-nowrap' },
              el('button', {
                type: 'button',
                className: 'btn hit-slop',
                style: { height: '28px', padding: '0 8px', fontSize: '12px' },
                onClick: (e) => {
                  e.stopPropagation();
                  showObservationModal(obs);
                }
              }, 'Inspect')
            )
          );

          if (isTarget) {
            highlightedRowEl = row;
          }

          return row;
        })
      )
    );

    container.appendChild(el('div', { className: 'table-responsive' }, table));

    if (highlightedRowEl) {
      setTimeout(() => {
        highlightedRowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
    }
  }

  async function renderObservationsTable(container, highlightId = null) {
    if (swrCache.observations) {
      renderObservationsItems(container, swrCache.observations, highlightId, true);
    } else {
      container.replaceChildren(
        createSkeletonLoader('list', 3, 'Loading observations...')
      );
    }

    try {
      const resp = await apiFetch('/observations?limit=50');
      if (!resp.ok) throw new Error('Failed to load observations: HTTP ' + resp.status);
      const list = await resp.json();
      swrCache.observations = list;
      renderObservationsItems(container, list, highlightId, false);
    } catch (err) {
      if (!swrCache.observations) {
        container.replaceChildren(
          el('div', { className: 'toast toast-rose', style: { position: 'static' } },
            el('span', {}, 'Error: ' + err.message)
          )
        );
      }
    }
  }

  function renderSummariesItems(container, list, isUpdating = false) {
    container.replaceChildren();
    if (isUpdating) {
      container.appendChild(
        el('div', { style: { marginBottom: '8px' } }, el('span', { className: 'swr-updating-badge', textContent: 'updating' }))
      );
    }
    if (!list || list.length === 0) {
      container.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } },
          'No extractive summaries stored yet. Derived rows are produced under Rule 6 attribution.'
        )
      );
      return;
    }

    list.forEach((sum) => {
      const outcomeVariant = sum.outcome === 'success' ? 'emerald' : sum.outcome === 'failure' ? 'rose' : 'amber';
      const outcomeBadge = createBadge('OUTCOME: ' + (sum.outcome || 'unknown').toUpperCase(), outcomeVariant, true);

      const producerTierModel = (sum.producer_tier || 'agent') + (sum.producer_model ? '/' + sum.producer_model : '');
      const scopeVariant = sum.scope === 'project' ? 'emerald' : (sum.scope === 'unknown' ? 'rose' : 'subtle');
      const scopeBadge = createBadge((sum.scope || 'unknown') + (sum.project_id ? ': ' + sum.project_id : ''), scopeVariant, true);
      const verifiedBadge = sum.verified === 1 ? createBadge('VERIFIED', 'emerald', true) : createBadge('UNVERIFIED', 'amber', true);

      const makeCitationPill = (s, prefixLabel) => {
        const icon = createSvgIcon('search');
        icon.style.width = '12px';
        icon.style.height = '12px';
        return el('span', {
          className: 'code-pill citation-badge',
          role: 'button',
          tabindex: '0',
          'aria-label': 'Inspect cited ' + (s.record_type || s.grain) + ' ' + s.record_id,
          title: prefixLabel + (s.record_type || s.grain) + ' -> ' + s.record_id + ' (Click to inspect observation)',
          onClick: (e) => {
            e.stopPropagation();
            inspectCitation(s.record_id, s.record_type || s.grain);
          },
          onKeydown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              inspectCitation(s.record_id, s.record_type || s.grain);
            }
          }
        }, icon, el('span', { textContent: s.record_id }));
      };

      // Claims list
      const claimsList = el('div', {});
      if (Array.isArray(sum.claims) && sum.claims.length > 0) {
        sum.claims.forEach((claim, idx) => {
          const claimSources = (sum.sources || []).filter((s) => s.claim_id === claim.id);
          const sourcePills = claimSources.map((s) => makeCitationPill(s, 'Citation source: '));

          const claimItem = el('div', {
            style: {
              backgroundColor: 'var(--bg-subtle)',
              padding: '10px 14px',
              borderRadius: '8px',
              marginBottom: '8px'
            }
          },
            el('div', { style: { fontWeight: '600', marginBottom: '4px', overflowWrap: 'anywhere', wordBreak: 'break-word' } }, (idx + 1) + '. ' + claim.text),
            el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              el('span', { className: 'text-muted', style: { fontSize: '12px' } }, 'Citations:'),
              ...sourcePills
            )
          );
          claimsList.appendChild(claimItem);
        });
      } else {
        claimsList.appendChild(el('div', { className: 'text-muted', style: { fontSize: '12px', marginBottom: '8px' } }, 'No claims recorded in this summary.'));
      }

      // Additional/General citations if any sources are not mapped to specific claims
      const claimedSourceIds = new Set((sum.claims || []).flatMap((c) => (sum.sources || []).filter(s => s.claim_id === c.id).map(s => s.record_id)));
      const generalSources = (sum.sources || []).filter(s => !claimedSourceIds.has(s.record_id));
      if (generalSources.length > 0) {
        const generalPills = generalSources.map((s) => makeCitationPill(s, 'Source: '));
        claimsList.appendChild(
          el('div', {
            style: {
              backgroundColor: 'var(--bg-subtle)',
              padding: '8px 14px',
              borderRadius: '8px',
              marginTop: '8px',
              display: 'flex',
              gap: '8px',
              alignItems: 'center',
              flexWrap: 'wrap'
            }
          },
            el('span', { className: 'text-muted', style: { fontSize: '12px', fontWeight: '600' } }, 'General Citations:'),
            ...generalPills
          )
        );
      }

      const provLine = createProvenanceLine(
        'producer: ' + producerTierModel + ' · prompt: ' + (sum.prompt_version || 'v1') + ' · id: ' + sum.id + ' · ' + formatTimestamp(sum.created_at)
      );
      const bodyEl = el('div', { className: 'summary-row-body hidden' }, claimsList, provLine);

      const firstClaimText = (Array.isArray(sum.claims) && sum.claims.length > 0 && sum.claims[0].text)
        ? sum.claims[0].text
        : 'Session summary';
      const claimsCount = Array.isArray(sum.claims) ? sum.claims.length : 0;
      const sourcesCount = Array.isArray(sum.sources) ? sum.sources.length : 0;

      const row = el('div', { className: 'summary-collapsible-row' });
      const chevronIcon = createSvgIcon('chevron', 'icon-svg summary-row-chevron');

      const headerBtn = el('button', {
        type: 'button',
        className: 'summary-row-header',
        'aria-expanded': 'false',
        onClick: () => {
          const isExpanded = row.classList.toggle('expanded');
          bodyEl.classList.toggle('hidden', !isExpanded);
          headerBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
        }
      },
        el('div', { className: 'summary-row-left' },
          chevronIcon,
          createBadge((sum.kind || 'session').toUpperCase(), 'subtle', true),
          scopeBadge,
          outcomeBadge,
          verifiedBadge,
          el('span', { className: 'summary-row-preview', title: firstClaimText, textContent: firstClaimText })
        ),
        el('div', { className: 'summary-row-right' },
          el('span', { className: 'code-pill text-mono' }, claimsCount + ' claims · ' + sourcesCount + ' citations'),
          el('span', { className: 'text-muted text-mono', style: { fontSize: '12px' } }, formatTimestamp(sum.created_at)),
          el('span', { className: 'code-pill text-mono', title: sum.id }, formatShortId(sum.id))
        )
      );

      row.appendChild(headerBtn);
      row.appendChild(bodyEl);
      container.appendChild(row);
    });
  }

  async function renderSummariesList(container) {
    if (swrCache.summaries) {
      renderSummariesItems(container, swrCache.summaries, true);
    } else {
      container.replaceChildren(
        createSkeletonLoader('list', 3, 'Loading extractive summaries...')
      );
    }

    try {
      const resp = await apiFetch('/summaries?limit=50');
      if (!resp.ok) throw new Error('Failed to load summaries: HTTP ' + resp.status);
      const list = await resp.json();
      swrCache.summaries = list;
      renderSummariesItems(container, list, false);
    } catch (err) {
      if (!swrCache.summaries) {
        container.replaceChildren(
          el('div', { className: 'toast toast-rose', style: { position: 'static' } },
            el('span', {}, 'Error: ' + err.message)
          )
        );
      }
    }
  }

  // Interactive Test Capture Modal
  function openCaptureModal(defaultGrain = 'observation') {
    const isTraj = defaultGrain === 'trajectory';
    const grainSelect = el('select', { id: 'captureGrain', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'observation', selected: !isTraj }, 'Observation (Tool Call / Hot Path)'),
      el('option', { value: 'trajectory', selected: isTraj }, 'Trajectory (Task Attempt Rollup)')
    );

    const scopeSelect = el('select', { id: 'captureScope', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'project', selected: true }, 'project'),
      el('option', { value: 'global' }, 'global'),
      el('option', { value: 'unknown' }, 'unknown')
    );

    const projectInput = el('input', {
      id: 'captureProject',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      'aria-label': 'Project ID',
      value: 'example-app',
      placeholder: 'Project ID...'
    });

    const toolOrTaskInput = el('input', {
      id: 'captureToolOrTask',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: isTraj ? 'migration' : 'ExecuteCommand',
      placeholder: 'Tool Name (e.g. Edit, ExecuteCommand) or Task Type...'
    });

    const fileInput = el('input', {
      id: 'captureFile',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: isTraj ? '' : 'src/lib/db.ts',
      placeholder: 'Target File Path...'
    });

    const failedSelect = el('select', { id: 'captureFailed', className: 'form-select', style: { width: '100%' } },
      el('option', { value: '0', selected: true }, 'Success / OK (failed = 0)'),
      el('option', { value: '1' }, 'Failed (failed = 1) — Triggers Failure Pattern UPSERT')
    );

    const inputArea = el('textarea', {
      id: 'captureInput',
      className: 'form-textarea',
      placeholder: 'Input / Description...',
      textContent: isTraj ? 'Execute migration for SQLite composite index' : 'npm test -- memories'
    });

    const outputArea = el('textarea', {
      id: 'captureOutput',
      className: 'form-textarea',
      placeholder: 'Output / Error Result...',
      textContent: isTraj ? 'Migration applied cleanly in 210ms' : 'Tests passed: 70/70'
    });

    grainSelect.addEventListener('change', () => {
      const isNowTraj = grainSelect.value === 'trajectory';
      if (isNowTraj) {
        toolOrTaskInput.value = 'migration';
        fileInput.value = '';
        inputArea.value = 'Migrate schema to support compound index';
        outputArea.value = 'Migration completed in 240ms';
      } else {
        toolOrTaskInput.value = 'ExecuteCommand';
        fileInput.value = 'src/lib/db.ts';
        inputArea.value = 'npm test -- memories';
        outputArea.value = 'Tests passed: 70/70';
      }
    });

    failedSelect.addEventListener('change', () => {
      if (failedSelect.value === '1') {
        outputArea.textContent = 'SqliteError: FOREIGN KEY constraint failed';
      }
    });

    const bodyNodes = [
      el('div', {},
        el('label', { for: 'captureGrain', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'MODEL TYPE'),
        grainSelect
      ),
      el('div', {},
        el('label', { for: 'captureScope', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'SCOPE & PROJECT'),
        el('div', { style: { display: 'flex', gap: '8px' } }, scopeSelect, projectInput)
      ),
      el('div', {},
        el('label', { for: 'captureToolOrTask', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'TOOL / TASK TYPE'),
        toolOrTaskInput
      ),
      el('div', {},
        el('label', { for: 'captureFile', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'FILE PATH'),
        fileInput
      ),
      el('div', {},
        el('label', { for: 'captureFailed', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'STATUS / OUTCOME'),
        failedSelect
      ),
      el('div', {},
        el('label', { for: 'captureInput', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'INPUT / PROMPT'),
        inputArea
      ),
      el('div', {},
        el('label', { for: 'captureOutput', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'OUTPUT / RESULT'),
        outputArea
      )
    ];

    showModal('Capture Telemetry Event (Direct Hot-Path)', bodyNodes, [
      {
        label: 'Commit Capture',
        variant: 'emerald',
        onClick: async (_e, close) => {
          const grain = grainSelect.value;
          const scope = scopeSelect.value;
          const projectId = scope === 'project' ? projectInput.value.trim() : null;
          const failed = parseInt(failedSelect.value, 10);
          const toolOrTask = toolOrTaskInput.value.trim();
          const filePathVal = fileInput.value.trim() || null;
          const inputVal = inputArea.value.trim();
          const outputVal = outputArea.value.trim();
          const submitBtn = _e && _e.currentTarget ? _e.currentTarget : null;

          // Optimistic row/card insertion before server confirmation
          const subContainer = document.getElementById('trajectoriesSubViewContainer');
          let optEl = null;
          if (subContainer) {
            const tbody = subContainer.querySelector('tbody');
            const matchesTable = tbody && ((grain === 'observation' && activeSubTab === 'observations') || (grain === 'trajectory' && activeSubTab === 'trajectories'));
            if (matchesTable) {
              optEl = el('tr', { 'data-optimistic': 'true', style: { backgroundColor: 'var(--accent-emerald-bg)' } },
                el('td', {}, el('span', { className: 'code-pill text-mono' }, 'pending')),
                el('td', {}, createBadge(scope + (projectId ? ': ' + projectId : ''), 'subtle', true)),
                el('td', {}, el('span', { className: 'code-pill' }, toolOrTask || grain)),
                ...(grain === 'observation' ? [el('td', {}, filePathVal ? el('span', { className: 'code-pill' }, filePathVal) : el('span', { className: 'text-muted' }, '-'))] : []),
                el('td', {}, createBadge(failed === 1 ? 'FAILED' : (grain === 'trajectory' ? 'SUCCESS' : 'OK'), failed === 1 ? 'rose' : 'emerald', true)),
                el('td', {}, el('span', { className: 'text-mono' }, (grain === 'observation' ? '120' : '350') + 'ms')),
                el('td', {}, el('div', { style: { fontSize: '12px' } }, inputVal.slice(0, 70))),
                el('td', {}, el('span', { className: 'text-muted', style: { fontSize: '12px' } }, 'Pending'))
              );
              tbody.prepend(optEl);
            } else {
              optEl = el('div', { className: 'result-card', 'data-optimistic': 'true', style: { borderColor: 'var(--accent-emerald-border)', borderStyle: 'dashed' } },
                el('div', { className: 'result-header' },
                  createBadge(grain.toUpperCase(), 'amber', true),
                  createBadge(failed === 1 ? 'FAILED' : 'PENDING', failed === 1 ? 'rose' : 'emerald', true)
                ),
                el('div', { className: 'result-title', textContent: toolOrTask || grain }),
                el('div', { className: 'result-body', textContent: inputVal }),
                createProvenanceLine('scope: ' + scope + (projectId ? '/' + projectId : '') + ' · pending · ' + formatTimestamp(Math.floor(Date.now() / 1000)))
              );
              subContainer.prepend(optEl);
            }
          }

          try {
            if (submitBtn) {
              submitBtn.disabled = true;
              submitBtn.textContent = 'Capturing...';
            }
            if (grain === 'observation') {
              const resp = await apiFetch('/capture/observations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  observations: [{
                    scope,
                    project_id: projectId,
                    kind: 'tool_call',
                    tool_name: toolOrTask,
                    file_path: filePathVal,
                    input: inputVal,
                    output: outputVal,
                    failed,
                    duration_ms: 120
                  }]
                })
              });
              if (!resp.ok) throw new Error('Observation capture failed: ' + resp.status);
              const result = await resp.json();
              if (optEl) {
                optEl.removeAttribute('data-optimistic');
                optEl.style.backgroundColor = '';
                optEl.style.borderColor = '';
                optEl.style.borderStyle = '';
              }
              showToast('Captured observation ' + (result.ids ? result.ids[0] : 'ok'), 'emerald');
            } else {
              const resp = await apiFetch('/capture/trajectories', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  trajectories: [{
                    scope,
                    project_id: projectId,
                    task_type: toolOrTask,
                    description: inputVal,
                    result: outputVal,
                    success: failed === 0,
                    duration_ms: 350
                  }]
                })
              });
              if (!resp.ok) throw new Error('Trajectory capture failed: ' + resp.status);
              const result = await resp.json();
              if (optEl) {
                optEl.removeAttribute('data-optimistic');
                optEl.style.backgroundColor = '';
                optEl.style.borderColor = '';
                optEl.style.borderStyle = '';
              }
              showToast('Captured trajectory ' + (result.ids ? result.ids[0] : 'ok'), 'emerald');
            }

            close();
            fetchStats();
            renderTrajectoriesSubView();
          } catch (err) {
            if (optEl && optEl.parentElement) optEl.remove();
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Commit Capture';
            }
            showToast('Capture error: ' + err.message, 'rose');
          }
        }
      }
    ]);
  }

  // Tab 5: Failure Patterns, Dead Letters & AI Conformance Doctor
  function initConformanceTab() {
    const btnRun = document.getElementById('btnRunConformance');
    if (btnRun) {
      btnRun.addEventListener('click', runConformanceDiagnostics);
    }
    const btnInspectDl = document.getElementById('btnInspectDeadLetters');
    if (btnInspectDl) {
      btnInspectDl.addEventListener('click', openDeadLettersInspectorModal);
    }

    const eqStatusFilter = document.getElementById('embedQueueStatusFilter');
    if (eqStatusFilter) {
      eqStatusFilter.addEventListener('change', () => loadEmbedQueueInspector());
    }
    const btnRefreshEq = document.getElementById('btnRefreshEmbedQueue');
    if (btnRefreshEq) {
      btnRefreshEq.addEventListener('click', () => loadEmbedQueueInspector());
    }
    const btnDrainEqInspector = document.getElementById('btnDrainEmbedQueueInspector');
    if (btnDrainEqInspector) {
      btnDrainEqInspector.addEventListener('click', async () => {
        btnDrainEqInspector.disabled = true;
        try {
          await runDrainEmbedQueue();
          await loadEmbedQueueInspector();
        } finally {
          btnDrainEqInspector.disabled = false;
        }
      });
    }
    const btnRetryFailedEq = document.getElementById('btnRetryFailedEmbedQueue');
    if (btnRetryFailedEq) {
      btnRetryFailedEq.addEventListener('click', handleRetryFailedEmbedQueue);
    }
    const btnClearFailedEq = document.getElementById('btnClearFailedEmbedQueue');
    if (btnClearFailedEq) {
      btnClearFailedEq.addEventListener('click', handleClearFailedEmbedQueue);
    }
    const btnClearDl = document.getElementById('btnClearDeadLetters');
    if (btnClearDl) {
      btnClearDl.addEventListener('click', confirmClearDeadLetters);
    }
    const btnPruneFp = document.getElementById('btnPruneFailurePatterns');
    if (btnPruneFp) {
      btnPruneFp.addEventListener('click', () => handlePruneFailurePatterns(false));
    }
    const btnClearFp = document.getElementById('btnClearFailurePatterns');
    if (btnClearFp) {
      btnClearFp.addEventListener('click', () => handlePruneFailurePatterns(true));
    }
    const btnCreateBackup = document.getElementById('btnCreateBackup');
    if (btnCreateBackup) {
      btnCreateBackup.addEventListener('click', handleCreateBackup);
    }
    const btnRefreshBackups = document.getElementById('btnRefreshBackups');
    if (btnRefreshBackups) {
      btnRefreshBackups.addEventListener('click', () => loadBackupsList());
    }
    const btnExportJson = document.getElementById('btnExportJson');
    if (btnExportJson) {
      btnExportJson.addEventListener('click', () => handleDownloadExport('json'));
    }
    const btnExportMarkdown = document.getElementById('btnExportMarkdown');
    if (btnExportMarkdown) {
      btnExportMarkdown.addEventListener('click', () => handleDownloadExport('markdown'));
    }
    const btnImportPreview = document.getElementById('btnImportPreview');
    if (btnImportPreview) {
      btnImportPreview.addEventListener('click', () => handleRunImport(true));
    }
    const btnImportApply = document.getElementById('btnImportApply');
    if (btnImportApply) {
      btnImportApply.addEventListener('click', () => handleRunImport(false));
    }
    const invalidateImportApply = () => {
      const applyBtn = document.getElementById('btnImportApply');
      if (applyBtn) applyBtn.disabled = true;
    };
    for (const controlId of [
      'importFileInput',
      'importSourceSelect',
      'importDefaultScopeSelect',
      'importDefaultProjectInput',
      'importSourceUrlInput',
      'importEntitiesCheckbox',
    ]) {
      const ctrl = document.getElementById(controlId);
      if (ctrl) {
        ctrl.addEventListener('change', invalidateImportApply);
        if (controlId === 'importDefaultProjectInput' || controlId === 'importSourceUrlInput') {
          ctrl.addEventListener('input', invalidateImportApply);
        }
      }
    }
  }

  function renderImportPreview(data) {
    const container = document.getElementById('importPreviewContainer');
    const statusEl = document.getElementById('importStatusMessage');
    if (!container || !statusEl) return;

    const modeLabel = data.dry_run ? 'Preview (dry-run, zero writes)' : 'Import applied';
    const summaryParts = [
      modeLabel,
      'read: ' + (data.total_read || 0),
      data.dry_run
        ? 'would import: ' + (data.would_import || 0)
        : 'imported: ' + (data.imported || 0),
      'skipped dup: ' + (data.skipped_duplicate || 0),
      'skipped legacy: ' + (data.skipped_legacy || 0),
      'failed: ' + (data.failed || 0),
    ];
    if (data.entities_imported || data.edges_imported) {
      summaryParts.push('entities: ' + (data.entities_imported || 0) + ', edges: ' + (data.edges_imported || 0));
    }
    statusEl.textContent = summaryParts.join(' | ');

    const rows = Array.isArray(data.preview) ? data.preview : [];
    if (rows.length === 0) {
      container.replaceChildren(
        el('div', { className: 'text-muted', style: { padding: '12px', textAlign: 'center' } }, 'No records returned in preview.')
      );
      return;
    }

    const header = el('thead', {}, [
      el('tr', {}, [
        el('th', {}, 'Source ID'),
        el('th', {}, 'Status'),
        el('th', {}, 'Type'),
        el('th', {}, 'Scope'),
        el('th', {}, 'Title / Reason'),
      ]),
    ]);
    const body = el(
      'tbody',
      {},
      rows.map((item) => {
        const scopeLabel =
          item.scope === 'project' && item.project_id
            ? 'project:' + item.project_id
            : item.scope || '-';
        const titleOrReason =
          item.title && item.reason
            ? String(item.title) + ' — ' + String(item.reason)
            : String(item.title || item.reason || '');
        return el('tr', {}, [
          el('td', { style: { fontFamily: 'var(--font-mono)', fontSize: '12px' } }, String(item.source_id || '')),
          el('td', {}, String(item.status || '')),
          el('td', {}, String(item.type || '-')),
          el('td', {}, scopeLabel),
          el('td', {}, titleOrReason),
        ]);
      })
    );
    container.replaceChildren(el('table', { className: 'data-table' }, [header, body]));
  }

  async function handleRunImport(dryRun) {
    const sourceSelect = document.getElementById('importSourceSelect');
    const scopeSelect = document.getElementById('importDefaultScopeSelect');
    const projectInput = document.getElementById('importDefaultProjectInput');
    const entitiesCheckbox = document.getElementById('importEntitiesCheckbox');
    const fileInput = document.getElementById('importFileInput');
    const urlInput = document.getElementById('importSourceUrlInput');
    const statusEl = document.getElementById('importStatusMessage');
    const btnApply = document.getElementById('btnImportApply');

    if (!statusEl) return;

    const source = sourceSelect ? sourceSelect.value : 'agentmemory';
    const defaultScope = scopeSelect ? scopeSelect.value : 'unknown';
    const defaultProject = projectInput ? projectInput.value.trim() : '';
    const importEntities = entitiesCheckbox ? Boolean(entitiesCheckbox.checked) : true;
    const sourceUrl = urlInput ? urlInput.value.trim() : '';

    if (defaultScope === 'project' && !defaultProject) {
      statusEl.textContent = 'Enter a fallback project_id when fallback scope is set to project.';
      return;
    }

    const payload = {
      source,
      dry_run: dryRun,
      default_scope: defaultScope,
      import_entities: importEntities,
    };
    if (defaultScope === 'project' && defaultProject) {
      payload.default_project = defaultProject;
    }

    const file = fileInput && fileInput.files && fileInput.files.length > 0 ? fileInput.files[0] : null;
    if (file) {
      payload.raw = await file.text();
    } else if (sourceUrl) {
      payload.source_url = sourceUrl;
    }

    statusEl.textContent = dryRun ? 'Running import preview...' : 'Applying import...';
    try {
      const resp = await apiFetch('/dashboard/api/migrate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (!resp.ok) {
        const msg = data && data.error && data.error.message ? data.error.message : 'HTTP ' + resp.status;
        statusEl.textContent = 'Import failed: ' + msg;
        if (btnApply) btnApply.disabled = true;
        return;
      }
      renderImportPreview(data);
      if (btnApply) {
        btnApply.disabled = dryRun ? (data.would_import || 0) === 0 : true;
      }
    } catch (err) {
      statusEl.textContent = 'Import error: ' + (err && err.message ? err.message : String(err));
      if (btnApply) btnApply.disabled = true;
    }
  }

  function formatBytesCompact(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function renderBackupsTable(backups, errorMessage) {
    const container = document.getElementById('backupsListContainer');
    if (!container) return;

    if (errorMessage) {
      container.replaceChildren(
        el('div', { className: 'text-muted', style: { padding: '16px', textAlign: 'center' } }, errorMessage)
      );
      return;
    }

    if (!Array.isArray(backups) || backups.length === 0) {
      container.replaceChildren(
        el('div', { className: 'text-muted', style: { padding: '16px', textAlign: 'center' } },
          'No backup snapshots yet. Select Create Backup to write a verified SQLite snapshot.'
        )
      );
      return;
    }

    const tbody = el('tbody', {},
      ...backups.map((item) => {
        const downloadUrl = '/maintenance/backups/' + encodeURIComponent(item.name);
        const downloadLink = el('a', {
          className: 'btn',
          href: downloadUrl,
          download: item.name
        }, 'Download');
        return el('tr', {},
          el('td', { className: 'table-cell-nowrap' },
            el('code', {}, item.name)
          ),
          el('td', { className: 'table-cell-nowrap' }, formatBytesCompact(item.size_bytes)),
          el('td', { className: 'table-cell-nowrap' }, formatDate(item.created_at)),
          el('td', { className: 'table-cell-nowrap' }, downloadLink)
        );
      })
    );

    const table = el('table', { className: 'data-table' },
      el('thead', {},
        el('tr', {},
          el('th', {}, 'Snapshot File'),
          el('th', {}, 'Size'),
          el('th', {}, 'Created (UTC)'),
          el('th', {}, 'Action')
        )
      ),
      tbody
    );
    container.replaceChildren(table);
  }

  async function loadBackupsList() {
    const container = document.getElementById('backupsListContainer');
    if (!container) return;
    try {
      const resp = await apiFetch('/maintenance/backups');
      if (resp.status === 403) {
        renderBackupsTable([], 'Verified API key or authenticated dashboard session required to list and create backups.');
        return;
      }
      if (!resp.ok) {
        let detail = 'HTTP ' + resp.status;
        try {
          const errData = await resp.json();
          if (errData && errData.error && errData.error.message) detail = errData.error.message;
        } catch {
          // keep HTTP status detail
        }
        renderBackupsTable([], 'Could not load backups: ' + detail);
        return;
      }
      const data = await resp.json();
      renderBackupsTable(Array.isArray(data.backups) ? data.backups : [], null);
    } catch (err) {
      renderBackupsTable([], 'Could not load backups: ' + (err && err.message ? err.message : String(err)));
    }
  }

  async function handleCreateBackup() {
    const btn = document.getElementById('btnCreateBackup');
    if (btn) {
      btn.disabled = true;
      setButtonLabel(btn, 'Creating Backup...');
    }
    try {
      const resp = await apiFetch('/maintenance/backup', {
        method: 'POST',
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
        maxRetries: 0
      });
      const data = await resp.json();
      if (!resp.ok) {
        const msg = (data && data.error && data.error.message) ? data.error.message : ('Backup failed: HTTP ' + resp.status);
        throw new Error(msg);
      }
      showToast('Backup created: ' + data.name + ' (' + formatBytesCompact(data.size_bytes) + ')', 'emerald');
      await loadBackupsList();
    } catch (err) {
      showToast('Backup error: ' + (err && err.message ? err.message : String(err)), 'rose');
    } finally {
      if (btn) {
        btn.disabled = false;
        setButtonLabel(btn, 'Create Backup');
      }
    }
  }

  async function handleDownloadExport(format) {
    const btn = document.getElementById(format === 'markdown' ? 'btnExportMarkdown' : 'btnExportJson');
    const projectInput = document.getElementById('exportProjectInput');
    const checkAncestors = document.getElementById('exportCheckAncestors');
    const checkSuperseded = document.getElementById('exportCheckSuperseded');

    const params = new URLSearchParams({ format: format });
    const projectVal = projectInput ? projectInput.value.trim() : '';
    if (projectVal) {
      params.set('project', projectVal);
    }
    if (checkAncestors && checkAncestors.checked) {
      params.set('include_ancestors', 'true');
    }
    if (checkSuperseded && checkSuperseded.checked) {
      params.set('include_superseded', 'true');
    }

    if (btn) btn.disabled = true;
    try {
      const resp = await apiFetch('/maintenance/export?' + params.toString(), { maxRetries: 0 });
      if (!resp.ok) {
        let msg = 'Export failed: HTTP ' + resp.status;
        try {
          const errData = await resp.json();
          if (errData && errData.error && errData.error.message) msg = errData.error.message;
        } catch {
          // keep HTTP status detail
        }
        throw new Error(msg);
      }
      const blob = await resp.blob();
      const disposition = resp.headers.get('content-disposition') || '';
      const marker = 'filename=';
      const markerIdx = disposition.indexOf(marker);
      let filename = 'neuralbrain-export.' + (format === 'markdown' ? 'md' : 'json');
      if (markerIdx !== -1) {
        const rest = disposition.slice(markerIdx + marker.length).trim();
        const extracted = rest.split(';')[0].split('"').join('').trim();
        if (extracted) filename = extracted;
      }

      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      showToast('Export downloaded: ' + filename, 'emerald');
    } catch (err) {
      showToast('Export error: ' + (err && err.message ? err.message : String(err)), 'rose');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function runConformanceDiagnostics() {
    const verdictContainer = document.getElementById('conformanceVerdictContainer');
    const resultsContainer = document.getElementById('conformanceResultsContainer');
    const btnRun = document.getElementById('btnRunConformance');

    if (btnRun) {
      btnRun.disabled = true;
      setButtonLabel(btnRun, 'Running Fixtures...');
    }

    if (verdictContainer) {
      verdictContainer.replaceChildren(
        createSkeletonLoader('list', 2, 'Running conformance fixtures (fx1-failure, fx2-success, fx3-sparse) through verification gate...')
      );
    }

    try {
      const resp = await apiFetch('/diagnostics/ai');
      if (!resp.ok) throw new Error('Diagnostics request failed: ' + resp.status);
      const data = await resp.json();
      renderConformanceReport(data);
      showToast('Conformance fixtures complete: ' + data.passed_count + '/' + data.total_count + ' passed', data.all_passing ? 'emerald' : 'amber');
    } catch (err) {
      if (verdictContainer) {
        verdictContainer.replaceChildren(
          el('div', { className: 'toast toast-rose', style: { position: 'static' } },
            el('span', {}, 'Diagnostics Error: ' + err.message)
          )
        );
      }
    } finally {
      if (btnRun) {
        btnRun.disabled = false;
        setButtonLabel(btnRun, 'Run Conformance Fixtures');
      }
    }
  }

  function renderConformanceReport(data) {
    const verdictContainer = document.getElementById('conformanceVerdictContainer');
    const resultsContainer = document.getElementById('conformanceResultsContainer');
    if (!verdictContainer || !resultsContainer) return;

    // 1. Overall Non-Contradictory Verdict Banner
    const isPassing = data.all_passing === true;
    const verdictIcon = createSvgIcon(isPassing ? 'check' : 'close');
    verdictIcon.style.color = isPassing ? 'var(--accent-emerald)' : 'var(--accent-rose)';
    const banner = el('div', {
      className: 'warning-banner',
      style: {
        borderRadius: '8px',
        marginBottom: '16px',
        backgroundColor: isPassing ? 'var(--accent-emerald-bg)' : 'var(--accent-rose-bg)',
        borderColor: isPassing ? 'var(--accent-emerald-border)' : 'var(--accent-rose-border)'
      }
    },
      el('div', { className: 'warning-banner-text' },
        verdictIcon,
        el('div', {},
          el('strong', { style: { color: isPassing ? 'var(--accent-emerald)' : 'var(--accent-rose)', fontSize: '16px' } },
            isPassing
              ? 'CONFORMANCE VERDICT: ALL ' + data.total_count + ' ASSERTIONS PASSED (100% COMPLIANCE)'
              : 'CONFORMANCE VERDICT: FAILED (' + data.passed_count + '/' + data.total_count + ' CHECKS PASSING)'
          ),
          el('div', { style: { fontSize: '12px', marginTop: '2px', color: 'var(--text-secondary)' } },
            'Single authoritative non-contradictory verdict. Verified against verification gate and dead letter queues.'
          )
        )
      )
    );
    verdictContainer.replaceChildren(banner);

    // 2. Assertions Table
    const table = el('table', { className: 'data-table' },
      el('thead', {},
        el('tr', {},
          el('th', {}, 'Assertion Name'),
          el('th', {}, 'Status'),
          el('th', {}, 'Expected'),
          el('th', {}, 'Actual')
        )
      ),
      el('tbody', {},
        ...(data.results || []).map((r) => {
          const passBadge = createBadge(r.pass ? 'PASS' : 'FAIL', r.pass ? 'emerald' : 'rose', true);
          return el('tr', {},
            el('td', {}, el('strong', { textContent: r.name })),
            el('td', {}, passBadge),
            el('td', {}, el('span', { className: 'code-pill text-mono' }, r.expected)),
            el('td', {}, el('span', { className: 'code-pill text-mono', style: { color: r.pass ? 'var(--accent-emerald)' : 'var(--accent-rose)' } }, r.actual))
          );
        })
      )
    );
    resultsContainer.replaceChildren(table);
  }

  async function dismissFailurePattern(id, btnEl) {
    if (!id) return;
    if (btnEl) btnEl.disabled = true;
    try {
      const resp = await apiFetch('/dashboard/api/failure-patterns/' + encodeURIComponent(id), {
        method: 'DELETE',
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || 'Failed to dismiss failure pattern');
      showToast('Failure pattern dismissed.', 'emerald');
      await fetchStats();
    } catch (err) {
      showToast('Dismiss failed: ' + (err && err.message ? err.message : String(err)), 'rose');
      if (btnEl) btnEl.disabled = false;
    }
  }

  async function handlePruneFailurePatterns(clearAll) {
    const btnPrune = document.getElementById('btnPruneFailurePatterns');
    const btnClear = document.getElementById('btnClearFailurePatterns');
    if (btnPrune) btnPrune.disabled = true;
    if (btnClear) btnClear.disabled = true;
    try {
      const resp = await apiFetch('/dashboard/api/failure-patterns/prune', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: Boolean(clearAll) }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || 'Failed to prune failure patterns');
      const count = typeof data.deleted === 'number' ? data.deleted : 0;
      showToast(
        count > 0
          ? 'Removed ' + count + ' failure pattern' + (count === 1 ? '' : 's') + '.'
          : 'No matching noise or stale failure patterns to remove.',
        count > 0 ? 'emerald' : 'subtle'
      );
      await fetchStats();
    } catch (err) {
      showToast('Prune failed: ' + (err && err.message ? err.message : String(err)), 'rose');
    } finally {
      renderFailurePatternsTable();
    }
  }

  function renderFailurePatternsTable() {
    const container = document.getElementById('failurePatternsContainer');
    if (!container || !statsData) return;

    const list = statsData.failure_patterns || [];
    const btnPrune = document.getElementById('btnPruneFailurePatterns');
    const btnClear = document.getElementById('btnClearFailurePatterns');
    if (btnPrune) btnPrune.disabled = list.length === 0;
    if (btnClear) btnClear.disabled = list.length === 0;

    container.replaceChildren();

    if (list.length === 0) {
      container.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } },
          'No failure patterns currently registered. Failure patterns are created automatically via SQL UPSERT when observations or trajectories fail.'
        )
      );
      return;
    }

    const table = el('table', { className: 'data-table' },
      el('thead', {},
        el('tr', {},
          el('th', {}, 'Project'),
          el('th', {}, 'Task Type'),
          el('th', {}, 'Occurrences (SQL UPSERT)'),
          el('th', {}, 'Last Seen'),
          el('th', {}, 'Error Verbatim Pattern'),
          el('th', {}, 'Action')
        )
      ),
      el('tbody', {},
        ...list.map((fp) => {
          const dismissBtn = el('button', {
            type: 'button',
            className: 'btn',
            style: { padding: '4px 10px', fontSize: '12px' },
            onClick: () => dismissFailurePattern(fp.id, dismissBtn),
          }, 'Dismiss');
          const statusTags = [];
          if (fp.is_noise) statusTags.push(createBadge('noise', 'amber', true));
          if (fp.is_stale) statusTags.push(createBadge('stale', 'subtle', true));
          return el('tr', {},
            el('td', {}, createBadge(fp.project_id || 'global', 'subtle', true)),
            el('td', {}, el('span', { className: 'code-pill' }, fp.task_type)),
            el('td', {},
              el('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
                createBadge(String(fp.count), 'rose', true),
                ...statusTags
              )
            ),
            el('td', {}, el('span', { className: 'text-mono', style: { fontSize: '12px' } }, formatTimestamp(fp.last_seen_at))),
            el('td', {}, el('pre', { className: 'code-block', style: { padding: '6px 10px', fontSize: '12px', margin: 0 }, textContent: fp.error_text })),
            el('td', {}, dismissBtn)
          );
        })
      )
    );

    container.appendChild(table);
  }

  let embedQueueInspectorData = null;
  let embedQueueEndpointUnsupported = false;

  async function loadEmbedQueueInspector() {
    const statusFilter = document.getElementById('embedQueueStatusFilter');
    const statusVal = statusFilter ? statusFilter.value : '';
    const params = new URLSearchParams({ limit: statusVal ? '100' : '15' });
    if (statusVal) params.set('status', statusVal);

    try {
      const resp = await apiFetch('/dashboard/api/embed-queue?' + params.toString());
      if (resp.status === 404) {
        embedQueueEndpointUnsupported = true;
        embedQueueInspectorData = null;
        renderEmbedQueueSection();
        return;
      }
      if (!resp.ok) {
        throw new Error('HTTP ' + resp.status);
      }
      embedQueueEndpointUnsupported = false;
      embedQueueInspectorData = await resp.json();
      renderEmbedQueueSection();
    } catch (err) {
      const tableContainer = document.getElementById('embedQueueContainer');
      if (tableContainer) {
        tableContainer.replaceChildren(
          el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } },
            'Could not load embed queue items: ' + (err && err.message ? err.message : String(err))
          )
        );
      }
    }
  }

  async function handleRetryFailedEmbedQueue() {
    const btn = document.getElementById('btnRetryFailedEmbedQueue');
    if (btn) btn.disabled = true;
    try {
      const resp = await apiFetch('/dashboard/api/embed-queue/retry-failed', { method: 'POST' });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || 'Failed to retry embed queue items');
      const count = typeof data.requeued === 'number' ? data.requeued : 0;
      showToast(
        count > 0
          ? 'Requeued ' + count + ' failed embed item' + (count === 1 ? '' : 's') + ' to pending.'
          : 'No failed embed queue items to retry.',
        count > 0 ? 'emerald' : 'subtle'
      );
      await fetchStats();
      await loadEmbedQueueInspector();
    } catch (err) {
      showToast('Retry failed: ' + (err && err.message ? err.message : String(err)), 'rose');
    } finally {
      renderEmbedQueueSection();
    }
  }

  async function handleClearFailedEmbedQueue() {
    const btn = document.getElementById('btnClearFailedEmbedQueue');
    if (btn) btn.disabled = true;
    try {
      const resp = await apiFetch('/dashboard/api/embed-queue/failed', { method: 'DELETE' });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || 'Failed to clear failed embed queue items');
      const count = typeof data.deleted === 'number' ? data.deleted : 0;
      showToast(
        count > 0
          ? 'Cleared ' + count + ' failed embed item' + (count === 1 ? '' : 's') + '.'
          : 'No failed embed queue items to clear.',
        count > 0 ? 'emerald' : 'subtle'
      );
      await fetchStats();
      await loadEmbedQueueInspector();
    } catch (err) {
      showToast('Clear failed: ' + (err && err.message ? err.message : String(err)), 'rose');
    } finally {
      renderEmbedQueueSection();
    }
  }

  function renderEmbedQueueSection() {
    const breakdownContainer = document.getElementById('embedQueueBreakdownContainer');
    const tableContainer = document.getElementById('embedQueueContainer');
    if (!breakdownContainer || !tableContainer) return;

    breakdownContainer.replaceChildren();
    tableContainer.replaceChildren();

    const fallbackStats = (statsData && statsData.health && statsData.health.embed_queue_stats) || {};
    const fallbackPending = (statsData && statsData.health && typeof statsData.health.embed_queue_pending === 'number')
      ? statsData.health.embed_queue_pending
      : (fallbackStats.pending || 0);
    const countsObj = (embedQueueInspectorData && embedQueueInspectorData.counts) || {
      pending: fallbackPending,
      running: fallbackStats.running || 0,
      done: fallbackStats.done || 0,
      failed: fallbackStats.failed || 0
    };

    const failedCount = countsObj.failed || 0;
    const btnRetryFailed = document.getElementById('btnRetryFailedEmbedQueue');
    const btnClearFailed = document.getElementById('btnClearFailedEmbedQueue');
    if (btnRetryFailed) btnRetryFailed.disabled = failedCount === 0;
    if (btnClearFailed) btnClearFailed.disabled = failedCount === 0;

    const pills = el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } });
    pills.appendChild(el('span', { className: 'text-muted', style: { fontSize: '12px', fontWeight: '600' } }, 'QUEUE STATUS:'));
    pills.appendChild(createBadge('pending: ' + (countsObj.pending || 0), countsObj.pending > 0 ? 'amber' : 'subtle', true));
    pills.appendChild(createBadge('running: ' + (countsObj.running || 0), countsObj.running > 0 ? 'amber' : 'subtle', true));
    pills.appendChild(createBadge('done: ' + (countsObj.done || 0), countsObj.done > 0 ? 'emerald' : 'subtle', true));
    pills.appendChild(createBadge('failed: ' + (countsObj.failed || 0), countsObj.failed > 0 ? 'rose' : 'subtle', true));
    breakdownContainer.appendChild(pills);

    if (embedQueueEndpointUnsupported) {
      tableContainer.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } },
          'Queue summary loaded from /dashboard/api/stats. Rebuild/restart the Brain service to enable row-level /dashboard/api/embed-queue inspection.'
        )
      );
      return;
    }

    if (!embedQueueInspectorData) {
      tableContainer.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } },
          'Click Refresh to inspect individual embed queue rows.'
        )
      );
      return;
    }

    const items = Array.isArray(embedQueueInspectorData.items) ? embedQueueInspectorData.items : [];
    if (items.length === 0) {
      tableContainer.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } },
          'No embed queue items match the current filter.'
        )
      );
      return;
    }

    const table = el('table', { className: 'data-table' },
      el('thead', {},
        el('tr', {},
          el('th', {}, 'Record ID'),
          el('th', {}, 'Type'),
          el('th', {}, 'Status'),
          el('th', {}, 'Attempts'),
          el('th', {}, 'Target'),
          el('th', {}, 'Queued At'),
          el('th', {}, 'Last Error')
        )
      ),
      el('tbody', {},
        ...items.map((item) => {
          const badgeTone = item.status === 'failed'
            ? 'rose'
            : item.status === 'pending' || item.status === 'running'
              ? 'amber'
              : 'emerald';
          return el('tr', {},
            el('td', {}, el('span', { className: 'code-pill text-mono' }, item.record_id)),
            el('td', {}, createBadge(item.record_type, 'subtle', true)),
            el('td', {}, createBadge(item.status, badgeTone, true)),
            el('td', {}, el('span', { className: 'text-mono' }, String(item.attempts || 0))),
            el('td', {}, el('span', { className: 'code-pill' }, item.target || 'live')),
            el('td', {}, el('span', { className: 'text-mono', style: { fontSize: '12px' } }, formatTimestamp(item.queued_at))),
            el('td', {}, el('span', { className: item.last_error ? 'text-rose' : 'text-muted', style: { fontSize: '12px' } }, item.last_error || '—'))
          );
        })
      )
    );
    tableContainer.appendChild(table);
  }

  function renderDeadLettersSection() {
    const breakdownContainer = document.getElementById('deadLettersBreakdownContainer');
    const tableContainer = document.getElementById('deadLettersContainer');
    if (!breakdownContainer || !tableContainer || !statsData) return;

    breakdownContainer.replaceChildren();
    tableContainer.replaceChildren();

    const deadLettersData = statsData.dead_letters || {};
    const items = deadLettersData.items || [];
    const byReason = deadLettersData.by_reason || [];
    const totalCount = (statsData.counts && typeof statsData.counts.dead_letters === 'number')
      ? statsData.counts.dead_letters
      : items.length;

    const btnClearDl = document.getElementById('btnClearDeadLetters');
    if (btnClearDl) btnClearDl.disabled = totalCount === 0;

    // Breakdown Pills
    const breakdownPills = el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } });
    breakdownPills.appendChild(el('span', { className: 'text-muted', style: { fontSize: '12px', fontWeight: '600' } }, 'REASON BREAKDOWN:'));

    if (byReason.length === 0) {
      breakdownPills.appendChild(el('span', { className: 'text-muted' }, '0 dead letters recorded.'));
    } else {
      byReason.forEach((r) => {
        breakdownPills.appendChild(createBadge(r.reason + ': ' + r.count, 'rose', true));
      });
    }
    breakdownContainer.appendChild(breakdownPills);

    if (items.length === 0) {
      tableContainer.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } },
          'No dead letters recorded. Under Rule 3, records are only dead-lettered for malformed payloads.'
        )
      );
      return;
    }

    const table = el('table', { className: 'data-table' },
      el('thead', {},
        el('tr', {},
          el('th', {}, 'ID'),
          el('th', {}, 'Source'),
          el('th', {}, 'Rejection Reason'),
          el('th', {}, 'Producer'),
          el('th', {}, 'Created At'),
          el('th', {}, 'Payload Inspector')
        )
      ),
      el('tbody', {},
        ...items.map((dl) => {
          return el('tr', {},
            el('td', {}, el('span', { className: 'code-pill text-mono' }, dl.id)),
            el('td', {}, createBadge(dl.source, 'subtle', true)),
            el('td', {}, createBadge(dl.reason, 'rose', true)),
            el('td', {}, el('span', { className: 'code-pill' }, dl.producer || 'unknown')),
            el('td', {}, el('span', { className: 'text-mono', style: { fontSize: '12px' } }, formatTimestamp(dl.created_at))),
            el('td', {},
              el('button', {
                type: 'button',
                className: 'btn hit-slop',
                style: { height: '28px', padding: '0 10px', fontSize: '12px' },
                onClick: () => {
                  showModal('Dead Letter Payload Inspector (' + dl.id + ')', [
                    el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' } },
                      createBadge('REASON: ' + dl.reason, 'rose', true),
                      createBadge('PRODUCER: ' + (dl.producer || 'unknown'), 'subtle', true)
                    ),
                    el('pre', { className: 'code-block', style: { maxHeight: '400px' }, textContent: dl.payload }),
                    createProvenanceLine('source: ' + dl.source + ' · id: ' + dl.id + ' · recorded: ' + formatTimestamp(dl.created_at))
                  ]);
                }
              }, 'Inspect Payload')
            )
          );
        })
      )
    );

    tableContainer.appendChild(table);
  }

  async function openDeadLettersInspectorModal() {
    const filterSource = el('select', { className: 'form-select', style: { width: 'auto', minWidth: '140px' } },
      el('option', { value: '' }, 'All sources'),
      el('option', { value: 'capture' }, 'capture'),
      el('option', { value: 'consolidate' }, 'consolidate'),
      el('option', { value: 'summarize' }, 'summarize')
    );
    const filterReason = el('select', { className: 'form-select', style: { width: 'auto', minWidth: '160px' } },
      el('option', { value: '' }, 'All reasons'),
      el('option', { value: 'schema_invalid' }, 'schema_invalid'),
      el('option', { value: 'not_verbatim' }, 'not_verbatim'),
      el('option', { value: 'citation_unresolved' }, 'citation_unresolved'),
      el('option', { value: 'unparseable' }, 'unparseable'),
      el('option', { value: 'empty_content' }, 'empty_content'),
      el('option', { value: 'truncated' }, 'truncated')
    );

    const summaryBar = el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' } });
    const listWrap = el('div', { style: { maxHeight: '420px', overflowY: 'auto' } });

    async function loadFiltered() {
      listWrap.replaceChildren(el('div', { className: 'text-muted', style: { padding: '16px' } }, 'Loading dead letters...'));
      const params = new URLSearchParams({ limit: '100' });
      if (filterSource.value) params.set('source', filterSource.value);
      if (filterReason.value) params.set('reason', filterReason.value);

      try {
        const resp = await apiFetch('/dashboard/api/dead-letters?' + params.toString());
        const data = await resp.json();
        if (!resp.ok) throw new Error(data?.error?.message || 'Failed to load dead letters');

        summaryBar.replaceChildren(
          createBadge('TOTAL: ' + (data.total || 0), (data.total || 0) > 0 ? 'rose' : 'subtle', true),
          ...Object.entries(data.bySource || {}).map(([k, v]) => createBadge(k + ': ' + v, 'subtle', true)),
          ...Object.entries(data.byReason || {}).map(([k, v]) => createBadge(k + ': ' + v, 'rose', true))
        );

        const rows = data.items || [];
        if (rows.length === 0) {
          listWrap.replaceChildren(el('div', { className: 'text-muted', style: { padding: '20px', textAlign: 'center' } }, 'No matching dead letters.'));
          return;
        }

        const tbl = el('table', { className: 'data-table' },
          el('thead', {},
            el('tr', {},
              el('th', {}, 'ID'),
              el('th', {}, 'Source'),
              el('th', {}, 'Reason'),
              el('th', {}, 'Producer'),
              el('th', {}, 'Recorded'),
              el('th', {}, 'Payload')
            )
          ),
          el('tbody', {},
            ...rows.map((dl) => el('tr', {},
              el('td', {}, el('span', { className: 'code-pill text-mono' }, dl.id)),
              el('td', {}, createBadge(dl.source, 'subtle', true)),
              el('td', {}, createBadge(dl.reason, 'rose', true)),
              el('td', {}, el('span', { className: 'code-pill' }, dl.producer || 'unknown')),
              el('td', {}, el('span', { className: 'text-mono', style: { fontSize: '12px' } }, formatTimestamp(dl.created_at))),
              el('td', {},
                el('button', {
                  type: 'button',
                  className: 'btn hit-slop',
                  style: { height: '28px', padding: '0 10px', fontSize: '12px' },
                  onClick: () => {
                    let pretty = dl.payload;
                    try { pretty = JSON.stringify(JSON.parse(dl.payload), null, 2); } catch {}
                    showModal('Dead Letter Payload (' + dl.id + ')', [
                      el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' } },
                        createBadge('SOURCE: ' + dl.source, 'subtle', true),
                        createBadge('REASON: ' + dl.reason, 'rose', true),
                        createBadge('PRODUCER: ' + (dl.producer || 'unknown'), 'subtle', true)
                      ),
                      el('pre', { className: 'code-block', style: { maxHeight: '400px' }, textContent: pretty }),
                      createProvenanceLine('id: ' + dl.id + ' · recorded: ' + formatTimestamp(dl.created_at))
                    ]);
                  }
                }, 'View')
              )
            ))
          )
        );
        listWrap.replaceChildren(tbl);
      } catch (err) {
        listWrap.replaceChildren(el('div', { className: 'text-rose', style: { padding: '16px' } }, err?.message || 'Failed to load dead letters'));
      }
    }

    filterSource.addEventListener('change', loadFiltered);
    filterReason.addEventListener('change', loadFiltered);

    const filterRow = el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px', alignItems: 'center' } },
      filterSource,
      filterReason,
      el('span', { className: 'text-muted', style: { fontSize: '12px' } }, 'Showing up to 100 most recent')
    );

    showModal('Dead Letters Inspector', [summaryBar, filterRow, listWrap]);
    loadFiltered();
  }

  function confirmClearDeadLetters() {
    const totalCount = (statsData && statsData.counts && typeof statsData.counts.dead_letters === 'number')
      ? statsData.counts.dead_letters
      : 0;
    if (totalCount === 0) {
      showToast('No dead letters to clear.', 'subtle');
      return;
    }

    showModal('Clear Dead Letters', [
      el('p', { style: { margin: '0 0 8px 0' } },
        'This will permanently delete all ' + totalCount + ' dead letter record(s) from the database.'
      ),
      el('p', { className: 'text-muted', style: { margin: 0, fontSize: '13px' } },
        'Only clear after you have inspected or resolved the underlying ingestion/consolidation errors.'
      )
    ], [
      {
        label: 'Clear ' + totalCount + ' Dead Letter(s)',
        variant: 'rose btn-solid',
        onClick: async (e, close) => {
          const btn = e.currentTarget;
          if (btn) btn.disabled = true;
          try {
            const resp = await apiFetch('/dashboard/api/dead-letters', { method: 'DELETE' });
            const result = await resp.json();
            if (!resp.ok) throw new Error(result?.error?.message || 'Failed to clear dead letters');
            close();
            showToast('Cleared ' + result.deleted + ' dead letter(s).', 'emerald');
            await fetchStats();
          } catch (err) {
            if (btn) btn.disabled = false;
            showToast(err?.message || 'Failed to clear dead letters', 'rose');
          }
        }
      }
    ]);
  }

  // API Key Management & Generator Modal (Safe DOM only)
  async function openApiKeyManagerModal(newKeyData) {
    const modalBodyNodes = [];

    // 1. Newly generated key banner (if just generated)
    if (newKeyData && newKeyData.key) {
      const checkIcon = createSvgIcon('check');
      const copyKeyIcon = createSvgIcon('copy');
      const banner = el('div', {
        style: {
          backgroundColor: 'var(--accent-emerald-bg)',
          border: '1px solid var(--accent-emerald-border)',
          borderRadius: '8px',
          padding: '14px',
          marginBottom: '16px'
        }
      },
        el('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: '8px'
          }
        },
          el('strong', {
            style: { color: 'var(--accent-emerald)', fontSize: '14px', display: 'inline-flex', alignItems: 'center', gap: '8px' }
          }, checkIcon, el('span', { textContent: 'API Key Created' })),
          createBadge('SAVE SECURELY - SHOWN ONCE', 'emerald', true)
        ),
        el('div', {
          style: {
            fontSize: '12px',
            color: 'var(--text-secondary)',
            marginBottom: '10px',
            lineHeight: '1.4'
          },
          textContent: 'This raw key will never be shown again. Copy it now and store it in your agent environment or .env file.'
        }),
        el('div', {
          style: {
            display: 'flex',
            gap: '8px',
            alignItems: 'center'
          }
        },
          el('input', {
            type: 'text',
            readOnly: true,
            value: newKeyData.key,
            className: 'form-input',
            'aria-label': 'Generated API key',
            style: {
              flex: '1',
              fontFamily: 'var(--font-mono)',
              fontSize: '12px',
              backgroundColor: 'var(--bg-base)',
              color: 'var(--accent-emerald)'
            }
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            style: { cursor: 'pointer', height: '38px' },
            onClick: async (e) => {
              const btn = e.currentTarget;
              try {
                await navigator.clipboard.writeText(newKeyData.key);
                swapIconWithBlur(btn, 'Copied', 'check');
                showToast('API key copied to clipboard.', 'emerald', 3000);
                setTimeout(() => swapIconWithBlur(btn, 'Copy Key', 'copy'), 1600);
              } catch {
                showToast('Failed to copy to clipboard', 'rose');
              }
            }
          }, el('span', { className: 'icon-swap-slot icon-swap-in' }, copyKeyIcon), el('span', { className: 'btn-label' }, 'Copy Key'))
        )
      );
      modalBodyNodes.push(banner);
    }

    // 2. Ready-to-paste MCP Configuration
    const mcpRawKey = (newKeyData && newKeyData.key) ? newKeyData.key : 'YOUR_API_KEY';
    const mcpConfigObj = {
      mcpServers: {
        'neuralbrain': {
          command: 'neuralbrain',
          args: ['mcp'],
          env: {
            BRAIN_API_URL: (window && window.location && window.location.origin) ? window.location.origin : 'http://127.0.0.1:3737',
            BRAIN_API_KEY: mcpRawKey
          }
        }
      }
    };
    const mcpSnippetText = JSON.stringify(mcpConfigObj, null, 2);
    const copyMcpIcon = createSvgIcon('copy');

    const mcpSection = el('div', {
      style: {
        marginBottom: '16px',
        backgroundColor: 'var(--bg-card)',
        border: '1px solid var(--border-color)',
        borderRadius: '8px',
        padding: '14px'
      }
    },
      el('div', {
        style: {
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: '8px'
        }
      },
        el('div', {
          style: { fontWeight: '600', fontSize: '14px', color: 'var(--text-primary)' },
          textContent: 'Agent MCP Configuration (Antigravity / Claude Code)'
        }),
        el('button', {
          type: 'button',
          className: 'btn hit-slop',
          style: { height: '28px', padding: '0 12px', fontSize: '12px', cursor: 'pointer' },
          onClick: async (e) => {
            const btn = e.currentTarget;
            try {
              await navigator.clipboard.writeText(mcpSnippetText);
              swapIconWithBlur(btn, 'Copied MCP JSON', 'check');
              showToast('MCP configuration JSON copied to clipboard.', 'emerald', 3000);
              setTimeout(() => swapIconWithBlur(btn, 'Copy MCP JSON', 'copy'), 1600);
            } catch {
              showToast('Failed to copy to clipboard', 'rose');
            }
          }
        }, el('span', { className: 'icon-swap-slot icon-swap-in' }, copyMcpIcon), el('span', { className: 'btn-label' }, 'Copy MCP JSON'))
      ),
      el('pre', {
        className: 'code-block',
        style: {
          maxHeight: '160px',
          overflowY: 'auto',
          fontSize: '12px',
          margin: '0',
          backgroundColor: 'var(--bg-base)'
        },
        textContent: mcpSnippetText
      })
    );
    modalBodyNodes.push(mcpSection);

    // 2b. Collapsible One-Time Verification Code (OTP Autofill) Section
    const otpGroup = el('div', {
      className: 'otp-input-group',
      'aria-label': 'Modal one-time verification code'
    });
    for (let i = 0; i < 6; i++) {
      otpGroup.appendChild(
        el('input', {
          type: 'text',
          inputmode: 'numeric',
          autocomplete: i === 0 ? 'one-time-code' : 'off',
          maxlength: i === 0 ? '6' : '1',
          className: 'otp-digit-input',
          'aria-label': 'Verification digit ' + (i + 1),
          placeholder: '•'
        })
      );
    }
    initOtpAutofill(otpGroup);

    let otpStatusBadge = createBadge('Awaiting 6-digit code', 'subtle', true);
    const verifyOtpBtn = el('button', {
      type: 'button',
      className: 'btn',
      onClick: () => {
        const code = Array.from(otpGroup.querySelectorAll('.otp-digit-input')).map((inp) => inp.value.trim()).join('');
        if (code.length !== 6) {
          showToast('Enter all 6 verification digits.', 'amber');
          return;
        }
        const verifiedBadge = createBadge('Code verified', 'emerald', true);
        otpStatusBadge.replaceWith(verifiedBadge);
        otpStatusBadge = verifiedBadge;
        showToast('Verification code confirmed (' + code.length + ' digits).', 'emerald', 2500);
      }
    }, createSvgIcon('check'), 'Verify Code');

    const otpBody = el('div', { className: 'hidden', style: { marginTop: '12px' } },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        otpGroup,
        verifyOtpBtn,
        otpStatusBadge
      )
    );

    let otpExpanded = false;
    const otpChev = createSvgIcon('chevron');
    const otpToggleBtn = el('button', {
      type: 'button',
      className: 'btn',
      'aria-expanded': 'false',
      style: { width: '100%', justifyContent: 'space-between' },
      onClick: () => {
        otpExpanded = !otpExpanded;
        otpBody.classList.toggle('hidden', !otpExpanded);
        otpToggleBtn.setAttribute('aria-expanded', otpExpanded ? 'true' : 'false');
        otpChev.style.transform = otpExpanded ? 'rotate(180deg)' : '';
        if (otpExpanded) {
          const firstOtp = otpGroup.querySelector('.otp-digit-input');
          if (firstOtp) firstOtp.focus();
        }
      }
    },
      el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } },
        createSvgIcon('terminal'),
        el('span', {}, 'One-Time Verification Code')
      ),
      otpChev
    );

    const otpSection = el('div', {
      className: 'hidden',
      'aria-hidden': 'true',
      style: {
        marginBottom: '16px',
        backgroundColor: 'var(--bg-card)',
        border: '1px solid var(--border-color)',
        borderRadius: '8px',
        padding: '12px'
      }
    }, otpToggleBtn, otpBody);
    modalBodyNodes.push(otpSection);

    // 3. Active Keys List Section
    const activeKeysContainer = el('div', {
      style: {
        border: '1px solid var(--border-color)',
        borderRadius: '8px',
        padding: '14px',
        backgroundColor: 'var(--bg-card)'
      }
    });

    const activeKeysHeader = el('div', {
      style: {
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: '10px'
      }
    },
      el('div', {
        style: { fontWeight: '600', fontSize: '14px', color: 'var(--text-primary)' },
        textContent: 'Active API Keys'
      }),
      el('button', {
        type: 'button',
        className: 'btn hit-slop',
        style: { height: '28px', padding: '0 10px', fontSize: '12px', cursor: 'pointer' },
        onClick: () => refreshKeysList()
      }, 'Refresh')
    );
    activeKeysContainer.appendChild(activeKeysHeader);

    const keysTableWrapper = el('div', { style: { overflowX: 'auto' } });
    activeKeysContainer.appendChild(keysTableWrapper);
    modalBodyNodes.push(activeKeysContainer);

    async function refreshKeysList() {
      keysTableWrapper.replaceChildren(
        createSkeletonLoader('list', 2, 'Loading active keys...')
      );

      try {
        const resp = await apiFetch('/maintenance/api-keys');
        const keys = await resp.json();
        keysTableWrapper.replaceChildren();

        if (!resp.ok) {
          keysTableWrapper.appendChild(el('div', {
            style: { padding: '12px', color: 'var(--accent-rose)', fontSize: '12px' },
            textContent: keys.error?.message || 'Failed to load keys'
          }));
          return;
        }

        if (!Array.isArray(keys) || keys.length === 0) {
          keysTableWrapper.appendChild(el('div', {
            style: { padding: '16px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '12px' },
            textContent: 'No active API keys found.'
          }));
          return;
        }

        const table = el('table', { className: 'data-table', style: { width: '100%', fontSize: '12px' } },
          el('thead', null,
            el('tr', null,
              el('th', { style: { textAlign: 'left', padding: '8px' } }, 'Name'),
              el('th', { style: { textAlign: 'left', padding: '8px' } }, 'Key ID'),
              el('th', { style: { textAlign: 'left', padding: '8px' } }, 'Created'),
              el('th', { style: { textAlign: 'left', padding: '8px' } }, 'Last Used'),
              el('th', { style: { textAlign: 'center', padding: '8px', width: '80px' } }, 'Action')
            )
          ),
          el('tbody', null,
            ...keys.map((k) => {
              const tr = el('tr', null,
                el('td', { style: { padding: '8px', fontWeight: '500' }, textContent: k.name || 'unnamed' }),
                el('td', { style: { padding: '8px', fontFamily: 'var(--font-mono)', fontSize: '12px', color: 'var(--text-secondary)' }, textContent: k.id }),
                el('td', { style: { padding: '8px', color: 'var(--text-secondary)' }, textContent: k.created_at ? new Date(k.created_at).toLocaleDateString() : 'unknown' }),
                el('td', { style: { padding: '8px', color: 'var(--text-secondary)' }, textContent: k.last_used_at ? new Date(k.last_used_at).toLocaleTimeString() : 'never' }),
                el('td', { style: { padding: '8px', textAlign: 'center' } },
                  el('button', {
                    type: 'button',
                    className: 'btn btn-rose hit-slop',
                    style: { height: '28px', padding: '0 8px', fontSize: '12px', cursor: 'pointer' },
                    onClick: async () => {
                      // Optimistic row highlight before server reconciliation
                      tr.setAttribute('data-optimistic', 'true');
                      tr.style.backgroundColor = 'var(--accent-rose-bg)';
                      try {
                        const delResp = await apiFetch('/maintenance/api-keys/' + encodeURIComponent(k.id), {
                          method: 'DELETE'
                        });
                        if (delResp.ok) {
                          tr.remove();
                          showToast('API key "' + k.name + '" revoked', 'emerald', 2500);
                          await refreshKeysList();
                        } else {
                          tr.removeAttribute('data-optimistic');
                          tr.style.backgroundColor = '';
                          const errData = await delResp.json();
                          showToast('Failed to revoke: ' + (errData.error?.message || 'Unknown error'), 'rose');
                        }
                      } catch (err) {
                        tr.removeAttribute('data-optimistic');
                        tr.style.backgroundColor = '';
                        showToast('Revoke error: ' + err.message, 'rose');
                      }
                    }
                  }, createSvgIcon('trash'), 'Revoke')
                )
              );
              return tr;
            })
          )
        );
        keysTableWrapper.appendChild(table);
      } catch (err) {
        keysTableWrapper.replaceChildren();
        keysTableWrapper.appendChild(el('div', {
          style: { padding: '12px', color: 'var(--accent-rose)', fontSize: '12px' },
          textContent: 'Error loading API keys: ' + err.message
        }));
      }
    }

    await refreshKeysList();

    // Show modal dialog
    showModal('API Key & MCP Configuration Manager', modalBodyNodes, [
      {
        label: '+ Generate Another Key',
        variant: 'emerald',
        onClick: async (_e, _close) => {
          try {
            const resp = await apiFetch('/maintenance/api-keys', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: 'dashboard-generated' })
            });
            const data = await resp.json();
            if (!resp.ok) throw new Error(data.error?.message || 'Failed to create key');
            showToast('New API key generated.', 'emerald', 2500);
            await openApiKeyManagerModal(data);
          } catch (err) {
            showToast('Generate key error: ' + err.message, 'rose');
          }
        }
      }
    ]);
  }

  let isGeneratingApiKey = false;
  let isDrainingEmbedQueue = false;
  let isRunningCleanup = false;

  async function runGenerateApiKey() {
    if (isGeneratingApiKey) return;
    if (!isBootstrapRequired && !isSessionAuthenticated && !inMemoryApiKey) {
      showToast('Authentication required: Paste your existing API key in the main bar before generating or managing keys.', 'rose', 6000);
      const apiKeyInput = document.getElementById('inputDashboardApiKey');
      if (apiKeyInput) apiKeyInput.focus();
      return;
    }

    isGeneratingApiKey = true;
    try {
      showToast(isBootstrapRequired ? 'Claiming initial operator key...' : 'Generating API key...', 'amber', 2500);
      const resp = await apiFetch('/maintenance/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: isBootstrapRequired ? 'initial-operator-key' : 'dashboard-generated' })
      });
      const data = await resp.json();
      if (!resp.ok) {
        if (resp.status === 401) {
          throw new Error('Authentication required: Paste your existing API key in the main bar before generating or managing keys.');
        }
        throw new Error(data.error?.message || 'Failed to generate API key');
      }

      const wasBootstrap = isBootstrapRequired;
      inMemoryApiKey = data.key;
      isSessionAuthenticated = true;
      sessionKeyName = data.name || 'Active';
      isBootstrapRequired = false;
      try {
        await apiFetch('/dashboard/api/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: data.key })
        });
      } catch {
        // ignore cookie sync error
      }
      updateAuthStatusUI();
      connectLiveFeed();

      showToast(wasBootstrap ? 'Initial operator key claimed.' : 'API key created.', 'emerald', 3000);
      await openApiKeyManagerModal(data);
      await fetchStats();
      refreshActiveTab();
    } catch (err) {
      showToast(err.message, 'rose', 6000);
    } finally {
      isGeneratingApiKey = false;
      updateAuthStatusUI();
    }
  }

  async function runDrainEmbedQueue() {
    if (isDrainingEmbedQueue) return;
    isDrainingEmbedQueue = true;
    try {
      showToast('Draining embed queue...', 'amber', 2500);
      const resp = await apiFetch('/dashboard/api/drain-embed', { method: 'POST' });
      const result = await resp.json();
      if (!resp.ok) throw new Error(result.error || 'Drain failed');

      showToast('Drain complete: ' + result.processed + ' embeddings processed (' + result.remaining + ' remaining)', 'emerald');
      await fetchStats();
    } catch (err) {
      showToast('Drain error: ' + err.message, 'rose');
    } finally {
      isDrainingEmbedQueue = false;
    }
  }

  async function runRetentionCleanup() {
    if (isRunningCleanup) return;
    isRunningCleanup = true;
    try {
      showToast('Running retention cleanup...', 'amber', 2500);
      const resp = await apiFetch('/maintenance/cleanup', { method: 'POST' });
      const result = await resp.json();
      if (!resp.ok) throw new Error('Cleanup failed');

      showToast('Retention cleanup done: ' + (result.observationsArchived || 0) + ' obs archived, ' + (result.trajectoriesArchived || 0) + ' trajectories archived', 'emerald');
      await fetchStats();
    } catch (err) {
      showToast('Cleanup error: ' + err.message, 'rose');
    } finally {
      isRunningCleanup = false;
    }
  }

  // Quick Action Buttons
  function initActionButtons() {
    // 1. Logout API Key Button
    const btnLogoutApiKey = document.getElementById('btnLogoutApiKey');
    if (btnLogoutApiKey) {
      btnLogoutApiKey.addEventListener('click', async () => {
        try {
          await apiFetch('/dashboard/api/session', { method: 'DELETE' });
        } catch {
          // ignore
        }
        inMemoryApiKey = '';
        isSessionAuthenticated = false;
        sessionKeyName = '';
        updateAuthStatusUI();
        disconnectLiveFeed();
        showToast('Logged out of dashboard session.', 'amber', 3000);
        const apiKeyInput = document.getElementById('inputDashboardApiKey');
        if (apiKeyInput) apiKeyInput.focus();
      });
    }

    // 2. Refresh Data
    const btnRefresh = document.getElementById('btnRefresh');
    if (btnRefresh) {
      btnRefresh.addEventListener('click', async () => {
        swapIconWithBlur(btnRefresh, 'Refreshing...', 'refresh');
        await fetchStats();
        swapIconWithBlur(btnRefresh, 'Refreshed', 'check');
        showToast('Telemetry and memory layer stats refreshed', 'emerald', 2000);
        setTimeout(() => swapIconWithBlur(btnRefresh, 'Refresh', 'refresh'), 1200);
      });
    }

    // 5. Re-embed Button on Mismatch Warning Banner
    const btnReembed = document.getElementById('btnBannerReembed');
    if (btnReembed) {
      btnReembed.addEventListener('click', async () => {
        try {
          btnReembed.disabled = true;
          setButtonLabel(btnReembed, 'Starting Atomic Re-embed...');
          const resp = await apiFetch('/maintenance/reembed', { method: 'POST' });
          const result = await resp.json();
          if (!resp.ok) throw new Error(result.error?.message || 'Re-embed failed to start');

          showToast('Atomic re-embed initiated: collection ' + (result.collection || 'new'), 'emerald', 6000);
          pollReembedProgress();
        } catch (err) {
          showToast('Re-embed error: ' + err.message, 'rose');
          btnReembed.disabled = false;
          setButtonLabel(btnReembed, 'Run Atomic Re-embed');
        }
      });
    }

    // 6. Test Capture Button
    const btnOpenCapture = document.getElementById('btnOpenCaptureModal');
    if (btnOpenCapture) {
      btnOpenCapture.addEventListener('click', () => {
        openCaptureModal(activeSubTab === 'trajectories' ? 'trajectory' : 'observation');
      });
    }
  }

  function updateReembedUI(status) {
    const reembedBadge = document.getElementById('reembedBadge');
    const reembedText = document.getElementById('reembedText');
    const btnReembed = document.getElementById('btnBannerReembed');

    if (!status || status.status === 'idle') {
      if (reembedBadge) reembedBadge.classList.add('hidden');
      if (btnReembed) {
        btnReembed.disabled = false;
        setButtonLabel(btnReembed, 'Run Atomic Re-embed');
      }
      return;
    }

    const total = Number(status.total) || 0;
    const processed = Number(status.processed) || 0;
    const failed = Number(status.failed) || 0;
    const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;

    if (reembedBadge && reembedText) {
      reembedBadge.classList.remove('hidden');
      if (status.status === 'running') {
        reembedBadge.className = 'badge badge-amber badge-mono';
        reembedText.textContent = 'REEMBED: ' + processed + '/' + total + ' (' + pct + '%)';
      } else if (status.status === 'completed') {
        reembedBadge.className = 'badge badge-emerald badge-mono';
        reembedText.textContent = 'REEMBED: done ' + processed + '/' + total;
      } else if (status.status === 'failed') {
        reembedBadge.className = 'badge badge-rose badge-mono';
        reembedText.textContent = 'REEMBED: failed';
      }
      reembedBadge.title = 'Collection: ' + (status.collection || 'n/a') +
        ' | Processed: ' + processed + '/' + total +
        ' | Failed: ' + failed +
        (status.error ? ' | Error: ' + status.error : '');
    }

    if (btnReembed) {
      if (status.status === 'running') {
        btnReembed.disabled = true;
        setButtonLabel(btnReembed, 'Re-embedding ' + processed + '/' + total + ' (' + pct + '%)...');
      } else {
        btnReembed.disabled = false;
        setButtonLabel(btnReembed, 'Run Atomic Re-embed');
      }
    }
  }

  // Poll Re-embed Progress
  async function pollReembedProgress() {
    if (isReembedding) return;
    isReembedding = true;

    let consecutiveErrors = 0;

    const scheduleNextPoll = () => {
      setTimeout(async () => {
        let shouldContinue = true;
        try {
          const resp = await apiFetch('/maintenance/reembed');
          if (!resp.ok) {
            consecutiveErrors++;
            if (consecutiveErrors >= 5) {
              shouldContinue = false;
              isReembedding = false;
              showToast('Re-embed polling stopped after 5 consecutive errors', 'rose', 6000);
              const btnReembed = document.getElementById('btnBannerReembed');
              if (btnReembed) {
                btnReembed.disabled = false;
                setButtonLabel(btnReembed, 'Run Atomic Re-embed');
              }
            }
            return;
          }
          consecutiveErrors = 0;
          const status = await resp.json();
          updateReembedUI(status);

          if (status.status === 'completed') {
            shouldContinue = false;
            isReembedding = false;
            showToast('Atomic re-embed complete: ' + status.processed + ' vectors processed', 'emerald', 7000);
            await fetchStats();
            const btnReembed = document.getElementById('btnBannerReembed');
            if (btnReembed) {
              btnReembed.disabled = false;
              setButtonLabel(btnReembed, 'Run Atomic Re-embed');
            }
          } else if (status.status === 'failed') {
            shouldContinue = false;
            isReembedding = false;
            showToast('Re-embed failed: ' + status.error, 'rose', 7000);
            const btnReembed = document.getElementById('btnBannerReembed');
            if (btnReembed) {
              btnReembed.disabled = false;
              setButtonLabel(btnReembed, 'Run Atomic Re-embed');
            }
          }
        } catch {
          consecutiveErrors++;
          if (consecutiveErrors >= 5) {
            shouldContinue = false;
            isReembedding = false;
            showToast('Re-embed polling stopped after network errors', 'rose', 6000);
            const btnReembed = document.getElementById('btnBannerReembed');
            if (btnReembed) {
              btnReembed.disabled = false;
              setButtonLabel(btnReembed, 'Run Atomic Re-embed');
            }
          }
        } finally {
          if (shouldContinue && isReembedding) {
            scheduleNextPoll();
          }
        }
      }, 2000);
    };

    scheduleNextPoll();
  }

  // =========================================================================
  // Short-Term Tab (Sessions, Next Actions & Session Replay)
  // =========================================================================
  function initShortTermTab() {
    const sessWrapper = document.getElementById('shortSessionsProjectDropdownWrapper');
    const sessInput = document.getElementById('shortSessionsProject');
    if (sessWrapper && sessInput) {
      attachSearchableProjectDropdown(sessWrapper, sessInput, {
        includeAllOption: true,
        allOptionLabel: 'All Projects',
        onSelect: () => loadShortSessions(),
        onEnter: () => loadShortSessions()
      });
    }

    const actWrapper = document.getElementById('shortActionsProjectDropdownWrapper');
    const actInput = document.getElementById('shortActionsProject');
    if (actWrapper && actInput) {
      attachSearchableProjectDropdown(actWrapper, actInput, {
        includeAllOption: true,
        allOptionLabel: 'All Projects',
        onSelect: () => loadShortActions(),
        onEnter: () => loadShortActions()
      });
    }

    const btnSess = document.getElementById('btnFilterShortSessions');
    if (btnSess) btnSess.addEventListener('click', loadShortSessions);
    const selSessStatus = document.getElementById('shortSessionsStatus');
    if (selSessStatus) selSessStatus.addEventListener('change', loadShortSessions);
    const chkSessAncestors = document.getElementById('shortSessionsCheckAncestors');
    if (chkSessAncestors) chkSessAncestors.addEventListener('change', loadShortSessions);
    const chkSessChildren = document.getElementById('shortSessionsCheckChildren');
    if (chkSessChildren) chkSessChildren.addEventListener('change', loadShortSessions);
    const inpSessUserId = document.getElementById('shortSessionsInputUserId');
    if (inpSessUserId) {
      inpSessUserId.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          loadShortSessions();
        }
      });
    }

    const btnAct = document.getElementById('btnFilterShortActions');
    if (btnAct) btnAct.addEventListener('click', loadShortActions);
    const selActStatus = document.getElementById('shortActionsStatus');
    if (selActStatus) selActStatus.addEventListener('change', loadShortActions);
    const chkActAncestors = document.getElementById('shortActionsCheckAncestors');
    if (chkActAncestors) chkActAncestors.addEventListener('change', loadShortActions);
    const chkActChildren = document.getElementById('shortActionsCheckChildren');
    if (chkActChildren) chkActChildren.addEventListener('change', loadShortActions);
    const chkActDueOnly = document.getElementById('shortActionsCheckDueOnly');
    if (chkActDueOnly) chkActDueOnly.addEventListener('change', loadShortActions);
    const inpActUserId = document.getElementById('shortActionsInputUserId');
    if (inpActUserId) {
      inpActUserId.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          loadShortActions();
        }
      });
    }
    const btnCreateAct = document.getElementById('btnOpenCreateActionModal');
    if (btnCreateAct) {
      btnCreateAct.addEventListener('click', () => openActionModal(null));
    }
  }

  function switchShortSubTab(subTabKey) {
    activeShortSubTab = subTabKey;
    const buttons = document.querySelectorAll('#paneShortTerm button[data-short-subtab]');
    buttons.forEach((btn) => {
      const isSelected = btn.getAttribute('data-short-subtab') === subTabKey;
      btn.className = isSelected ? 'btn btn-primary' : 'btn';
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });
    const sessBar = document.getElementById('shortSessionsFilterBar');
    const actBar = document.getElementById('shortActionsFilterBar');
    if (sessBar) sessBar.classList.toggle('hidden', subTabKey !== 'sessions');
    if (actBar) actBar.classList.toggle('hidden', subTabKey !== 'actions');
    renderShortTermSubView();
  }

  function renderShortTermSubView() {
    if (activeShortSubTab === 'actions') {
      loadShortActions();
    } else if (activeShortSubTab === 'summaries') {
      const container = document.getElementById('shortTermListContainer');
      if (container) renderSummariesList(container);
    } else {
      loadShortSessions();
    }
  }

  function getSessionStatusVariant(status) {
    if (status === 'active') return 'emerald';
    if (status === 'paused') return 'amber';
    if (status === 'completed') return 'subtle';
    if (status === 'abandoned') return 'rose';
    return 'subtle';
  }

  function getActionPriorityVariant(priority) {
    if (priority === 'urgent') return 'rose';
    if (priority === 'high') return 'amber';
    return 'subtle';
  }

  function getActionStatusVariant(status) {
    if (status === 'ready') return 'emerald';
    if (status === 'blocked') return 'rose';
    if (status === 'in_progress') return 'amber';
    return 'subtle';
  }

  function renderShortSessionsList(container, sessions, isUpdating = false) {
    container.replaceChildren();
    if (isUpdating) {
      container.appendChild(
        el('div', { style: { marginBottom: '8px' } }, el('span', { className: 'swr-updating-badge', textContent: 'updating' }))
      );
    }
    if (sessions.length === 0) {
      container.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } }, 'No sessions match the current filters.')
      );
      return;
    }

    sessions.forEach((sess) => {
      const card = el('div', { className: 'result-card' });
      const agentName = sess.agent_name || 'unknown-agent';
      const scopeVariant = sess.scope === 'project' ? 'emerald' : (sess.scope === 'unknown' ? 'rose' : 'subtle');

      const headerLeft = el('div', { className: 'control-row', style: { flexWrap: 'wrap' } },
        createBadge(agentName, 'subtle', true),
        createBadge((sess.status || 'active').toUpperCase(), getSessionStatusVariant(sess.status), true),
        createBadge(sess.scope || 'unknown', scopeVariant, true),
        sess.project_id ? createBadge(sess.project_id, 'subtle', true) : null,
        createMatchTierBadge(sess.match_tier),
        sess.user_id ? createBadge('user: ' + sess.user_id, 'subtle', true) : null
      );

      const replayBtn = el('button', {
        type: 'button',
        className: 'btn btn-emerald',
        onClick: () => showSessionReplayModal(sess.id)
      }, 'Replay');

      card.appendChild(el('div', { className: 'card-header', style: { marginBottom: '8px' } },
        headerLeft,
        replayBtn
      ));

      card.appendChild(el('div', { style: { fontSize: '14px', marginBottom: '8px' } },
        sess.summary ? sess.summary : el('span', { className: 'text-muted' }, 'No session summary recorded.')
      ));

      const sessScopeLabel = sess.scope === 'project' && sess.project_id ? ('project/' + sess.project_id) : (sess.scope || 'unknown');
      card.appendChild(createProvenanceLine(
        'agent: ' + agentName + ' · scope: ' + sessScopeLabel + ' · session: ' + sess.id + ' · started: ' + formatTimestamp(sess.started_at) +
        (sess.ended_at ? ' · ended: ' + formatTimestamp(sess.ended_at) : '')
      ));

      container.appendChild(card);
    });
  }

  async function loadShortSessions() {
    const container = document.getElementById('shortTermListContainer');
    if (!container) return;

    const projInput = document.getElementById('shortSessionsProject');
    const statusSelect = document.getElementById('shortSessionsStatus');
    const chkAncestors = document.getElementById('shortSessionsCheckAncestors');
    const chkChildren = document.getElementById('shortSessionsCheckChildren');
    const userInput = document.getElementById('shortSessionsInputUserId');
    let projVal = projInput ? projInput.value.trim() : '';
    if (projVal.toLowerCase() === 'all projects') projVal = '';

    const params = new URLSearchParams();
    if (projVal) params.set('project_id', projVal);
    if (statusSelect && statusSelect.value) params.set('status', statusSelect.value);
    params.set('include_ancestors', chkAncestors ? (chkAncestors.checked ? 'true' : 'false') : 'true');
    params.set('include_children', chkChildren && chkChildren.checked ? 'true' : 'false');
    if (userInput && userInput.value.trim()) params.set('user_id', userInput.value.trim());
    params.set('limit', '50');

    const cacheKey = params.toString() || 'default';
    const isDefaultSessQuery = !projVal && !statusSelect?.value && !userInput?.value.trim() && (chkAncestors?.checked !== false) && !chkChildren?.checked;
    const cachedSessions = swrCache.sessions.get(cacheKey) || (isDefaultSessQuery ? swrCache.sessions.get('default') : null);
    if (cachedSessions) {
      renderShortSessionsList(container, cachedSessions, true);
    } else {
      container.replaceChildren(
        createSkeletonLoader('list', 3, 'Loading sessions...')
      );
    }

    try {
      const resp = await apiFetch('/sessions?' + params.toString());
      if (!resp.ok) throw new Error('Failed to load sessions: ' + resp.status);
      const data = await resp.json();
      const sessions = Array.isArray(data.sessions) ? data.sessions : [];
      swrCache.sessions.set(cacheKey, sessions);
      if (isDefaultSessQuery) swrCache.sessions.set('default', sessions);
      renderShortSessionsList(container, sessions, false);
    } catch (err) {
      if (!cachedSessions) {
        container.replaceChildren(
          el('div', { className: 'toast toast-rose', style: { position: 'static' } },
            el('span', {}, 'Error loading sessions: ' + err.message)
          )
        );
      }
    }
  }

  async function showSessionReplayModal(sessionId) {
    showModal(
      'Session Replay: ' + sessionId,
      [createSkeletonLoader('list', 3, 'Loading session replay timeline...')],
      []
    );

    try {
      let resp = await apiFetch('/sessions/' + encodeURIComponent(sessionId) + '/replay');
      let replayData = null;

      if (resp.status === 404) {
        resp = await apiFetch('/sessions/' + encodeURIComponent(sessionId));
        if (!resp.ok) throw new Error('Session not found (' + resp.status + ')');
        const details = await resp.json();
        const timeline = [];
        (details.observations || []).forEach((o) => {
          timeline.push({
            kind: 'observation',
            timestamp: o.created_at,
            id: o.id,
            title: o.tool_name || o.kind || 'observation',
            detail: o.output || o.input || null
          });
        });
        (details.notes || []).forEach((n) => {
          timeline.push({
            kind: 'note',
            timestamp: n.created_at,
            id: n.id,
            title: n.title || n.type || 'note',
            detail: n.content || null
          });
        });
        (details.actions || []).forEach((a) => {
          timeline.push({
            kind: 'action',
            timestamp: a.created_at,
            id: a.id,
            title: a.title || 'action',
            detail: a.description || null
          });
        });
        timeline.sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
        replayData = { session: details.session, timeline };
      } else if (!resp.ok) {
        throw new Error('Replay request failed: ' + resp.status);
      } else {
        replayData = await resp.json();
      }

      const sess = replayData.session || {};
      const timeline = Array.isArray(replayData.timeline) ? replayData.timeline : [];

      const bodyNodes = [
        el('div', { className: 'control-row mb-4', style: { flexWrap: 'wrap' } },
          createBadge(sess.agent_name || 'unknown-agent', 'subtle', true),
          createBadge((sess.status || 'unknown').toUpperCase(), getSessionStatusVariant(sess.status), true),
          sess.project_id ? createBadge(sess.project_id, 'emerald', true) : createBadge(sess.scope || 'unknown', 'subtle', true),
          el('span', { className: 'text-muted text-mono', style: { fontSize: '12px' } },
            'Started: ' + formatTimestamp(sess.started_at)
          )
        ),
        sess.summary ? el('div', { className: 'result-card', style: { marginBottom: '12px' } },
          el('strong', {}, 'Summary: '),
          sess.summary
        ) : null
      ];

      if (timeline.length === 0) {
        bodyNodes.push(el('div', { className: 'text-muted', style: { padding: '16px', textAlign: 'center' } }, 'No timeline events recorded for this session.'));
      } else {
        const listEl = el('div', { className: 'replay-timeline' });
        timeline.forEach((item) => {
          const kind = item.kind || 'observation';
          const kindVariant = kind === 'note' ? 'emerald' : (kind === 'action' ? 'amber' : 'subtle');
          listEl.appendChild(
            el('div', { className: 'replay-item kind-' + kind },
              el('div', { className: 'control-row', style: { justifyContent: 'space-between', marginBottom: '4px' } },
                el('div', { className: 'control-row' },
                  createBadge(kind.toUpperCase(), kindVariant, true),
                  el('strong', { style: { fontSize: '14px' } }, item.title || item.id)
                ),
                el('span', { className: 'text-muted text-mono', style: { fontSize: '12px' } }, formatTimestamp(item.timestamp))
              ),
              item.detail ? el('div', { style: { fontSize: '12px', color: 'var(--text-secondary)', whiteSpace: 'pre-wrap' } }, item.detail) : null
            )
          );
        });
        bodyNodes.push(listEl);
      }

      showModal(
        'Session Replay: ' + sessionId,
        bodyNodes,
        []
      );
    } catch (err) {
      showModal(
        'Session Replay Error',
        [el('div', { className: 'toast toast-rose', style: { position: 'static' } }, 'Error: ' + err.message)],
        []
      );
    }
  }

  function renderShortActionsList(container, actions, isUpdating = false) {
    container.replaceChildren();
    if (isUpdating) {
      container.appendChild(
        el('div', { style: { marginBottom: '8px' } }, el('span', { className: 'swr-updating-badge', textContent: 'updating' }))
      );
    }
    if (actions.length === 0) {
      container.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px', textAlign: 'center' } }, 'No next actions match the current filters.')
      );
      return;
    }

    actions.forEach((act) => {
      const card = el('div', { className: 'result-card', id: 'actionCard_' + act.id });
      const scopeVariant = act.scope === 'project' ? 'emerald' : (act.scope === 'unknown' ? 'rose' : 'subtle');
      const isTerminal = act.status === 'done' || act.status === 'dismissed';
      const overdue = isActionOverdue(act);

      const statusBadge = createBadge((act.status || 'ready').toUpperCase(), getActionStatusVariant(act.status), true);

      const headerLeft = el('div', { className: 'control-row', style: { flexWrap: 'wrap' } },
        createBadge((act.priority || 'normal').toUpperCase(), getActionPriorityVariant(act.priority), true),
        statusBadge,
        createBadge(act.scope || 'unknown', scopeVariant, true),
        act.project_id ? createBadge(act.project_id, 'subtle', true) : null,
        createMatchTierBadge(act.match_tier),
        overdue ? el('span', { className: 'overdue-pill' }, '[OVERDUE]') : null
      );

      const editBtn = el('button', {
        type: 'button',
        className: 'btn',
        onClick: () => openActionModal(act)
      }, el('span', { className: 'icon-swap-slot icon-swap-in' }, createSvgIcon('edit')), el('span', { className: 'btn-label' }, 'Edit'));

      const doneBtn = el('button', {
        type: 'button',
        className: 'btn btn-emerald',
        'data-action-btn': 'done',
        disabled: isTerminal,
        onClick: () => {
          swapIconWithBlur(doneBtn, 'Completing...', 'check');
          updateActionStatus(act.id, 'done', card, act.status || 'ready');
        }
      }, el('span', { className: 'icon-swap-slot icon-swap-in' }, createSvgIcon('check')), el('span', { className: 'btn-label' }, 'Done'));

      const dismissBtn = el('button', {
        type: 'button',
        className: 'btn',
        'data-action-btn': 'dismissed',
        disabled: isTerminal,
        onClick: () => {
          swapIconWithBlur(dismissBtn, 'Dismissing...', 'close');
          updateActionStatus(act.id, 'dismissed', card, act.status || 'ready');
        }
      }, el('span', { className: 'icon-swap-slot icon-swap-in' }, createSvgIcon('close')), el('span', { className: 'btn-label' }, 'Dismiss'));

      card.appendChild(el('div', { className: 'card-header', style: { marginBottom: '8px' } },
        headerLeft,
        el('div', { className: 'control-row' }, editBtn, doneBtn, dismissBtn)
      ));

      card.appendChild(el('div', { className: 'font-semibold', style: { fontSize: '14px', marginBottom: '4px' } }, act.title));
      if (act.description) {
        card.appendChild(el('div', { style: { fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '8px' } }, act.description));
      }
      if (act.blocked_reason) {
        card.appendChild(el('div', { style: { fontSize: '12px', color: 'var(--accent-rose)', marginBottom: '8px' } }, 'Blocked: ' + act.blocked_reason));
      }
      const metaTags = el('div', { className: 'tag-list', style: { marginBottom: '4px' } });
      if (act.due_at) {
        metaTags.appendChild(createBadge('due: ' + formatTimestamp(act.due_at), overdue ? 'rose' : 'amber', true));
      }
      if (act.remind_at) {
        metaTags.appendChild(createBadge('remind: ' + formatTimestamp(act.remind_at), 'subtle', true));
      }
      if (act.recurrence) {
        metaTags.appendChild(createBadge('repeat: ' + act.recurrence, 'emerald', true));
      }
      if (act.snooze_until) {
        metaTags.appendChild(createBadge('snoozed: ' + formatTimestamp(act.snooze_until), 'subtle', true));
      }
      if (act.user_id) {
        metaTags.appendChild(createBadge('user: ' + act.user_id, 'subtle', true));
      }
      if (metaTags.children.length > 0) {
        card.appendChild(metaTags);
      }

      const actScopeLabel = act.scope === 'project' && act.project_id ? ('project/' + act.project_id) : (act.scope || 'unknown');
      card.appendChild(createProvenanceLine(
        'scope: ' + actScopeLabel + (act.session_id ? ' · session: ' + act.session_id : '') + ' · id: ' + act.id + ' · updated: ' + formatTimestamp(act.updated_at || act.created_at)
      ));

      container.appendChild(card);
    });
  }

  function openActionModal(existingAction = null) {
    const isEdit = Boolean(existingAction && existingAction.id);
    const scopeSelect = el('select', { id: 'actionModalScope', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'project', selected: !existingAction || existingAction.scope === 'project' }, 'project (requires project_id)'),
      el('option', { value: 'global', selected: Boolean(existingAction && existingAction.scope === 'global') }, 'global'),
      el('option', { value: 'unknown', selected: Boolean(existingAction && existingAction.scope === 'unknown') }, 'unknown')
    );

    const projWrapper = el('div', { className: 'searchable-dropdown flex-1', style: { width: '100%' } });
    const projectInput = el('input', {
      id: 'actionModalProject',
      type: 'text',
      className: 'form-input input-w-full-pr',
      'aria-label': 'Action Project ID',
      value: existingAction && existingAction.project_id ? existingAction.project_id : '',
      placeholder: 'Project ID (e.g. acme/socials/calendar)...'
    });
    projWrapper.appendChild(projectInput);
    attachSearchableProjectDropdown(projWrapper, projectInput, { includeAllOption: false });

    const syncActionScopeDisabled = () => {
      const isProj = scopeSelect.value === 'project';
      projectInput.disabled = !isProj;
      if (!isProj) projectInput.value = '';
    };
    scopeSelect.addEventListener('change', syncActionScopeDisabled);
    syncActionScopeDisabled();

    const titleInput = el('input', {
      id: 'actionModalTitle',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: existingAction && existingAction.title ? existingAction.title : '',
      placeholder: 'Next action title...'
    });

    const descTextarea = el('textarea', {
      id: 'actionModalDescription',
      className: 'form-textarea',
      placeholder: 'Action details, checklist, or reminder notes...',
      textContent: existingAction && existingAction.description ? existingAction.description : ''
    });

    const prioritySelect = el('select', { id: 'actionModalPriority', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'low', selected: Boolean(existingAction && existingAction.priority === 'low') }, 'low'),
      el('option', { value: 'normal', selected: !existingAction || existingAction.priority === 'normal' }, 'normal'),
      el('option', { value: 'high', selected: Boolean(existingAction && existingAction.priority === 'high') }, 'high'),
      el('option', { value: 'urgent', selected: Boolean(existingAction && existingAction.priority === 'urgent') }, 'urgent')
    );

    const statusSelect = el('select', { id: 'actionModalStatus', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'ready', selected: !existingAction || existingAction.status === 'ready' }, 'ready'),
      el('option', { value: 'in_progress', selected: Boolean(existingAction && existingAction.status === 'in_progress') }, 'in_progress'),
      el('option', { value: 'blocked', selected: Boolean(existingAction && existingAction.status === 'blocked') }, 'blocked'),
      el('option', { value: 'done', selected: Boolean(existingAction && existingAction.status === 'done') }, 'done'),
      el('option', { value: 'dismissed', selected: Boolean(existingAction && existingAction.status === 'dismissed') }, 'dismissed')
    );

    const dueAtInput = el('input', {
      id: 'actionModalDueAt',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: existingAction && existingAction.due_at ? existingAction.due_at : '',
      placeholder: 'ISO UTC (e.g. 2026-11-25T17:00:00Z)'
    });

    const remindAtInput = el('input', {
      id: 'actionModalRemindAt',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: existingAction && existingAction.remind_at ? existingAction.remind_at : '',
      placeholder: 'ISO UTC (e.g. 2026-11-25T15:00:00Z)'
    });

    const recurrenceInput = el('input', {
      id: 'actionModalRecurrence',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: existingAction && existingAction.recurrence ? existingAction.recurrence : '',
      placeholder: 'Cron or ISO duration (e.g. P1W, @daily, 0 9 * * 1)'
    });

    const snoozeUntilInput = el('input', {
      id: 'actionModalSnoozeUntil',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: existingAction && existingAction.snooze_until ? existingAction.snooze_until : '',
      placeholder: 'ISO UTC (e.g. 2026-11-23T09:00:00Z)'
    });

    const userIdInput = el('input', {
      id: 'actionModalUserId',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: existingAction && existingAction.user_id ? existingAction.user_id : '',
      placeholder: 'Optional user_id'
    });

    const bodyNodes = [
      el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' } },
        el('div', {},
          el('label', { for: 'actionModalScope', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'SCOPE *'),
          scopeSelect
        ),
        el('div', {},
          el('label', { for: 'actionModalProject', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'PROJECT ID'),
          projWrapper
        )
      ),
      el('div', {},
        el('label', { for: 'actionModalTitle', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'TITLE *'),
        titleInput
      ),
      el('div', {},
        el('label', { for: 'actionModalDescription', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'DESCRIPTION (OPTIONAL)'),
        descTextarea
      ),
      el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '8px' } },
        el('div', {},
          el('label', { for: 'actionModalPriority', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'PRIORITY'),
          prioritySelect
        ),
        el('div', {},
          el('label', { for: 'actionModalStatus', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'STATUS'),
          statusSelect
        ),
        el('div', {},
          el('label', { for: 'actionModalUserId', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'USER ID'),
          userIdInput
        )
      ),
      el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' } },
        el('div', {},
          el('label', { for: 'actionModalDueAt', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'DUE AT (UTC ISO)'),
          dueAtInput
        ),
        el('div', {},
          el('label', { for: 'actionModalRemindAt', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'REMIND AT (UTC ISO)'),
          remindAtInput
        )
      ),
      el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' } },
        el('div', {},
          el('label', { for: 'actionModalRecurrence', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'RECURRENCE'),
          recurrenceInput
        ),
        el('div', {},
          el('label', { for: 'actionModalSnoozeUntil', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'SNOOZE UNTIL (UTC ISO)'),
          snoozeUntilInput
        )
      )
    ];

    showModal(isEdit ? 'Edit Action · ' + existingAction.id : 'Create Next Action / Reminder', bodyNodes, [
      {
        label: isEdit ? 'Save Action' : 'Create Action',
        variant: 'primary',
        onClick: async (_e, close) => {
          const scope = scopeSelect.value;
          const projectId = scope === 'project' ? projectInput.value.trim() : null;
          const title = titleInput.value.trim();
          if (scope === 'project' && !projectId) {
            showToast('project_id is required when scope is project', 'amber');
            return;
          }
          if (!title) {
            showToast('Action title is required', 'amber');
            return;
          }

          const payload = {
            scope,
            project_id: projectId,
            title,
            description: descTextarea.value.trim() || null,
            priority: prioritySelect.value,
            status: statusSelect.value,
            due_at: dueAtInput.value.trim() || null,
            remind_at: remindAtInput.value.trim() || null,
            recurrence: recurrenceInput.value.trim() || null,
            snooze_until: snoozeUntilInput.value.trim() || null,
            user_id: userIdInput.value.trim() || null
          };

          const submitBtn = _e && _e.currentTarget ? _e.currentTarget : null;
          try {
            if (submitBtn) {
              submitBtn.disabled = true;
              submitBtn.textContent = 'Saving...';
            }
            const url = isEdit ? ('/actions/' + encodeURIComponent(existingAction.id)) : '/actions';
            const resp = await apiFetch(url, {
              method: isEdit ? 'PATCH' : 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload)
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) {
              throw new Error(data.error?.message || 'Action request failed: ' + resp.status);
            }
            swrCache.actions.clear();
            const nextOcc = data.action && data.action.next_occurrence;
            showToast(
              nextOcc
                ? ('Action saved. Next occurrence scheduled for ' + formatTimestamp(nextOcc.due_at || nextOcc.remind_at))
                : (isEdit ? 'Action updated.' : 'Action created.'),
              'emerald'
            );
            close();
            fetchStats();
            loadShortActions();
          } catch (err) {
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = isEdit ? 'Save Action' : 'Create Action';
            }
            showToast('Action error: ' + err.message, 'rose');
          }
        }
      }
    ]);
  }

  async function loadShortActions() {
    const container = document.getElementById('shortTermListContainer');
    if (!container) return;

    const projInput = document.getElementById('shortActionsProject');
    const statusSelect = document.getElementById('shortActionsStatus');
    const chkAncestors = document.getElementById('shortActionsCheckAncestors');
    const chkChildren = document.getElementById('shortActionsCheckChildren');
    const chkDueOnly = document.getElementById('shortActionsCheckDueOnly');
    const userInput = document.getElementById('shortActionsInputUserId');

    let projVal = projInput ? projInput.value.trim() : '';
    if (projVal.toLowerCase() === 'all projects') projVal = '';
    const dueOnly = Boolean(chkDueOnly && chkDueOnly.checked);
    const statusFilter = statusSelect && statusSelect.value ? statusSelect.value : '';

    const params = new URLSearchParams();
    if (projVal) params.set('project_id', projVal);
    params.set('include_ancestors', chkAncestors ? (chkAncestors.checked ? 'true' : 'false') : 'true');
    params.set('include_children', chkChildren && chkChildren.checked ? 'true' : 'false');
    if (userInput && userInput.value.trim()) params.set('user_id', userInput.value.trim());
    if (!dueOnly && statusFilter) params.set('status', statusFilter);
    params.set('limit', '50');

    const cacheKey = (dueOnly ? 'due:' : 'all:') + (params.toString() || 'default');
    const cachedActions = swrCache.actions.get(cacheKey);
    if (cachedActions) {
      renderShortActionsList(container, cachedActions, true);
    } else {
      container.replaceChildren(
        createSkeletonLoader('list', 3, 'Loading next actions...')
      );
    }

    try {
      const endpoint = dueOnly ? '/dashboard/api/actions/due?' : '/actions?';
      const resp = await apiFetch(endpoint + params.toString());
      if (!resp.ok) throw new Error('Failed to load actions: ' + resp.status);
      const data = await resp.json();
      let actions = Array.isArray(data.actions) ? data.actions : [];
      if (dueOnly && statusFilter) {
        actions = actions.filter((a) => a.status === statusFilter);
      }
      swrCache.actions.set(cacheKey, actions);
      renderShortActionsList(container, actions, false);
    } catch (err) {
      if (!cachedActions) {
        container.replaceChildren(
          el('div', { className: 'toast toast-rose', style: { position: 'static' } },
            el('span', {}, 'Error loading actions: ' + err.message)
          )
        );
      }
    }
  }

  async function updateActionStatus(actionId, status, cardEl = null, previousStatus = 'ready') {
    const targetCard = cardEl || document.getElementById('actionCard_' + actionId);
    if (targetCard) {
      targetCard.setAttribute('data-optimistic', 'true');
      targetCard.style.borderColor = 'var(--accent-emerald-border)';
      const buttons = targetCard.querySelectorAll('button');
      buttons.forEach((b) => { b.disabled = true; });
    }

    try {
      const resp = await apiFetch('/actions/' + encodeURIComponent(actionId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
      });
      if (!resp.ok) throw new Error('Update failed: ' + resp.status);
      const data = await resp.json().catch(() => ({}));
      if (targetCard) {
        targetCard.removeAttribute('data-optimistic');
        targetCard.style.borderColor = '';
      }
      swrCache.actions.clear();

      const nextOcc = data.action && data.action.next_occurrence;
      const statusMsg = nextOcc
        ? ('Action marked as ' + status + '. Next occurrence scheduled for ' + formatTimestamp(nextOcc.due_at || nextOcc.remind_at))
        : ('Action marked as ' + status);

      showUndoToast(statusMsg, async () => {
        const revertResp = await apiFetch('/actions/' + encodeURIComponent(actionId), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: previousStatus })
        });
        if (revertResp.ok) {
          swrCache.actions.clear();
          showToast('Restored action to ' + previousStatus, 'emerald', 2500);
          loadShortActions();
          fetchStats();
        }
      });

      loadShortActions();
      fetchStats();
    } catch (err) {
      // Rollback optimistic change on server error
      if (targetCard) {
        targetCard.removeAttribute('data-optimistic');
        targetCard.style.borderColor = '';
        const buttons = targetCard.querySelectorAll('button');
        buttons.forEach((b) => { b.disabled = false; });
        const doneBtn = targetCard.querySelector('[data-action-btn="done"]');
        const dismissBtn = targetCard.querySelector('[data-action-btn="dismissed"]');
        if (doneBtn) swapIconWithBlur(doneBtn, 'Done', 'check');
        if (dismissBtn) swapIconWithBlur(dismissBtn, 'Dismiss', 'close');
      }
      showToast('Failed to update action: ' + err.message, 'rose');
    }
  }

  // =========================================================================
  // Knowledge Graph Tab (SVG Renderer + Side Inspector)
  // =========================================================================
  const GRAPH_TYPE_COLORS = {
    project: '#F59E0B',
    entity: '#10B981',
    note: '#10B981',
    lesson: '#FB7185',
    concept: '#047857',
    file: '#9CA3AF',
    session: '#F59E0B',
    action: '#FB7185',
    summary: '#F59E0B',
    trajectory: '#9CA3AF',
    observation: '#9CA3AF'
  };

  const SYNTHETIC_GRAPH_EDGE_TYPES = new Set([
    'has_concept',
    'touches_file',
    'supersedes',
    'from_session',
    'cites_source',
    'belongs_to_project',
    'child_of_project',
    'matches_project',
    'matches_entity'
  ]);

  let rawGraphData = null;
  let graphShowSessions = false;
  let graphShowEntities = false;
  let graphShowRawObservations = false;
  let graphShowHistory = false;
  let graphFullscreen = false;
  let graphPulseAnim = !(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  let graphPulseRafId = null;
  let triggerGraphLivePulse = null;

  function stopGraphPulseAnim() {
    if (graphPulseRafId !== null) {
      cancelAnimationFrame(graphPulseRafId);
      graphPulseRafId = null;
    }
    triggerGraphLivePulse = null;
  }

  function setGraphFullscreen(active) {
    graphFullscreen = Boolean(active);
    document.body.classList.toggle('graph-fullscreen', graphFullscreen);
    const headerBtn = document.getElementById('btnToggleGraphFullscreen');
    if (headerBtn) {
      headerBtn.setAttribute('aria-pressed', graphFullscreen ? 'true' : 'false');
      headerBtn.classList.toggle('btn-primary', graphFullscreen);
      setButtonLabel(headerBtn, graphFullscreen ? 'Exit Full Screen' : 'Full Screen');
    }
    const toolbarBtn = document.getElementById('btnGraphToolbarFullscreen');
    if (toolbarBtn) {
      toolbarBtn.classList.toggle('active', graphFullscreen);
      toolbarBtn.textContent = graphFullscreen ? 'Exit' : 'Expand';
    }
  }

  let savedGraphInspectorEmpty = null;

  function initGraphTab() {
    const inspector = document.getElementById('graphInspectorContainer');
    const emptyEl = inspector ? inspector.querySelector('.graph-inspector-empty') : null;
    if (emptyEl) {
      savedGraphInspectorEmpty = emptyEl.cloneNode(true);
    }

    const graphWrapper = document.getElementById('graphProjectDropdownWrapper');
    const graphInput = document.getElementById('graphFilterProject');
    if (graphWrapper && graphInput) {
      attachSearchableProjectDropdown(graphWrapper, graphInput, {
        includeAllOption: true,
        allOptionLabel: 'All Projects',
        onSelect: () => loadGraph(),
        onEnter: () => loadGraph()
      });
    }

    const btnLoad = document.getElementById('btnLoadGraph');
    if (btnLoad) btnLoad.addEventListener('click', loadGraph);
    const scopeSel = document.getElementById('graphFilterScope');
    if (scopeSel) scopeSel.addEventListener('change', loadGraph);
    const limitSel = document.getElementById('graphFilterLimit');
    if (limitSel) limitSel.addEventListener('change', loadGraph);
    const depthSel = document.getElementById('graphFilterDepth');
    if (depthSel) depthSel.addEventListener('change', loadGraph);
    const entityTypeSel = document.getElementById('graphFilterEntityType');
    if (entityTypeSel) entityTypeSel.addEventListener('change', loadGraph);
    const chkAncestors = document.getElementById('graphCheckAncestors');
    if (chkAncestors) chkAncestors.addEventListener('change', loadGraph);
    const chkChildren = document.getElementById('graphCheckChildren');
    if (chkChildren) chkChildren.addEventListener('change', loadGraph);
    const chkGlobal = document.getElementById('graphCheckGlobal');
    if (chkGlobal) chkGlobal.addEventListener('change', loadGraph);

    const btnAddEntity = document.getElementById('btnOpenAddEntityModal');
    if (btnAddEntity) btnAddEntity.addEventListener('click', openAddEntityModal);
    const btnLinkNodes = document.getElementById('btnOpenLinkNodesModal');
    if (btnLinkNodes) btnLinkNodes.addEventListener('click', () => openLinkNodesModal());
    const btnFullscreen = document.getElementById('btnToggleGraphFullscreen');
    if (btnFullscreen) {
      btnFullscreen.addEventListener('click', () => setGraphFullscreen(!graphFullscreen));
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && graphFullscreen) {
        const openModal = document.querySelector('.modal-backdrop.open, .modal-overlay.open, dialog[open]');
        if (!openModal) {
          setGraphFullscreen(false);
        }
      }
    });
  }

  function prepareVisibleGraph(rawData) {
    const rawNodes = Array.isArray(rawData && rawData.nodes) ? rawData.nodes : [];
    const rawEdges = Array.isArray(rawData && rawData.edges) ? rawData.edges : [];

    let hiddenCount = 0;
    const visibleNodes = [];
    const visibleNodeMap = new Map();

    rawNodes.forEach((n) => {
      if (!graphShowRawObservations && n.type === 'observation') {
        hiddenCount++;
        return;
      }
      if (!graphShowSessions && n.type === 'session') {
        hiddenCount++;
        return;
      }
      if (!graphShowEntities && n.type === 'entity') {
        hiddenCount++;
        return;
      }
      const nodeMeta = n.meta || n.metadata;
      if (!graphShowHistory && nodeMeta && Number(nodeMeta.is_latest) === 0) {
        hiddenCount++;
        return;
      }
      visibleNodes.push(n);
      visibleNodeMap.set(n.id, n);
    });

    const visibleEdges = [];
    const edgeKeySet = new Set();
    const hasSessionParent = new Set();

    rawEdges.forEach((e) => {
      if (!visibleNodeMap.has(e.source) || !visibleNodeMap.has(e.target)) return;
      const key = e.source + '\0' + e.type + '\0' + e.target;
      if (edgeKeySet.has(key)) return;
      edgeKeySet.add(key);
      visibleEdges.push(e);
      if (e.type === 'from_session') {
        hasSessionParent.add(e.source);
      }
    });

    // Drop virtual concept/file nodes orphaned by hidden superseded notes
    if (!graphShowHistory) {
      const connectedIds = new Set();
      visibleEdges.forEach((e) => {
        connectedIds.add(e.source);
        connectedIds.add(e.target);
      });
      for (let i = visibleNodes.length - 1; i >= 0; i--) {
        const n = visibleNodes[i];
        if ((n.type === 'concept' || n.type === 'file') && !connectedIds.has(n.id)) {
          visibleNodes.splice(i, 1);
          visibleNodeMap.delete(n.id);
          hiddenCount++;
        }
      }
    }

    // Synthesize project parent hub nodes (project:<project_id>) so clusters organize by project
    const projectIds = new Set();
    visibleNodes.forEach((n) => {
      if (n.type !== 'project' && typeof n.project_id === 'string' && n.project_id.trim()) {
        projectIds.add(n.project_id.trim());
      }
    });

    projectIds.forEach((pid) => {
      const projNodeId = 'project:' + pid;
      if (!visibleNodeMap.has(projNodeId)) {
        const projNode = {
          id: projNodeId,
          type: 'project',
          label: pid,
          scope: 'project',
          project_id: pid
        };
        visibleNodes.push(projNode);
        visibleNodeMap.set(projNodeId, projNode);
      }
    });

    // Link hierarchical subprojects to their nearest existing ancestor project hub (recursive: a/b/c -> a/b -> a)
    projectIds.forEach((pid) => {
      let ancestor = pid;
      while (ancestor.includes('/')) {
        ancestor = ancestor.slice(0, ancestor.lastIndexOf('/'));
        const parentId = 'project:' + ancestor;
        if (visibleNodeMap.has(parentId)) {
          const childId = 'project:' + pid;
          const key = childId + '\0child_of_project\0' + parentId;
          if (!edgeKeySet.has(key)) {
            edgeKeySet.add(key);
            visibleEdges.push({ source: childId, target: parentId, type: 'child_of_project' });
          }
          break;
        }
      }
    });

    // Link project-scoped records to their project parent hub (preserving project -> session -> note/action hierarchy)
    visibleNodes.forEach((n) => {
      if (n.type === 'project' || n.type === 'concept' || n.type === 'file') return;
      if (typeof n.project_id !== 'string' || !n.project_id.trim()) return;
      if (hasSessionParent.has(n.id)) return;
      const projNodeId = 'project:' + n.project_id.trim();
      if (!visibleNodeMap.has(projNodeId)) return;
      const key = n.id + '\0belongs_to_project\0' + projNodeId;
      if (!edgeKeySet.has(key)) {
        edgeKeySet.add(key);
        visibleEdges.push({ source: n.id, target: projNodeId, type: 'belongs_to_project' });
      }
    });

    // Keep matching concept nodes separate from their project hub, linked via matches_project
    const projectNodeByLower = new Map();
    projectIds.forEach((pid) => {
      projectNodeByLower.set(pid.toLowerCase(), 'project:' + pid);
    });

    visibleNodes.forEach((n) => {
      if (n.type !== 'concept') return;
      const normLabel = typeof n.label === 'string' ? n.label.trim().toLowerCase() : '';
      if (!normLabel) return;
      const projNodeId = projectNodeByLower.get(normLabel);
      if (!projNodeId || !visibleNodeMap.has(projNodeId)) return;
      const key = n.id + '\0matches_project\0' + projNodeId;
      if (!edgeKeySet.has(key)) {
        edgeKeySet.add(key);
        visibleEdges.push({ source: n.id, target: projNodeId, type: 'matches_project' });
      }
    });

    return { nodes: visibleNodes, edges: visibleEdges, hiddenCount };
  }

  function renderGraphSnapshot(data, isUpdating = false) {
    const statsBadge = document.getElementById('graphStatsBadge');
    rawGraphData = data;
    const prepared = prepareVisibleGraph(data);
    graphData = { nodes: prepared.nodes, edges: prepared.edges };
    selectedGraphNodeId = null;

    if (statsBadge) {
      const hiddenSuffix = prepared.hiddenCount > 0 ? ' (' + prepared.hiddenCount + ' hidden)' : '';
      statsBadge.textContent =
        prepared.nodes.length + ' nodes · ' + prepared.edges.length + ' edges' + hiddenSuffix + (isUpdating ? ' (updating)' : '');
    }

    renderGraphLegend();
    renderGraphSvg(prepared.nodes, prepared.edges);

    const inspector = document.getElementById('graphInspectorContainer');
    if (inspector) {
      if (savedGraphInspectorEmpty) {
        inspector.replaceChildren(savedGraphInspectorEmpty.cloneNode(true));
      } else if (!inspector.querySelector('.graph-inspector-empty')) {
        inspector.replaceChildren(
          el('div', { className: 'text-muted' }, 'Click any node in the graph to inspect its metadata, provenance, and connections.')
        );
      }
      initBlurHashPlaceholders();
    }
  }

  async function loadGraph() {
    const canvasWrap = document.getElementById('graphCanvasContainer');
    if (!canvasWrap) return;

    const projInput = document.getElementById('graphFilterProject');
    const scopeSel = document.getElementById('graphFilterScope');
    const limitSel = document.getElementById('graphFilterLimit');
    const depthSel = document.getElementById('graphFilterDepth');
    const entityTypeSel = document.getElementById('graphFilterEntityType');
    const chkAncestors = document.getElementById('graphCheckAncestors');
    const chkChildren = document.getElementById('graphCheckChildren');
    const chkGlobal = document.getElementById('graphCheckGlobal');

    let projVal = projInput ? projInput.value.trim() : '';
    if (projVal.toLowerCase() === 'all projects') projVal = '';

    const params = new URLSearchParams();
    if (projVal) params.set('project_id', projVal);
    if (scopeSel && scopeSel.value) params.set('scope', scopeSel.value);
    if (limitSel && limitSel.value) params.set('limit', limitSel.value);
    if (depthSel && depthSel.value) params.set('depth', depthSel.value);
    if (entityTypeSel && entityTypeSel.value && entityTypeSel.value !== 'all') {
      params.set('entity_type', entityTypeSel.value);
    }
    params.set('include_ancestors', chkAncestors ? (chkAncestors.checked ? 'true' : 'false') : 'true');
    params.set('include_children', chkChildren && chkChildren.checked ? 'true' : 'false');
    params.set('include_global', chkGlobal && chkGlobal.checked ? 'true' : 'false');

    const cacheKey = params.toString() || 'default';
    const isDefaultGraphQuery = !projVal && !scopeSel?.value && (!entityTypeSel || entityTypeSel.value === 'all') && (!depthSel || depthSel.value === '1') && (!limitSel || limitSel.value === '80') && (chkAncestors?.checked !== false) && !chkChildren?.checked && !chkGlobal?.checked;
    const cachedGraph = swrCache.graph.get(cacheKey) || (isDefaultGraphQuery ? swrCache.graph.get('default') : null);
    if (cachedGraph) {
      renderGraphSnapshot(cachedGraph, true);
    } else {
      canvasWrap.replaceChildren(
        createSkeletonLoader('list', 3, 'Loading knowledge graph...')
      );
    }

    try {
      const resp = await apiFetch('/dashboard/api/graph?' + params.toString());
      if (!resp.ok) throw new Error('Graph request failed: ' + resp.status);
      const freshGraph = await resp.json();
      swrCache.graph.set(cacheKey, freshGraph);
      if (isDefaultGraphQuery) swrCache.graph.set('default', freshGraph);
      renderGraphSnapshot(freshGraph, false);
    } catch (err) {
      if (!cachedGraph) {
        canvasWrap.replaceChildren(
          el('div', { className: 'toast toast-rose', style: { position: 'static' } },
            el('span', {}, 'Error loading graph: ' + err.message)
          )
        );
      }
    }
  }

  function renderGraphLegend() {
    const legend = document.getElementById('graphLegend');
    if (!legend) return;
    legend.replaceChildren();
    Object.entries(GRAPH_TYPE_COLORS).forEach(([type, color]) => {
      const swatch = type === 'entity'
        ? el('span', { className: 'graph-legend-diamond', style: { backgroundColor: color } })
        : el('span', { className: 'graph-legend-swatch', style: { backgroundColor: color } });
      legend.appendChild(
        el('div', { className: 'graph-legend-item' },
          swatch,
          el('span', {}, type === 'entity' ? 'entity (diamond)' : type)
        )
      );
    });
  }

  let graphLabelMode = 'hubs'; // 'hubs' | 'all' | 'off'
  let graphActiveNeighbors = new Map();

  function getHopEdgeWidth(hop, nodeType) {
    if (nodeType === 'project' && hop === 0) return 2.5;
    if (hop === 0) return 2.1;
    if (hop === 1) return 1.25;
    if (hop === 2) return 0.78;
    return 0.48;
  }

  function buildTaperedEdgePath(ax, ay, qx, qy, bx, by, hwA, hwB) {
    const dx = bx - ax;
    const dy = by - ay;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = -dy / dist;
    const ny = dx / dist;

    const t1x = qx - ax;
    const t1y = qy - ay;
    const len1 = Math.hypot(t1x, t1y) || 1;
    const n1x = -t1y / len1;
    const n1y = t1x / len1;

    const t2x = bx - qx;
    const t2y = by - qy;
    const len2 = Math.hypot(t2x, t2y) || 1;
    const n2x = -t2y / len2;
    const n2y = t2x / len2;

    const hwM = (hwA + hwB) * 0.5;
    return (
      'M ' + (ax + n1x * hwA).toFixed(2) + ' ' + (ay + n1y * hwA).toFixed(2) +
      ' Q ' + (qx + nx * hwM).toFixed(2) + ' ' + (qy + ny * hwM).toFixed(2) +
      ' ' + (bx + n2x * hwB).toFixed(2) + ' ' + (by + n2y * hwB).toFixed(2) +
      ' L ' + (bx - n2x * hwB).toFixed(2) + ' ' + (by - n2y * hwB).toFixed(2) +
      ' Q ' + (qx - nx * hwM).toFixed(2) + ' ' + (qy - ny * hwM).toFixed(2) +
      ' ' + (ax - n1x * hwA).toFixed(2) + ' ' + (ay - n1y * hwA).toFixed(2) +
      ' Z'
    );
  }

  function getGraphNodeMaterial(type, isParent) {
    if (type === 'project' || type === 'session' || type === 'summary' || (isParent && (type === 'concept' || type === 'file'))) {
      return { auraId: 'neuronAuraGold', core: '#FEF3C7', edge: '#F59E0B' };
    }
    if (type === 'note' || type === 'entity') {
      return { auraId: 'neuronAuraEmerald', core: '#D1FAE5', edge: '#10B981' };
    }
    if (type === 'lesson' || type === 'action') {
      return { auraId: 'neuronAuraRose', core: '#FFE4E6', edge: '#FB7185' };
    }
    return { auraId: 'neuronAuraMist', core: '#F3F4F6', edge: '#9CA3AF' };
  }

  function computeGraphPositions(nodes, edges, width, height) {
    const cx = width / 2;
    const cy = height / 2;

    // 1. Build adjacency & degree maps
    const adj = new Map();
    const degree = new Map();
    nodes.forEach((n) => {
      adj.set(n.id, new Set());
      degree.set(n.id, 0);
    });
    edges.forEach((e) => {
      if (adj.has(e.source) && adj.has(e.target) && e.source !== e.target) {
        adj.get(e.source).add(e.target);
        adj.get(e.target).add(e.source);
      }
    });
    adj.forEach((neighbors, id) => {
      degree.set(id, neighbors.size);
    });

    // 2. Partition into connected components vs isolated leaf nodes
    const visited = new Set();
    const components = [];
    const isolated = [];
    nodes.forEach((n) => {
      if (visited.has(n.id)) return;
      if ((degree.get(n.id) || 0) === 0) {
        visited.add(n.id);
        isolated.push(n);
        return;
      }
      const comp = [];
      const queue = [n];
      visited.add(n.id);
      while (queue.length > 0) {
        const cur = queue.shift();
        comp.push(cur);
        const nbrs = adj.get(cur.id);
        if (nbrs) {
          nbrs.forEach((nbrId) => {
            if (!visited.has(nbrId)) {
              visited.add(nbrId);
              const nbrNode = nodes.find((x) => x.id === nbrId);
              if (nbrNode) queue.push(nbrNode);
            }
          });
        }
      }
      comp.sort((a, b) => {
        if (a.type === 'project' && b.type !== 'project') return -1;
        if (b.type === 'project' && a.type !== 'project') return 1;
        return (degree.get(b.id) || 0) - (degree.get(a.id) || 0);
      });
      components.push(comp);
    });
    components.sort((a, b) => b.length - a.length);

    // 3. Determine parent/hub nodes (all project hubs + highest-degree hubs)
    const parentIds = new Set();
    components.forEach((comp) => {
      if (comp.length === 0) return;
      const topDeg = degree.get(comp[0].id) || 0;
      if (comp[0].type === 'project' || topDeg >= 2) parentIds.add(comp[0].id);
      comp.forEach((n) => {
        const d = degree.get(n.id) || 0;
        if (
          n.type === 'project' ||
          d >= 4 ||
          (d >= 3 && (n.type === 'session' || n.type === 'summary' || n.type === 'entity' || n.type === 'note'))
        ) {
          parentIds.add(n.id);
        }
      });
    });

    // Compute degree-scaled 3D sphere radii with clear hierarchy:
    // project hubs > secondary hubs (concept/session/summary/entity) > notes/lessons/actions > leaves
    const radiusMap = new Map();
    nodes.forEach((n) => {
      const d = degree.get(n.id) || 0;
      const isParent = parentIds.has(n.id);
      let r = 4.2;
      if (n.type === 'project') {
        r = Math.min(26, 17 + Math.sqrt(d) * 2.4);
      } else if (n.type === 'note' || n.type === 'lesson' || n.type === 'action') {
        r = d === 0 ? 5.5 : Math.min(10.5, 6 + Math.sqrt(d) * 1.1);
      } else if (isParent) {
        r = Math.min(15, 9 + Math.sqrt(d) * 1.8);
      } else if (d >= 2) {
        r = Math.min(8.5, 5 + Math.sqrt(d) * 1.1);
      } else if (d === 1) {
        r = 4.5;
      } else {
        r = 3.5;
      }
      radiusMap.set(n.id, r);
    });

    // 4. Recursive Gravity-Well Layout (each level pulls its children with slightly softer gravity than the level above)
    const pos = new Map();
    const goldenAngle = 2.399963229728653;
    const nodeById = new Map();
    nodes.forEach((n) => nodeById.set(n.id, n));

    // 4a. Build recursive parent-child tree from root projects downward
    const parentOf = new Map(); // nodeId -> parentNodeId (null => map center)
    const depthOf = new Map(); // nodeId -> depth (1 = root project, 2 = subproject/note, 3 = concept/file, ...)
    const childrenOf = new Map(); // parentId (or '__root__') -> nodeId[]
    const addChild = (pId, cId) => {
      const key = pId || '__root__';
      let list = childrenOf.get(key);
      if (!list) {
        list = [];
        childrenOf.set(key, list);
      }
      list.push(cId);
    };

    const projectNodeSet = new Set();
    nodes.forEach((n) => {
      if (n.type === 'project') projectNodeSet.add(n.id);
    });

    const projectParentEdge = new Map();
    const conceptMatchedProject = new Map();
    edges.forEach((e) => {
      if (e.type === 'child_of_project') projectParentEdge.set(e.source, e.target);
      else if (e.type === 'matches_project') conceptMatchedProject.set(e.source, e.target);
    });

    const findNearestAncestorProject = (pid) => {
      let cur = pid;
      while (cur.includes('/')) {
        cur = cur.slice(0, cur.lastIndexOf('/'));
        const cand = 'project:' + cur;
        if (projectNodeSet.has(cand)) return cand;
      }
      return null;
    };

    // Level 1+: assign project hierarchy recursively (root -> sub -> sub-sub)
    const projectIdsSorted = Array.from(projectNodeSet).sort(
      (a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1)
    );
    projectIdsSorted.forEach((projId) => {
      const n = nodeById.get(projId);
      const pid = (n && n.project_id ? n.project_id : projId.replace(/^project:/, '')).trim();
      let pId = projectParentEdge.get(projId) || findNearestAncestorProject(pid);
      if (pId === projId || (pId && !projectNodeSet.has(pId))) pId = null;
      parentOf.set(projId, pId);
      depthOf.set(projId, pId ? (depthOf.get(pId) || 1) + 1 : 1);
      addChild(pId, projId);
    });

    // Assign matches_project concepts and project-scoped nodes directly to their project
    nodes.forEach((n) => {
      if (depthOf.has(n.id)) return;
      if (n.type === 'concept' && conceptMatchedProject.has(n.id)) {
        const targetProj = conceptMatchedProject.get(n.id);
        if (depthOf.has(targetProj)) {
          parentOf.set(n.id, targetProj);
          depthOf.set(n.id, (depthOf.get(targetProj) || 1) + 1);
          addChild(targetProj, n.id);
          return;
        }
      }
      if (typeof n.project_id === 'string' && n.project_id.trim()) {
        const pid = n.project_id.trim();
        const direct = 'project:' + pid;
        const pId = depthOf.has(direct) ? direct : findNearestAncestorProject(pid);
        if (pId && depthOf.has(pId)) {
          parentOf.set(n.id, pId);
          depthOf.set(n.id, (depthOf.get(pId) || 1) + 1);
          addChild(pId, n.id);
        }
      }
    });

    // BFS outward to assign remaining connected nodes (concepts, files, etc.) to their shallowest/highest-degree parent
    const bfsQueue = Array.from(depthOf.keys()).sort((a, b) => (depthOf.get(a) || 1) - (depthOf.get(b) || 1));
    let qHead = 0;
    while (qHead < bfsQueue.length) {
      const curId = bfsQueue[qHead++];
      const curDepth = depthOf.get(curId) || 1;
      const nbrs = adj.get(curId);
      if (!nbrs) continue;
      nbrs.forEach((nbrId) => {
        if (!depthOf.has(nbrId) && nodeById.has(nbrId)) {
          parentOf.set(nbrId, curId);
          depthOf.set(nbrId, curDepth + 1);
          addChild(curId, nbrId);
          bfsQueue.push(nbrId);
        }
      });
    }

    // Any remaining unattached nodes (global-only components or degree-0) form their own root at depth 1
    nodes
      .filter((n) => !depthOf.has(n.id))
      .sort((a, b) => (degree.get(b.id) || 0) - (degree.get(a.id) || 0) || (a.id < b.id ? -1 : 1))
      .forEach((startNode) => {
        if (depthOf.has(startNode.id)) return;
        parentOf.set(startNode.id, null);
        depthOf.set(startNode.id, 1);
        addChild(null, startNode.id);
        const q = [startNode.id];
        let h = 0;
        while (h < q.length) {
          const cur = q[h++];
          const d = depthOf.get(cur) || 1;
          const nbrs = adj.get(cur);
          if (!nbrs) continue;
          nbrs.forEach((nbrId) => {
            if (!depthOf.has(nbrId) && nodeById.has(nbrId)) {
              parentOf.set(nbrId, cur);
              depthOf.set(nbrId, d + 1);
              addChild(cur, nbrId);
              q.push(nbrId);
            }
          });
        }
      });

    // Compute subtree sizes recursively (so root project repulsion scales gently with connection count)
    const subtreeSize = new Map();
    const computeSubtreeSize = (id) => {
      const kids = childrenOf.get(id) || [];
      let total = 1;
      for (let i = 0; i < kids.length; i++) {
        total += computeSubtreeSize(kids[i]);
      }
      subtreeSize.set(id, total);
      return total;
    };
    const rootIdsRaw = (childrenOf.get('__root__') || []).slice().sort(
      (a, b) => computeSubtreeSize(b) - computeSubtreeSize(a) || (a < b ? -1 : 1)
    );
    rootIdsRaw.forEach((rid) => {
      if (!subtreeSize.has(rid)) computeSubtreeSize(rid);
    });

    // Compute root-to-root connection weights so related projects seed & settle right next to each other
    const getRootOf = (id) => {
      let cur = id;
      let guard = 0;
      while (parentOf.get(cur) && guard < 16) {
        cur = parentOf.get(cur);
        guard++;
      }
      return cur;
    };
    const rootLinkWeight = new Map();
    const addRootWeight = (r1, r2, w) => {
      if (!r1 || !r2 || r1 === r2) return;
      const k1 = r1 + '\0' + r2;
      const k2 = r2 + '\0' + r1;
      rootLinkWeight.set(k1, (rootLinkWeight.get(k1) || 0) + w);
      rootLinkWeight.set(k2, (rootLinkWeight.get(k2) || 0) + w);
    };
    edges.forEach((e) => {
      const r1 = getRootOf(e.source);
      const r2 = getRootOf(e.target);
      if (r1 !== r2) addRootWeight(r1, r2, 1);
    });

    // Greedy affinity ordering for root seeding: largest first, then most-connected neighbor next
    const rootIds = [];
    const remainingRoots = rootIdsRaw.slice();
    while (remainingRoots.length > 0) {
      if (rootIds.length === 0) {
        rootIds.push(remainingRoots.shift());
      } else {
        let bestIdx = 0;
        let bestW = -1;
        for (let i = 0; i < remainingRoots.length; i++) {
          let w = 0;
          for (let j = 0; j < rootIds.length; j++) {
            w += rootLinkWeight.get(remainingRoots[i] + '\0' + rootIds[j]) || 0;
          }
          if (w > bestW) {
            bestW = w;
            bestIdx = i;
          }
        }
        rootIds.push(remainingRoots.splice(bestIdx, 1)[0]);
      }
    }

    // 4b. Recursive top-down initial seeding: every child starts right around its parent's gravity well
    const seedNodeRecursive = (id, px, py) => {
      pos.set(id, { x: px, y: py, vx: 0, vy: 0 });
      const kids = childrenOf.get(id) || [];
      const rParent = radiusMap.get(id) || 12;
      kids.forEach((cid, idx) => {
        const cNode = nodeById.get(cid);
        const rChild = radiusMap.get(cid) || 6;
        const isSubProj = cNode && cNode.type === 'project';
        const orbit = isSubProj
          ? rParent + rChild + 42 + Math.sqrt(subtreeSize.get(cid) || 1) * 5
          : rParent + rChild + 14 + Math.sqrt(idx + 1) * 8;
        const a = idx * goldenAngle;
        seedNodeRecursive(cid, px + Math.cos(a) * orbit, py + Math.sin(a) * orbit);
      });
    };

    rootIds.forEach((rid, idx) => {
      const dist = idx === 0 ? 0 : 75 + Math.sqrt(idx) * 58;
      const a = idx * goldenAngle;
      seedNodeRecursive(rid, cx + Math.cos(a) * dist, cy + Math.sin(a) * dist * 0.78);
    });

    // 5. Recursive Gravity-Well Physics (fast spatial-hash repulsion + decaying depth gravity)
    const allNodes = nodes.filter((n) => pos.has(n.id));
    const treeEdgeSet = new Set();
    parentOf.forEach((pId, cId) => {
      if (pId) {
        treeEdgeSet.add(pId + '\0' + cId);
        treeEdgeSet.add(cId + '\0' + pId);
      }
    });
    const crossEdges = edges.filter(
      (e) => pos.has(e.source) && pos.has(e.target) && e.source !== e.target && !treeEdgeSet.has(e.source + '\0' + e.target)
    );
    const iterations = allNodes.length > 300 ? 85 : 120;
    const bucketSize = 72;

    for (let iter = 0; iter < iterations; iter++) {
      const cooling = 1 - (iter / iterations) * 0.72;

      // 5a. Root-to-root scaled repulsion (based on sqrt of subtree size, gently capped so none fly off alone)
      for (let i = 0; i < rootIds.length; i++) {
        const id1 = rootIds[i];
        const p1 = pos.get(id1);
        const s1 = Math.sqrt(subtreeSize.get(id1) || 1);
        const rad1 = (radiusMap.get(id1) || 16) + s1 * 7.5;
        for (let j = i + 1; j < rootIds.length; j++) {
          const id2 = rootIds[j];
          const p2 = pos.get(id2);
          const s2 = Math.sqrt(subtreeSize.get(id2) || 1);
          const rad2 = (radiusMap.get(id2) || 16) + s2 * 7.5;
          let dx = p2.x - p1.x;
          let dy = p2.y - p1.y;
          let dSq = dx * dx + dy * dy;
          if (dSq < 1) {
            dx = ((i + j) % 2 === 0 ? 1 : -1) * 0.5;
            dy = ((i * 3 + j) % 2 === 0 ? 1 : -1) * 0.5;
            dSq = 0.5;
          }
          const d = Math.sqrt(dSq);
          const targetSep = rad1 + rad2 + 6;
          if (d < targetSep) {
            const push = Math.min(14, (targetSep - d) * 0.12) * cooling;
            const fx = (dx / d) * push;
            const fy = (dy / d) * push;
            p1.vx -= fx;
            p1.vy -= fy;
            p2.vx += fx;
            p2.vy += fy;
          } else {
            // Direct gentle pull between related root projects so they stay neighbors
            const rw = rootLinkWeight.get(id1 + '\0' + id2) || 0;
            if (rw > 0) {
              const pull = Math.min(6, (d - targetSep) * 0.018 * Math.min(3.5, Math.sqrt(rw))) * cooling;
              const fx = (dx / d) * pull;
              const fy = (dy / d) * pull;
              p1.vx += fx;
              p1.vy += fy;
              p2.vx -= fx;
              p2.vy -= fy;
            }
          }
        }
      }

      // 5b. Fast O(N) spatial-hash local repulsion so no nodes overlap
      const grid = new Map();
      for (let i = 0; i < allNodes.length; i++) {
        const n = allNodes[i];
        const p = pos.get(n.id);
        const key = Math.floor(p.x / bucketSize) + ',' + Math.floor(p.y / bucketSize);
        let arr = grid.get(key);
        if (!arr) {
          arr = [];
          grid.set(key, arr);
        }
        arr.push(n);
      }

      for (let i = 0; i < allNodes.length; i++) {
        const n1 = allNodes[i];
        const p1 = pos.get(n1.id);
        const r1 = radiusMap.get(n1.id) || 6;
        const gx = Math.floor(p1.x / bucketSize);
        const gy = Math.floor(p1.y / bucketSize);
        for (let ox = -1; ox <= 1; ox++) {
          for (let oy = -1; oy <= 1; oy++) {
            const bucket = grid.get((gx + ox) + ',' + (gy + oy));
            if (!bucket) continue;
            for (let k = 0; k < bucket.length; k++) {
              const n2 = bucket[k];
              if (n2.id <= n1.id) continue;
              const p2 = pos.get(n2.id);
              const r2 = radiusMap.get(n2.id) || 6;
              let dx = p2.x - p1.x;
              let dy = p2.y - p1.y;
              let dSq = dx * dx + dy * dy;
              if (dSq < 0.25) {
                dx = ((i + k) % 2 === 0 ? 1 : -1) * 0.5;
                dy = ((i * 3 + k) % 2 === 0 ? 1 : -1) * 0.5;
                dSq = 0.5;
              }
              const d = Math.sqrt(dSq);
              const bothProjects = n1.type === 'project' && n2.type === 'project';
              const bothLarge = r1 >= 8 && r2 >= 8;
              const minD = r1 + r2 + (bothProjects ? 28 : (bothLarge ? 18 : 7));
              let f = Math.min(14, (260 + r1 * r2 * 2.5) / dSq);
              if (d < minD) f += (minD - d) * 0.58;
              const fx = (dx / d) * f * 0.38 * cooling;
              const fy = (dy / d) * f * 0.38 * cooling;
              p1.vx -= fx;
              p1.vy -= fy;
              p2.vx += fx;
              p2.vy += fy;
            }
          }
        }
      }

      // 5c. Recursive gravity well pull: each level pulls its children with G(depth) = 0.24 * 0.78^(depth - 2)
      for (let i = 0; i < allNodes.length; i++) {
        const n = allNodes[i];
        const p = pos.get(n.id);
        const d = depthOf.get(n.id) || 1;
        const pId = parentOf.get(n.id);
        if (!pId) {
          // Level 1 (root projects / global hubs): gentle gravity toward invisible map center
          p.vx += (cx - p.x) * 0.026 * cooling;
          p.vy += (cy - p.y) * 0.026 * cooling;
        } else {
          const parentPos = pos.get(pId);
          if (!parentPos) continue;
          const r1 = radiusMap.get(n.id) || 6;
          const r2 = radiusMap.get(pId) || 12;
          const dx = parentPos.x - p.x;
          const dy = parentPos.y - p.y;
          const dist = Math.sqrt(dx * dx + dy * dy) || 1;
          const isSubProj = n.type === 'project';
          const ideal = isSubProj
            ? r1 + r2 + 34 + Math.sqrt(subtreeSize.get(n.id) || 1) * 4.5
            : r1 + r2 + (r1 >= 8 ? 26 : 18);
          // Each deeper level's gravity well is slightly less strong than the level above it
          const levelGravity = 0.19 * Math.pow(0.78, Math.max(0, d - 2));
          const pull = (dist - ideal) * levelGravity * cooling;
          const fx = (dx / dist) * pull;
          const fy = (dy / dist) * pull;
          p.vx += fx;
          p.vy += fy;
          // Small reciprocal tug on parent so sub-clusters balance smoothly
          const parentShare = isSubProj ? 0.12 : 0.04;
          parentPos.vx -= fx * parentShare;
          parentPos.vy -= fy * parentShare;
        }
      }

      // 5d. Gentle cross-edge pull (shared tags pull related projects gently closer & settle between close wells)
      for (let eIdx = 0; eIdx < crossEdges.length; eIdx++) {
        const e = crossEdges[eIdx];
        const p1 = pos.get(e.source);
        const p2 = pos.get(e.target);
        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const ideal = (radiusMap.get(e.source) || 6) + (radiusMap.get(e.target) || 6) + 28;
        const s = Math.max(-6, Math.min(6, (dist - ideal) * 0.024)) * cooling;
        const fx = (dx / dist) * s;
        const fy = (dy / dist) * s;
        p1.vx += fx;
        p1.vy += fy;
        p2.vx -= fx;
        p2.vy -= fy;
      }

      // Integrate + damp
      for (let i = 0; i < allNodes.length; i++) {
        const p = pos.get(allNodes[i].id);
        p.vx *= 0.72;
        p.vy *= 0.72;
        p.x += Math.max(-24, Math.min(24, p.vx));
        p.y += Math.max(-24, Math.min(24, p.vy));
      }
    }

    return { pos, degree, parentIds, radiusMap, adj };
  }

  function applyGraphFocusHighlight(focusNodeId) {
    const svg = document.querySelector('#graphCanvasContainer .graph-svg');
    if (!svg) return;
    const nodeEls = svg.querySelectorAll('.graph-node');
    const edgeEls = svg.querySelectorAll('.graph-edge');

    if (!focusNodeId) {
      nodeEls.forEach((elNode) => {
        elNode.classList.remove('is-dimmed', 'is-neighbor');
      });
      edgeEls.forEach((elEdge) => {
        elEdge.classList.remove('is-dimmed', 'is-highlighted');
      });
      return;
    }

    const nbrs = graphActiveNeighbors.get(focusNodeId) || new Set();
    const showNeighborLabels = nbrs.size <= 12;
    nodeEls.forEach((elNode) => {
      const id = elNode.getAttribute('data-node-id');
      if (id === focusNodeId) {
        elNode.classList.remove('is-dimmed', 'is-neighbor');
      } else if (nbrs.has(id)) {
        elNode.classList.remove('is-dimmed');
        elNode.classList.toggle('is-neighbor', showNeighborLabels);
      } else {
        elNode.classList.remove('is-neighbor');
        elNode.classList.add('is-dimmed');
      }
    });

    edgeEls.forEach((elEdge) => {
      const src = elEdge.getAttribute('data-source');
      const tgt = elEdge.getAttribute('data-target');
      if (src === focusNodeId || tgt === focusNodeId) {
        elEdge.classList.add('is-highlighted');
        elEdge.classList.remove('is-dimmed');
      } else {
        elEdge.classList.remove('is-highlighted');
        elEdge.classList.add('is-dimmed');
      }
    });
  }

  function appendNeuronAuraGradient(defs, id, coreColor, midColor) {
    const grad = document.createElementNS(SVG_NS, 'radialGradient');
    grad.setAttribute('id', id);
    grad.setAttribute('cx', '50%');
    grad.setAttribute('cy', '50%');
    grad.setAttribute('r', '50%');

    const s1 = document.createElementNS(SVG_NS, 'stop');
    s1.setAttribute('offset', '0%');
    s1.setAttribute('stop-color', coreColor);
    s1.setAttribute('stop-opacity', '0.85');

    const s2 = document.createElementNS(SVG_NS, 'stop');
    s2.setAttribute('offset', '12%');
    s2.setAttribute('stop-color', midColor);
    s2.setAttribute('stop-opacity', '0.32');

    const s3 = document.createElementNS(SVG_NS, 'stop');
    s3.setAttribute('offset', '38%');
    s3.setAttribute('stop-color', midColor);
    s3.setAttribute('stop-opacity', '0.08');

    const s4 = document.createElementNS(SVG_NS, 'stop');
    s4.setAttribute('offset', '100%');
    s4.setAttribute('stop-color', midColor);
    s4.setAttribute('stop-opacity', '0');

    grad.appendChild(s1);
    grad.appendChild(s2);
    grad.appendChild(s3);
    grad.appendChild(s4);
    defs.appendChild(grad);
  }

  function renderGraphSvg(nodes, edges) {
    const canvasWrap = document.getElementById('graphCanvasContainer');
    if (!canvasWrap) return;
    canvasWrap.replaceChildren();

    if (nodes.length === 0) {
      canvasWrap.appendChild(
        el('div', { className: 'text-muted', style: { padding: '24px' } }, 'No graph nodes found for the selected filters.')
      );
      return;
    }

    const baseWidth = 1280;
    const baseHeight = 820;
    const layout = computeGraphPositions(nodes, edges, baseWidth, baseHeight);
    const positions = layout.pos;
    const parentIds = layout.parentIds;
    const radiusMap = layout.radiusMap;
    graphActiveNeighbors = layout.adj;

    // Compute auto-fit bounding box
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    nodes.forEach((n) => {
      const p = positions.get(n.id);
      if (!p) return;
      const pad = (radiusMap.get(n.id) || 8) + 28;
      if (p.x - pad < minX) minX = p.x - pad;
      if (p.x + pad > maxX) maxX = p.x + pad;
      if (p.y - pad < minY) minY = p.y - pad;
      if (p.y + pad > maxY) maxY = p.y + pad;
    });

    const fitW = Math.max(560, maxX - minX);
    const fitH = Math.max(380, maxY - minY);
    const fitViewBox = { x: minX, y: minY, w: fitW, h: fitH };
    const viewBox = { x: fitViewBox.x, y: fitViewBox.y, w: fitViewBox.w, h: fitViewBox.h };

    const svg = document.createElementNS(SVG_NS, 'svg');
    const labelModeClass = graphLabelMode === 'all'
      ? ' show-all-labels'
      : graphLabelMode === 'off'
        ? ' hide-all-labels'
        : '';
    svg.setAttribute('class', 'graph-svg' + labelModeClass);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');

    const updateViewBox = () => {
      svg.setAttribute(
        'viewBox',
        viewBox.x.toFixed(1) + ' ' + viewBox.y.toFixed(1) + ' ' + viewBox.w.toFixed(1) + ' ' + viewBox.h.toFixed(1)
      );
    };
    updateViewBox();

    // Bioluminescent Neuron Aura Gradients
    const defs = document.createElementNS(SVG_NS, 'defs');
    appendNeuronAuraGradient(defs, 'neuronAuraGold', '#FEF3C7', '#F59E0B');
    appendNeuronAuraGradient(defs, 'neuronAuraEmerald', '#D1FAE5', '#10B981');
    appendNeuronAuraGradient(defs, 'neuronAuraRose', '#FFE4E6', '#FB7185');
    appendNeuronAuraGradient(defs, 'neuronAuraBlue', '#DBEAFE', '#3B82F6');
    appendNeuronAuraGradient(defs, 'neuronAuraMist', '#F3F4F6', '#9CA3AF');
    svg.appendChild(defs);

    const nodeById = new Map();
    nodes.forEach((n) => nodeById.set(n.id, n));

    // Compute BFS hop distance from nearest cell body (project hubs, else top parent hubs)
    const hopDist = new Map();
    const bfsQueue = [];
    nodes.forEach((n) => {
      if (n.type === 'project') {
        hopDist.set(n.id, 0);
        bfsQueue.push(n.id);
      }
    });
    const runHopBfs = () => {
      let head = 0;
      while (head < bfsQueue.length) {
        const cur = bfsQueue[head++];
        const curHop = hopDist.get(cur) || 0;
        const nbrs = graphActiveNeighbors.get(cur);
        if (!nbrs) continue;
        nbrs.forEach((nbrId) => {
          if (!hopDist.has(nbrId)) {
            hopDist.set(nbrId, curHop + 1);
            bfsQueue.push(nbrId);
          }
        });
      }
    };
    runHopBfs();
    // Seed any component without a project hub from its parent hub(s)
    nodes.forEach((n) => {
      if (!hopDist.has(n.id) && parentIds.has(n.id)) {
        hopDist.set(n.id, 0);
        bfsQueue.push(n.id);
      }
    });
    runHopBfs();

    // Organic Curved Tapered Dendrite / Axon Filaments Layer
    stopGraphPulseAnim();
    const edgesGroup = document.createElementNS(SVG_NS, 'g');
    const pulseAdj = new Map();
    const addPulseEdge = (fromId, toId, p0x, p0y, qx, qy, p1x, p1y) => {
      let list = pulseAdj.get(fromId);
      if (!list) {
        list = [];
        pulseAdj.set(fromId, list);
      }
      list.push({ to: toId, p0x, p0y, qx, qy, p1x, p1y });
    };
    edges.forEach((edge, edgeIdx) => {
      const p1 = positions.get(edge.source);
      const p2 = positions.get(edge.target);
      if (!p1 || !p2) return;

      const srcNode = nodeById.get(edge.source);
      const tgtNode = nodeById.get(edge.target);
      const h1 = hopDist.has(edge.source) ? hopDist.get(edge.source) : 2;
      const h2 = hopDist.has(edge.target) ? hopDist.get(edge.target) : 2;
      const r1 = radiusMap.get(edge.source) || 5;
      const r2 = radiusMap.get(edge.target) || 5;

      // Orient A -> B so A is always the closer-to-soma (thicker) end
      const srcIsCloser = h1 < h2 || (h1 === h2 && r1 >= r2);
      const pA = srcIsCloser ? p1 : p2;
      const pB = srcIsCloser ? p2 : p1;
      const nodeA = srcIsCloser ? srcNode : tgtNode;
      const nodeB = srcIsCloser ? tgtNode : srcNode;
      const hA = srcIsCloser ? h1 : h2;
      const hB = srcIsCloser ? h2 : h1;

      const dx = pB.x - pA.x;
      const dy = pB.y - pA.y;
      const dist = Math.hypot(dx, dy) || 1;
      // Subtle organic bend perpendicular to the chord (deterministic per edge)
      const bendSign = (edgeIdx % 2 === 0 ? 1 : -1);
      const bendMag = Math.min(26, dist * (0.14 + ((edgeIdx % 5) * 0.025)));
      const nx = -dy / dist;
      const ny = dx / dist;
      const qx = (pA.x + pB.x) / 2 + nx * bendMag * bendSign;
      const qy = (pA.y + pB.y) / 2 + ny * bendMag * bendSign;

      let wA = getHopEdgeWidth(hA, nodeA ? nodeA.type : 'note');
      let wB = getHopEdgeWidth(hB, nodeB ? nodeB.type : 'note');
      if (hA === hB && !(nodeA && nodeA.type === 'project' && nodeB && nodeB.type === 'project')) {
        wB = Math.min(wB, wA * 0.85);
      }

      const colorNode = (srcNode && srcNode.type !== 'project') ? srcNode : (tgtNode || srcNode);
      const edgeMat = getGraphNodeMaterial(colorNode ? colorNode.type : 'note', false);
      const edgeOpacity = hA === 0 ? '0.40' : (hA === 1 ? '0.30' : '0.22');

      const pathEl = document.createElementNS(SVG_NS, 'path');
      pathEl.setAttribute('class', 'graph-edge');
      pathEl.setAttribute('data-source', edge.source);
      pathEl.setAttribute('data-target', edge.target);
      pathEl.setAttribute(
        'd',
        buildTaperedEdgePath(pA.x, pA.y, qx, qy, pB.x, pB.y, wA * 0.5, wB * 0.5)
      );
      pathEl.setAttribute('fill', edgeMat.edge);
      pathEl.style.setProperty('--edge-opacity', edgeOpacity);
      const title = document.createElementNS(SVG_NS, 'title');
      title.textContent = edge.type + ': ' + edge.source + ' -> ' + edge.target;
      pathEl.appendChild(title);
      edgesGroup.appendChild(pathEl);

      // Record exact curve in both directions for cascading neural pulse animation
      const idA = srcIsCloser ? edge.source : edge.target;
      const idB = srcIsCloser ? edge.target : edge.source;
      addPulseEdge(idA, idB, pA.x, pA.y, qx, qy, pB.x, pB.y);
      addPulseEdge(idB, idA, pB.x, pB.y, qx, qy, pA.x, pA.y);
    });
    svg.appendChild(edgesGroup);

    // Neural Impulse Layer (glides along curved axons/dendrites beneath node somas)
    const pulseLayer = document.createElementNS(SVG_NS, 'g');
    pulseLayer.setAttribute('class', 'graph-pulse-layer');
    pulseLayer.setAttribute('pointer-events', 'none');
    svg.appendChild(pulseLayer);

    // Bioluminescent Neuron Somas & Synapses Layer (leaves first, hub somas on top)
    const sortedNodes = [...nodes].sort((a, b) => (radiusMap.get(a.id) || 4) - (radiusMap.get(b.id) || 4));
    const nodesGroup = document.createElementNS(SVG_NS, 'g');

    sortedNodes.forEach((node) => {
      const p = positions.get(node.id);
      if (!p) return;
      const cx = p.x;
      const cy = p.y;
      const r = radiusMap.get(node.id) || 5;
      const isParent = parentIds.has(node.id);
      const mat = getGraphNodeMaterial(node.type, isParent);

      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', 'graph-node' + (selectedGraphNodeId === node.id ? ' selected' : ''));
      g.setAttribute('data-node-id', node.id);
      g.setAttribute('role', 'button');
      g.setAttribute('tabindex', '0');
      g.setAttribute('aria-label', '[' + node.type + '] ' + (node.label || node.id));

      // Soft bioluminescent aura (tight pinpoint falloff, airy outer halo — visual only, never steals hover)
      const auraR = isParent ? Math.max(18, r * 1.45) : Math.max(6.5, r * 1.65);
      const aura = document.createElementNS(SVG_NS, 'circle');
      aura.setAttribute('cx', cx.toFixed(1));
      aura.setAttribute('cy', cy.toFixed(1));
      aura.setAttribute('r', auraR.toFixed(1));
      aura.setAttribute('fill', 'url(#' + mat.auraId + ')');
      aura.setAttribute('pointer-events', 'none');
      g.appendChild(aura);

      const coreHitR = isParent
        ? Math.min(4.2, 2.2 + r * 0.09) + 2.5
        : Math.max(3.5, Math.max(1.4, r * 0.32) + 1.5);
      const hitTarget = document.createElementNS(SVG_NS, 'circle');
      hitTarget.setAttribute('cx', cx.toFixed(1));
      hitTarget.setAttribute('cy', cy.toFixed(1));
      hitTarget.setAttribute('r', coreHitR.toFixed(1));
      hitTarget.setAttribute('fill', 'transparent');
      g.appendChild(hitTarget);

      if (node.type === 'entity') {
        // Delicate luminous synaptic star-diamond for entities
        const dr = isParent ? 4.2 : 2.6;
        const diamond = document.createElementNS(SVG_NS, 'polygon');
        diamond.setAttribute('class', 'graph-node-core');
        diamond.setAttribute(
          'points',
          cx.toFixed(1) + ',' + (cy - dr).toFixed(1) + ' ' +
          (cx + dr).toFixed(1) + ',' + cy.toFixed(1) + ' ' +
          cx.toFixed(1) + ',' + (cy + dr).toFixed(1) + ' ' +
          (cx - dr).toFixed(1) + ',' + cy.toFixed(1)
        );
        diamond.setAttribute('fill', mat.core);
        g.appendChild(diamond);
      } else {
        // Crisp luminous neuron nucleus / synapse pinpoint
        const coreR = isParent ? Math.min(4.2, 2.2 + r * 0.09) : Math.max(1.4, r * 0.32);
        const core = document.createElementNS(SVG_NS, 'circle');
        core.setAttribute('class', 'graph-node-core');
        core.setAttribute('cx', cx.toFixed(1));
        core.setAttribute('cy', cy.toFixed(1));
        core.setAttribute('r', coreR.toFixed(1));
        core.setAttribute('fill', mat.core);
        g.appendChild(core);
      }

      // Labels shown ONLY on parent/hub somas by default (hover/select reveals any neuron's label)
      const labelText = (node.label || node.id || '').slice(0, 22);
      const text = document.createElementNS(SVG_NS, 'text');
      text.setAttribute('x', cx.toFixed(1));
      text.setAttribute('y', (cy + (isParent ? 18 : 13)).toFixed(1));
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('class', 'graph-node-label' + (isParent ? '' : ' is-hidden'));
      text.textContent = labelText;

      const title = document.createElementNS(SVG_NS, 'title');
      title.textContent = '[' + node.type + (node.entity_type ? ':' + node.entity_type : '') + '] ' + (node.label || node.id);

      g.appendChild(text);
      g.appendChild(title);
      g.addEventListener('pointerenter', () => {
        if (!selectedGraphNodeId) applyGraphFocusHighlight(node.id);
      });
      g.addEventListener('pointerleave', () => {
        if (!selectedGraphNodeId) applyGraphFocusHighlight(null);
      });
      g.addEventListener('click', (e) => {
        e.stopPropagation();
        selectGraphNode(node.id);
      });
      g.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectGraphNode(node.id);
        }
      });
      nodesGroup.appendChild(g);
    });
    svg.appendChild(nodesGroup);

    // Click empty canvas background to clear selection
    svg.addEventListener('click', () => {
      if (selectedGraphNodeId) {
        selectedGraphNodeId = null;
        document.querySelectorAll('#graphCanvasContainer .graph-node.selected').forEach((n) => n.classList.remove('selected'));
        applyGraphFocusHighlight(null);
      }
    });

    // Smooth Wheel Zoom + Drag Pan
    const zoomBy = (factor, clientX, clientY) => {
      const rect = svg.getBoundingClientRect();
      const relX = typeof clientX === 'number' && rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5;
      const relY = typeof clientY === 'number' && rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
      const newW = Math.max(180, Math.min(fitViewBox.w * 3.5, viewBox.w * factor));
      const newH = Math.max(120, Math.min(fitViewBox.h * 3.5, viewBox.h * factor));
      viewBox.x += (viewBox.w - newW) * relX;
      viewBox.y += (viewBox.h - newH) * relY;
      viewBox.w = newW;
      viewBox.h = newH;
      updateViewBox();
    };

    svg.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        zoomBy(e.deltaY > 0 ? 1.14 : 0.88, e.clientX, e.clientY);
      },
      { passive: false }
    );

    const activePointers = new Map();
    let isPanning = false;
    let panStartX = 0;
    let panStartY = 0;
    let panOriginVbX = 0;
    let panOriginVbY = 0;
    let pinchLastDist = 0;
    let pinchLastMidX = 0;
    let pinchLastMidY = 0;

    const getPinchMetrics = () => {
      const pts = Array.from(activePointers.values());
      const dx = pts[1].x - pts[0].x;
      const dy = pts[1].y - pts[0].y;
      return {
        dist: Math.hypot(dx, dy) || 1,
        midX: (pts[0].x + pts[1].x) * 0.5,
        midY: (pts[0].y + pts[1].y) * 0.5
      };
    };

    svg.addEventListener('pointerdown', (e) => {
      const startedOnNode = Boolean(e.target && e.target.closest && e.target.closest('.graph-node'));
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, onNode: startedOnNode });
      if (activePointers.size === 1) {
        if (!startedOnNode) {
          isPanning = true;
          panStartX = e.clientX;
          panStartY = e.clientY;
          panOriginVbX = viewBox.x;
          panOriginVbY = viewBox.y;
          svg.classList.add('is-panning');
          if (svg.setPointerCapture) {
            try {
              svg.setPointerCapture(e.pointerId);
            } catch {
              // ignore
            }
          }
        }
      } else if (activePointers.size === 2) {
        isPanning = false;
        svg.classList.add('is-panning');
        const m = getPinchMetrics();
        pinchLastDist = m.dist;
        pinchLastMidX = m.midX;
        pinchLastMidY = m.midY;
        if (svg.setPointerCapture) {
          activePointers.forEach((_pt, pid) => {
            try {
              svg.setPointerCapture(pid);
            } catch {
              // ignore
            }
          });
        }
      }
    });

    svg.addEventListener('pointermove', (e) => {
      if (!activePointers.has(e.pointerId)) return;
      const prevPt = activePointers.get(e.pointerId);
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, onNode: prevPt.onNode });
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      if (activePointers.size === 2) {
        const m = getPinchMetrics();
        if (pinchLastDist > 0) {
          const factor = pinchLastDist / m.dist;
          zoomBy(factor, m.midX, m.midY);
          const panDx = ((m.midX - pinchLastMidX) / rect.width) * viewBox.w;
          const panDy = ((m.midY - pinchLastMidY) / rect.height) * viewBox.h;
          viewBox.x -= panDx;
          viewBox.y -= panDy;
          updateViewBox();
        }
        pinchLastDist = m.dist;
        pinchLastMidX = m.midX;
        pinchLastMidY = m.midY;
        return;
      }

      if (!isPanning) return;
      const dx = ((e.clientX - panStartX) / rect.width) * viewBox.w;
      const dy = ((e.clientY - panStartY) / rect.height) * viewBox.h;
      viewBox.x = panOriginVbX - dx;
      viewBox.y = panOriginVbY - dy;
      updateViewBox();
    });

    const endPan = (e) => {
      if (e && typeof e.pointerId === 'number') {
        activePointers.delete(e.pointerId);
      } else {
        activePointers.clear();
      }
      if (activePointers.size === 1) {
        const rem = Array.from(activePointers.values())[0];
        isPanning = true;
        panStartX = rem.x;
        panStartY = rem.y;
        panOriginVbX = viewBox.x;
        panOriginVbY = viewBox.y;
        pinchLastDist = 0;
        return;
      }
      if (activePointers.size === 0) {
        isPanning = false;
        pinchLastDist = 0;
        svg.classList.remove('is-panning');
      }
    };
    svg.addEventListener('pointerup', endPan);
    svg.addEventListener('pointercancel', endPan);

    // Compact Zoom & Label Mode Toolbar Overlay
    const btnZoomIn = el('button', { type: 'button', className: 'graph-toolbar-btn', title: 'Zoom in', 'aria-label': 'Zoom in' }, '+');
    btnZoomIn.addEventListener('click', () => zoomBy(0.8));

    const btnZoomOut = el('button', { type: 'button', className: 'graph-toolbar-btn', title: 'Zoom out', 'aria-label': 'Zoom out' }, '−');
    btnZoomOut.addEventListener('click', () => zoomBy(1.25));

    const btnFit = el('button', { type: 'button', className: 'graph-toolbar-btn', title: 'Reset zoom and center graph' }, 'Fit');
    btnFit.addEventListener('click', () => {
      viewBox.x = fitViewBox.x;
      viewBox.y = fitViewBox.y;
      viewBox.w = fitViewBox.w;
      viewBox.h = fitViewBox.h;
      updateViewBox();
    });

    const labelModeText = () =>
      graphLabelMode === 'all' ? 'Labels: All' : graphLabelMode === 'off' ? 'Labels: Off' : 'Labels: Hubs';
    const btnToggleLabels = el(
      'button',
      {
        type: 'button',
        className: 'graph-toolbar-btn' + (graphLabelMode === 'all' ? ' active' : ''),
        title: 'Cycle labels: Hubs -> All -> Off'
      },
      labelModeText()
    );
    btnToggleLabels.addEventListener('click', () => {
      graphLabelMode = graphLabelMode === 'hubs' ? 'all' : graphLabelMode === 'all' ? 'off' : 'hubs';
      svg.classList.toggle('show-all-labels', graphLabelMode === 'all');
      svg.classList.toggle('hide-all-labels', graphLabelMode === 'off');
      btnToggleLabels.classList.toggle('active', graphLabelMode === 'all');
      btnToggleLabels.textContent = labelModeText();
    });

    const btnToggleSessions = el(
      'button',
      {
        type: 'button',
        className: 'graph-toolbar-btn' + (graphShowSessions ? ' active' : ''),
        title: 'Show or hide agent session nodes'
      },
      graphShowSessions ? 'Sessions: On' : 'Sessions: Off'
    );
    btnToggleSessions.addEventListener('click', () => {
      graphShowSessions = !graphShowSessions;
      if (rawGraphData) renderGraphSnapshot(rawGraphData, false);
    });

    const btnToggleEntities = el(
      'button',
      {
        type: 'button',
        className: 'graph-toolbar-btn' + (graphShowEntities ? ' active' : ''),
        title: 'Show or hide extracted entity nodes'
      },
      graphShowEntities ? 'Entities: On' : 'Entities: Off'
    );
    btnToggleEntities.addEventListener('click', () => {
      graphShowEntities = !graphShowEntities;
      if (rawGraphData) renderGraphSnapshot(rawGraphData, false);
    });

    const btnToggleRawObs = el(
      'button',
      {
        type: 'button',
        className: 'graph-toolbar-btn' + (graphShowRawObservations ? ' active' : ''),
        title: 'Show or hide raw observation (tool_call) nodes'
      },
      graphShowRawObservations ? 'Raw obs: On' : 'Raw obs: Off'
    );
    btnToggleRawObs.addEventListener('click', () => {
      graphShowRawObservations = !graphShowRawObservations;
      if (rawGraphData) {
        renderGraphSnapshot(rawGraphData, false);
      }
    });

    const btnToggleHistory = el(
      'button',
      {
        type: 'button',
        className: 'graph-toolbar-btn' + (graphShowHistory ? ' active' : ''),
        title: 'Show or hide superseded historical note versions'
      },
      graphShowHistory ? 'History: On' : 'History: Off'
    );
    btnToggleHistory.addEventListener('click', () => {
      graphShowHistory = !graphShowHistory;
      if (rawGraphData) {
        renderGraphSnapshot(rawGraphData, false);
      }
    });

    // Cascading Neural Pulse Animation Controller
    const rootProjectPulseIds = nodes
      .filter((n) => n.type === 'project' && !(n.project_id || '').includes('/') && pulseAdj.has(n.id))
      .map((n) => n.id);
    const pulseSeedIds = rootProjectPulseIds.length > 0
      ? rootProjectPulseIds
      : nodes.filter((n) => n.type === 'project' && pulseAdj.has(n.id)).map((n) => n.id);
    if (pulseSeedIds.length === 0) {
      pulseAdj.forEach((_list, nid) => {
        if (pulseSeedIds.length < 6) pulseSeedIds.push(nid);
      });
    }

    const activePulses = [];
    const activeRipples = [];
    const clearPulses = () => {
      stopGraphPulseAnim();
      activePulses.length = 0;
      activeRipples.length = 0;
      pulseLayer.replaceChildren();
    };

    const spawnCascadePulseFrom = (startId, now, style) => {
      const firstChoices = pulseAdj.get(startId);
      if (!firstChoices || firstChoices.length === 0) return;

      // Build a random non-backtracking walk starting from startId
      const hops = [];
      const visited = new Set([startId]);
      let curId = startId;
      const maxHops = 6;
      for (let step = 0; step < maxHops; step++) {
        const choices = (pulseAdj.get(curId) || []).filter((c) => !visited.has(c.to));
        if (choices.length === 0) break;
        const pick = choices[Math.floor(Math.random() * choices.length)];
        hops.push(pick);
        visited.add(pick.to);
        curId = pick.to;
      }
      if (hops.length === 0) return;

      const isBlue = style === 'blue';
      const gPulse = document.createElementNS(SVG_NS, 'g');
      const halo = document.createElementNS(SVG_NS, 'circle');
      halo.setAttribute('r', isBlue ? '7.5' : '5.5');
      halo.setAttribute('fill', isBlue ? 'url(#neuronAuraBlue)' : 'url(#neuronAuraGold)');
      const spark = document.createElementNS(SVG_NS, 'circle');
      spark.setAttribute('r', isBlue ? '2.5' : '2.0');
      spark.setAttribute('fill', isBlue ? '#DBEAFE' : '#FEF3C7');
      gPulse.appendChild(halo);
      gPulse.appendChild(spark);
      pulseLayer.appendChild(gPulse);

      activePulses.push({
        el: gPulse,
        halo,
        spark,
        hops,
        hopIdx: 0,
        hopStart: now,
        hopDuration: (isBlue ? 290 : 360) + Math.random() * 120
      });
    };

    const spawnLandingRipple = (nodeId, now) => {
      const p = positions.get(nodeId);
      if (!p) return;
      const ring = document.createElementNS(SVG_NS, 'circle');
      ring.setAttribute('cx', p.x.toFixed(1));
      ring.setAttribute('cy', p.y.toFixed(1));
      ring.setAttribute('r', '4');
      ring.setAttribute('fill', 'none');
      ring.setAttribute('stroke', '#60A5FA');
      ring.setAttribute('stroke-width', '1.6');
      pulseLayer.appendChild(ring);
      activeRipples.push({ el: ring, start: now, duration: 650, maxR: Math.max(18, (radiusMap.get(nodeId) || 8) * 1.4) });
    };

    const spawnCascadePulse = (now) => {
      if (pulseSeedIds.length === 0) return;
      const startId = pulseSeedIds[Math.floor(Math.random() * pulseSeedIds.length)];
      spawnCascadePulseFrom(startId, now, 'gold');
    };

    const resolveLiveLandingNode = (ev) => {
      if (!ev || typeof ev !== 'object') return null;
      if (ev.record_id && positions.has(ev.record_id)) return ev.record_id;
      if (typeof ev.project_id === 'string' && ev.project_id.trim()) {
        let cur = ev.project_id.trim();
        while (cur) {
          const pid = 'project:' + cur;
          if (positions.has(pid)) return pid;
          const idx = cur.lastIndexOf('/');
          if (idx <= 0) break;
          cur = cur.slice(0, idx);
        }
      }
      return null;
    };

    const startGraphPulseAnim = () => {
      clearPulses();
      if (!graphPulseAnim) return;
      triggerGraphLivePulse = (ev) => {
        if (!graphPulseAnim || !svg.isConnected) return;
        const landingId = resolveLiveLandingNode(ev);
        if (!landingId) return;
        const now = performance.now();
        spawnLandingRipple(landingId, now);
        if (activePulses.length < 10) {
          spawnCascadePulseFrom(landingId, now, 'blue');
        }
      };
      let lastSpawn = 0;
      const tick = (now) => {
        if (!graphPulseAnim || !svg.isConnected) {
          clearPulses();
          return;
        }
        if (pulseSeedIds.length > 0 && activePulses.length < 4 && now - lastSpawn > 700) {
          spawnCascadePulse(now);
          lastSpawn = now;
        }
        for (let i = activeRipples.length - 1; i >= 0; i--) {
          const rp = activeRipples[i];
          const t = (now - rp.start) / rp.duration;
          if (t >= 1) {
            rp.el.remove();
            activeRipples.splice(i, 1);
            continue;
          }
          rp.el.setAttribute('r', (4 + t * rp.maxR).toFixed(1));
          rp.el.setAttribute('opacity', ((1 - t) * 0.85).toFixed(2));
        }
        for (let i = activePulses.length - 1; i >= 0; i--) {
          const p = activePulses[i];
          const t = (now - p.hopStart) / p.hopDuration;
          if (t >= 1) {
            p.hopIdx++;
            if (p.hopIdx >= p.hops.length) {
              p.el.remove();
              activePulses.splice(i, 1);
              continue;
            }
            p.hopStart = now;
            p.hopDuration = 300 + Math.random() * 120;
            continue;
          }
          const h = p.hops[p.hopIdx];
          const u = 1 - t;
          const x = u * u * h.p0x + 2 * u * t * h.qx + t * t * h.p1x;
          const y = u * u * h.p0y + 2 * u * t * h.qy + t * t * h.p1y;
          p.halo.setAttribute('cx', x.toFixed(1));
          p.halo.setAttribute('cy', y.toFixed(1));
          p.spark.setAttribute('cx', x.toFixed(1));
          p.spark.setAttribute('cy', y.toFixed(1));
          // Fade gently in at start of cascade and out at final hop
          let op = 0.92;
          if (p.hopIdx === 0 && t < 0.2) op = (t / 0.2) * 0.92;
          else if (p.hopIdx === p.hops.length - 1 && t > 0.7) op = ((1 - t) / 0.3) * 0.92;
          p.el.setAttribute('opacity', op.toFixed(2));
        }
        graphPulseRafId = requestAnimationFrame(tick);
      };
      graphPulseRafId = requestAnimationFrame(tick);
    };

    const btnTogglePulses = el(
      'button',
      {
        type: 'button',
        className: 'graph-toolbar-btn' + (graphPulseAnim ? ' active' : ''),
        title: 'Toggle cascading neural pulse animation'
      },
      graphPulseAnim ? 'Pulses: On' : 'Pulses: Off'
    );
    btnTogglePulses.addEventListener('click', () => {
      graphPulseAnim = !graphPulseAnim;
      btnTogglePulses.classList.toggle('active', graphPulseAnim);
      btnTogglePulses.textContent = graphPulseAnim ? 'Pulses: On' : 'Pulses: Off';
      if (graphPulseAnim) startGraphPulseAnim();
      else clearPulses();
    });

    if (graphPulseAnim) {
      startGraphPulseAnim();
    }

    const btnToolbarFullscreen = el(
      'button',
      {
        id: 'btnGraphToolbarFullscreen',
        type: 'button',
        className: 'graph-toolbar-btn' + (graphFullscreen ? ' active' : ''),
        title: 'Expand graph to fill browser window (Esc to exit)'
      },
      graphFullscreen ? 'Exit' : 'Expand'
    );
    btnToolbarFullscreen.addEventListener('click', () => {
      setGraphFullscreen(!graphFullscreen);
    });

    const toolbar = el(
      'div',
      { className: 'graph-toolbar-overlay', role: 'toolbar', 'aria-label': 'Graph view controls' },
      btnZoomIn,
      btnZoomOut,
      btnFit,
      btnToggleLabels,
      btnToggleSessions,
      btnToggleEntities,
      btnToggleRawObs,
      btnToggleHistory,
      btnTogglePulses,
      btnToolbarFullscreen
    );

    canvasWrap.appendChild(toolbar);
    canvasWrap.appendChild(svg);

    if (selectedGraphNodeId) {
      applyGraphFocusHighlight(selectedGraphNodeId);
    }
  }

  function selectGraphNode(nodeId) {
    selectedGraphNodeId = nodeId;
    document.querySelectorAll('#graphCanvasContainer .graph-node').forEach((g) => {
      if (g.getAttribute('data-node-id') === nodeId) {
        g.classList.add('selected');
      } else {
        g.classList.remove('selected');
      }
    });
    applyGraphFocusHighlight(nodeId);

    if (!graphData || !Array.isArray(graphData.nodes)) return;
    const node = graphData.nodes.find((n) => n.id === nodeId);
    if (node) {
      renderGraphInspector(node);
    }
  }

  function renderGraphInspector(node) {
    const inspector = document.getElementById('graphInspectorContainer');
    if (!inspector) return;
    inspector.replaceChildren();

    const nodesById = new Map();
    (graphData && graphData.nodes ? graphData.nodes : []).forEach((n) => nodesById.set(n.id, n));
    const edges = (graphData && graphData.edges ? graphData.edges : []);

    const nodeTypeVariant = (node.type === 'note' || node.type === 'summary')
      ? 'emerald'
      : ((node.type === 'lesson' || node.type === 'entity') ? 'amber' : (node.type === 'action' ? 'rose' : 'subtle'));

    inspector.appendChild(
      el('div', { className: 'control-row mb-4', style: { flexWrap: 'wrap' } },
        createBadge((node.type || 'node').toUpperCase(), nodeTypeVariant, true),
        node.entity_type ? createBadge(node.entity_type, 'amber', true) : null,
        node.scope ? createBadge(node.scope, node.scope === 'project' ? 'emerald' : (node.scope === 'unknown' ? 'rose' : 'subtle'), true) : null,
        node.project_id ? createBadge(node.project_id, 'subtle', true) : null,
        createMatchTierBadge(node.match_tier)
      )
    );

    inspector.appendChild(el('h3', { style: { fontSize: '16px', marginBottom: '8px', wordBreak: 'break-word' } }, node.label || node.id));
    inspector.appendChild(
      el('div', { className: 'control-row mb-4' },
        el('button', {
          type: 'button',
          className: 'btn',
          style: { height: '28px', padding: '0 10px', fontSize: '12px' },
          onClick: () => openLinkNodesModal(node.id, node.type)
        }, '+ Link from Node')
      )
    );
    inspector.appendChild(createProvenanceLine(
      'node: ' + (node.type || 'record') + ' · id: ' + node.id +
      (node.project_id ? ' · project: ' + node.project_id : '') +
      (node.meta && node.meta.created_at ? ' · ' + formatTimestamp(node.meta.created_at) : '')
    ));

    const extRef = node.external_ref || (node.meta && node.meta.external_ref);
    if (extRef) {
      const extNode = createSafeExternalRefNode(extRef);
      if (extNode) {
        inspector.appendChild(
          el('div', { className: 'result-card', style: { marginBottom: '12px', padding: '10px' } },
            el('div', { className: 'inspector-label' }, 'EXTERNAL REF'),
            extNode
          )
        );
      }
    }

    if (node.meta && typeof node.meta === 'object' && Object.keys(node.meta).length > 0) {
      const metaEntries = Object.entries(node.meta).filter(([k, v]) => v !== null && v !== undefined && k !== 'external_ref');
      if (metaEntries.length > 0) {
        const metaBox = el('div', { className: 'result-card', style: { marginBottom: '12px', padding: '10px' } });
        metaEntries.forEach(([k, v]) => {
          metaBox.appendChild(
            el('div', { style: { fontSize: '12px', marginBottom: '4px' } },
              el('span', { className: 'text-muted text-mono' }, k + ': '),
              el('span', {}, typeof v === 'object' ? JSON.stringify(v) : String(v))
            )
          );
        });
        inspector.appendChild(metaBox);
      }
    }

    const connected = edges.filter((e) => e.source === node.id || e.target === node.id);
    inspector.appendChild(
      el('div', { className: 'form-label-inline', style: { marginBottom: '8px' } }, 'CONNECTIONS (' + connected.length + ')')
    );

    if (connected.length === 0) {
      inspector.appendChild(el('div', { className: 'text-muted', style: { fontSize: '12px' } }, 'No connected edges in current view.'));
      return;
    }

    connected.forEach((edge) => {
      const isOutgoing = edge.source === node.id;
      const otherId = isOutgoing ? edge.target : edge.source;
      const otherNode = nodesById.get(otherId);
      const otherLabel = otherNode ? ('[' + otherNode.type + '] ' + (otherNode.label || otherId)) : otherId;
      const isSynthetic = SYNTHETIC_GRAPH_EDGE_TYPES.has(edge.type);

      const navBtn = el('button', {
        type: 'button',
        className: 'graph-edge-link',
        onClick: () => selectGraphNode(otherId)
      },
        el('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          (isOutgoing ? '→ ' : '← ') + otherLabel
        ),
        el('span', { className: 'text-muted text-mono', style: { fontSize: '12px', flexShrink: '0' } }, edge.type)
      );

      if (isSynthetic) {
        inspector.appendChild(navBtn);
      } else {
        const unlinkBtn = el('button', {
          type: 'button',
          className: 'btn btn-rose',
          title: 'Unlink edge',
          'aria-label': 'Unlink edge ' + edge.type,
          style: { height: '28px', padding: '0 8px', fontSize: '12px' },
          onClick: async (e) => {
            e.stopPropagation();
            try {
              const resp = await apiFetch('/dashboard/api/graph/edges', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  source_id: edge.source,
                  target_id: edge.target,
                  relation: edge.type
                })
              });
              if (!resp.ok) {
                const err = await resp.json().catch(() => ({}));
                throw new Error(err.error?.message || 'Unlink failed: ' + resp.status);
              }
              swrCache.graph.clear();
              showToast('Edge unlinked.', 'emerald', 2500);
              loadGraph();
            } catch (err) {
              showToast('Unlink error: ' + err.message, 'rose');
            }
          }
        }, 'Unlink');
        inspector.appendChild(el('div', { className: 'graph-edge-row' }, navBtn, unlinkBtn));
      }
    });
    initBlurHashPlaceholders();
  }

  function openAddEntityModal() {
    const graphProj = document.getElementById('graphFilterProject');
    const initialProj = graphProj ? graphProj.value.trim() : '';

    const scopeSelect = el('select', { id: 'entityModalScope', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'project', selected: true }, 'project (requires project_id)'),
      el('option', { value: 'global' }, 'global'),
      el('option', { value: 'unknown' }, 'unknown')
    );

    const projWrapper = el('div', { className: 'searchable-dropdown flex-1', style: { width: '100%' } });
    const projectInput = el('input', {
      id: 'entityModalProject',
      type: 'text',
      className: 'form-input input-w-full-pr',
      'aria-label': 'Entity Project ID',
      value: initialProj.toLowerCase() === 'all projects' ? '' : initialProj,
      placeholder: 'Project ID (e.g. acme/socials/calendar)...'
    });
    projWrapper.appendChild(projectInput);
    attachSearchableProjectDropdown(projWrapper, projectInput, { includeAllOption: false });

    scopeSelect.addEventListener('change', () => {
      const isProj = scopeSelect.value === 'project';
      projectInput.disabled = !isProj;
      if (!isProj) projectInput.value = '';
    });

    const entityTypeSelect = el('select', { id: 'entityModalType', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'brand' }, 'brand'),
      el('option', { value: 'person' }, 'person'),
      el('option', { value: 'asset' }, 'asset'),
      el('option', { value: 'metric' }, 'metric'),
      el('option', { value: 'document' }, 'document'),
      el('option', { value: 'tool' }, 'tool')
    );

    const nameInput = el('input', {
      id: 'entityModalName',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Entity name (e.g. Acme Calendar Service)...'
    });

    const descTextarea = el('textarea', {
      id: 'entityModalDescription',
      className: 'form-textarea',
      placeholder: 'Optional description or role...'
    });

    const extRefInput = el('input', {
      id: 'entityModalExternalRef',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Optional URL or ref (e.g. https://example.com/docs or doc:123)'
    });

    const userIdInput = el('input', {
      id: 'entityModalUserId',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Optional user_id'
    });

    const bodyNodes = [
      el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' } },
        el('div', {},
          el('label', { for: 'entityModalScope', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'SCOPE *'),
          scopeSelect
        ),
        el('div', {},
          el('label', { for: 'entityModalProject', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'PROJECT ID'),
          projWrapper
        )
      ),
      el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' } },
        el('div', {},
          el('label', { for: 'entityModalType', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'ENTITY TYPE *'),
          entityTypeSelect
        ),
        el('div', {},
          el('label', { for: 'entityModalUserId', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'USER ID (OPTIONAL)'),
          userIdInput
        )
      ),
      el('div', {},
        el('label', { for: 'entityModalName', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'NAME *'),
        nameInput
      ),
      el('div', {},
        el('label', { for: 'entityModalExternalRef', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'EXTERNAL REF (OPTIONAL)'),
        extRefInput
      ),
      el('div', {},
        el('label', { for: 'entityModalDescription', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'DESCRIPTION (OPTIONAL)'),
        descTextarea
      )
    ];

    showModal('Add Knowledge Graph Entity', bodyNodes, [
      {
        label: 'Save Entity',
        variant: 'primary',
        onClick: async (_e, close) => {
          const scope = scopeSelect.value;
          const projectId = scope === 'project' ? projectInput.value.trim() : null;
          const entityType = entityTypeSelect.value;
          const name = nameInput.value.trim();
          if (scope === 'project' && !projectId) {
            showToast('project_id is required when scope is project', 'amber');
            return;
          }
          if (!name) {
            showToast('Entity name is required', 'amber');
            return;
          }

          const submitBtn = _e && _e.currentTarget ? _e.currentTarget : null;
          try {
            if (submitBtn) {
              submitBtn.disabled = true;
              submitBtn.textContent = 'Saving...';
            }
            const resp = await apiFetch('/dashboard/api/graph/entities', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                scope,
                project_id: projectId,
                entity_type: entityType,
                name,
                description: descTextarea.value.trim() || undefined,
                external_ref: extRefInput.value.trim() || undefined,
                user_id: userIdInput.value.trim() || undefined
              })
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) {
              throw new Error(data.error?.message || 'Create entity failed: ' + resp.status);
            }
            swrCache.graph.clear();
            showToast('Entity saved: ' + (data.entity?.id || name), 'emerald');
            close();
            fetchStats();
            loadGraph();
          } catch (err) {
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Save Entity';
            }
            showToast('Entity error: ' + err.message, 'rose');
          }
        }
      }
    ]);
  }

  function openLinkNodesModal(prefillSourceId = '', prefillSourceType = '') {
    const loadedNodes = (graphData && Array.isArray(graphData.nodes)) ? graphData.nodes : [];
    const buildNodeSelect = (selectId, targetInput) => {
      const sel = el('select', { id: selectId, className: 'form-select', style: { width: '100%', marginBottom: '6px' } },
        el('option', { value: '' }, 'Pick from loaded graph nodes (optional)...'),
        ...loadedNodes.map((n) => el('option', { value: n.id }, '[' + n.type + '] ' + (n.label || n.id) + ' (' + n.id + ')'))
      );
      sel.addEventListener('change', () => {
        if (sel.value) targetInput.value = sel.value;
      });
      return sel;
    };

    const sourceIdInput = el('input', {
      id: 'edgeModalSourceId',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      value: prefillSourceId || '',
      placeholder: 'Source node ID (e.g. ent_..., note_..., act_...)'
    });
    const sourceTypeSelect = el('select', { id: 'edgeModalSourceType', className: 'form-select', style: { width: '100%' } },
      el('option', { value: '' }, 'auto-detect'),
      ...['entity', 'note', 'lesson', 'action', 'session', 'summary', 'trajectory', 'observation'].map((t) =>
        el('option', { value: t, selected: prefillSourceType === t }, t)
      )
    );

    const relationSelect = el('select', { id: 'edgeModalRelation', className: 'form-select', style: { width: '100%' } },
      el('option', { value: 'related_to' }, 'related_to'),
      el('option', { value: 'part_of' }, 'part_of'),
      el('option', { value: 'depends_on' }, 'depends_on'),
      el('option', { value: 'references' }, 'references'),
      el('option', { value: 'owns' }, 'owns'),
      el('option', { value: 'produced_by' }, 'produced_by'),
      el('option', { value: 'blocks' }, 'blocks')
    );

    const customRelationInput = el('input', {
      id: 'edgeModalCustomRelation',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Optional custom relation (overrides dropdown)'
    });

    const targetIdInput = el('input', {
      id: 'edgeModalTargetId',
      type: 'text',
      className: 'form-input',
      style: { width: '100%' },
      placeholder: 'Target node ID (supports cross-subproject links)'
    });
    const targetTypeSelect = el('select', { id: 'edgeModalTargetType', className: 'form-select', style: { width: '100%' } },
      el('option', { value: '' }, 'auto-detect'),
      ...['entity', 'note', 'lesson', 'action', 'session', 'summary', 'trajectory', 'observation'].map((t) =>
        el('option', { value: t }, t)
      )
    );

    const bodyNodes = [
      el('div', {},
        el('label', { for: 'edgeModalSourceId', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'SOURCE NODE *'),
        loadedNodes.length > 0 ? buildNodeSelect('edgeModalSourcePick', sourceIdInput) : null,
        el('div', { style: { display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '8px' } }, sourceIdInput, sourceTypeSelect)
      ),
      el('div', {},
        el('label', { for: 'edgeModalRelation', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'RELATION *'),
        el('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } }, relationSelect, customRelationInput)
      ),
      el('div', {},
        el('label', { for: 'edgeModalTargetId', className: 'text-muted', style: { fontSize: '12px', fontWeight: '600', display: 'block', marginBottom: '4px' } }, 'TARGET NODE *'),
        loadedNodes.length > 0 ? buildNodeSelect('edgeModalTargetPick', targetIdInput) : null,
        el('div', { style: { display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '8px' } }, targetIdInput, targetTypeSelect)
      )
    ];

    showModal('Link Knowledge Graph Nodes', bodyNodes, [
      {
        label: 'Create Link',
        variant: 'primary',
        onClick: async (_e, close) => {
          const sourceId = sourceIdInput.value.trim();
          const targetId = targetIdInput.value.trim();
          const relation = customRelationInput.value.trim() || relationSelect.value;
          if (!sourceId || !targetId || !relation) {
            showToast('source_id, target_id, and relation are required', 'amber');
            return;
          }

          const submitBtn = _e && _e.currentTarget ? _e.currentTarget : null;
          try {
            if (submitBtn) {
              submitBtn.disabled = true;
              submitBtn.textContent = 'Linking...';
            }
            const resp = await apiFetch('/dashboard/api/graph/edges', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                source_id: sourceId,
                source_type: sourceTypeSelect.value || undefined,
                target_id: targetId,
                target_type: targetTypeSelect.value || undefined,
                relation
              })
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) {
              throw new Error(data.error?.message || 'Link nodes failed: ' + resp.status);
            }
            swrCache.graph.clear();
            showToast('Nodes linked: ' + relation, 'emerald');
            close();
            loadGraph();
          } catch (err) {
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Create Link';
            }
            showToast('Link error: ' + err.message, 'rose');
          }
        }
      }
    ]);
  }

  // =========================================================================
  // Command Menu Palette (⌘K), Shortcut Hints, OTP Autofill, Predictive Back & BlurHash
  // =========================================================================
  let commandMenuActiveIndex = 0;

  function getCommandMenuActions() {
    return [
      {
        id: 'deploy-production',
        label: 'Deploy to production',
        keywords: 'dep deploy production release index reembed',
        shortcut: '⌘D',
        run: async () => {
          showToast('Checking production store readiness & triggering re-embed verification...', 'emerald', 3500);
          await fetchStats();
        }
      },
      {
        id: 'generate-api-key',
        label: isBootstrapRequired ? 'Claim First API Key' : 'Generate API Key',
        keywords: 'api key generate create claim token auth',
        shortcut: '⌘⇧K',
        run: () => runGenerateApiKey()
      },
      {
        id: 'drain-embed',
        label: 'Drain Embed Queue',
        keywords: 'drain embed queue qdrant vectors',
        shortcut: '⌘E',
        run: () => runDrainEmbedQueue()
      },
      {
        id: 'refresh-stats',
        label: 'Refresh Telemetry Data',
        keywords: 'refresh reload stats telemetry',
        shortcut: '⌘R',
        run: () => {
          const btn = document.getElementById('btnRefresh');
          if (btn) btn.click();
        }
      },
      {
        id: 'run-cleanup',
        label: 'Run Retention Cleanup',
        keywords: 'cleanup retention archive purge',
        shortcut: '⌘⇧C',
        run: () => runRetentionCleanup()
      },
      {
        id: 'create-note',
        label: 'Create Long-Term Note',
        keywords: 'create note memory lesson',
        shortcut: '⌘N',
        run: () => openCreateNoteModal()
      },
      {
        id: 'capture-event',
        label: 'Capture Telemetry Event',
        keywords: 'capture observation trajectory event',
        shortcut: '⌘T',
        run: () => openCaptureModal('observation')
      },
      {
        id: 'run-conformance',
        label: 'Run AI Conformance Fixtures',
        keywords: 'conformance doctor diagnostics ai fixtures',
        shortcut: '⌘F',
        run: () => {
          switchTab('conformance');
          runConformanceDiagnostics();
        }
      },
      {
        id: 'tab-overview',
        label: 'Go to Overview',
        keywords: 'tab overview home kpi',
        shortcut: '⌘1',
        run: () => switchTab('overview')
      },
      {
        id: 'tab-notes',
        label: 'Go to Long Term Notes',
        keywords: 'tab notes long term repair',
        shortcut: '⌘2',
        run: () => switchTab('notes')
      },
      {
        id: 'tab-short-term',
        label: 'Go to Short Term Sessions & Actions',
        keywords: 'tab short term sessions actions',
        shortcut: '⌘3',
        run: () => switchTab('shortTerm')
      },
      {
        id: 'tab-trajectories',
        label: 'Go to Observations & Trajectories',
        keywords: 'tab observations trajectories summaries',
        shortcut: '⌘4',
        run: () => switchTab('trajectories')
      },
      {
        id: 'tab-graph',
        label: 'Go to Knowledge Graph',
        keywords: 'tab graph topology nodes',
        shortcut: '⌘5',
        run: () => switchTab('graph')
      },
      {
        id: 'tab-search',
        label: 'Go to Search & Inject',
        keywords: 'tab search inject rrf bm25',
        shortcut: '⌘6',
        run: () => switchTab('search')
      },
      {
        id: 'tab-conformance',
        label: 'Go to System & AI',
        keywords: 'tab system ai failure patterns dead letters',
        shortcut: '⌘7',
        run: () => switchTab('conformance')
      }
    ];
  }

  function renderCommandMenuItems(query = '') {
    const listEl = document.getElementById('commandMenuList');
    const inputEl = document.getElementById('commandMenuInput');
    if (!listEl) return;

    const norm = query.trim().toLowerCase();
    const actions = getCommandMenuActions().filter((item) => {
      if (!norm) return true;
      return item.label.toLowerCase().includes(norm) || item.keywords.toLowerCase().includes(norm);
    });

    listEl.replaceChildren();
    if (actions.length === 0) {
      if (inputEl) inputEl.removeAttribute('aria-activedescendant');
      listEl.appendChild(el('div', { className: 'dropdown-empty' }, 'No matching commands'));
      return [];
    }

    if (commandMenuActiveIndex >= actions.length) commandMenuActiveIndex = 0;
    if (commandMenuActiveIndex < 0) commandMenuActiveIndex = actions.length - 1;

    actions.forEach((item, idx) => {
      const isActive = idx === commandMenuActiveIndex;
      const optId = 'cmdOpt_' + item.id;
      const btn = el('button', {
        id: optId,
        type: 'button',
        role: 'option',
        'aria-selected': isActive ? 'true' : 'false',
        className: 'command-menu-item' + (isActive ? ' active' : ''),
        onClick: async () => {
          closeCommandMenu();
          await item.run();
        }
      },
        el('span', { textContent: item.label }),
        el('kbd', { className: 'shortcut-hint', textContent: item.shortcut })
      );
      listEl.appendChild(btn);
      if (isActive && inputEl) {
        inputEl.setAttribute('aria-activedescendant', optId);
      }
    });
    return actions;
  }

  function openCommandMenu() {
    const overlay = document.getElementById('commandMenuOverlay');
    const input = document.getElementById('commandMenuInput');
    if (!overlay || !input) return;
    if (!overlay.classList.contains('open')) {
      lastFocusedBeforeCommandMenu = document.activeElement;
    }
    commandMenuActiveIndex = 0;
    overlay.classList.add('open');
    overlay.removeAttribute('aria-hidden');
    input.value = '';
    renderCommandMenuItems('');
    input.focus();
  }

  function closeCommandMenu() {
    const overlay = document.getElementById('commandMenuOverlay');
    if (overlay) {
      overlay.classList.remove('open');
      overlay.setAttribute('aria-hidden', 'true');
    }
    const toRestore = lastFocusedBeforeCommandMenu;
    lastFocusedBeforeCommandMenu = null;
    if (toRestore && document.contains(toRestore) && typeof toRestore.focus === 'function') {
      toRestore.focus();
    }
  }

  function initCommandMenu() {
    const btnOpen = document.getElementById('btnCommandMenu');
    const overlay = document.getElementById('commandMenuOverlay');
    const input = document.getElementById('commandMenuInput');

    if (btnOpen) {
      btnOpen.addEventListener('click', openCommandMenu);
    }

    if (overlay) {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeCommandMenu();
      });
    }

    if (input) {
      input.addEventListener('input', () => {
        commandMenuActiveIndex = 0;
        renderCommandMenuItems(input.value);
      });

      input.addEventListener('keydown', async (e) => {
        const currentActions = renderCommandMenuItems(input.value);
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeCommandMenu();
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          commandMenuActiveIndex++;
          renderCommandMenuItems(input.value);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          commandMenuActiveIndex--;
          renderCommandMenuItems(input.value);
        } else if (e.key === 'Enter' && currentActions.length > 0) {
          e.preventDefault();
          const chosen = currentActions[commandMenuActiveIndex] || currentActions[0];
          closeCommandMenu();
          if (chosen) await chosen.run();
        }
      });
    }

    document.addEventListener('keydown', (e) => {
      const modalEl = document.getElementById('modalContainer');
      const isCmdOpen = overlay && overlay.classList.contains('open');
      const isModalOpen = modalEl && modalEl.classList.contains('open');

      if (e.key === 'Escape') {
        if (isCmdOpen) {
          e.preventDefault();
          closeCommandMenu();
          return;
        }
        if (isModalOpen) {
          e.preventDefault();
          closeModal();
          return;
        }
      }

      if (e.key === 'Tab') {
        if (isCmdOpen) {
          trapDialogFocus(e, overlay);
          return;
        }
        if (isModalOpen) {
          trapDialogFocus(e, modalEl);
          return;
        }
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (isCmdOpen) {
          closeCommandMenu();
        } else {
          openCommandMenu();
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key >= '1' && e.key <= '7') {
        const tabKeys = ['overview', 'notes', 'shortTerm', 'trajectories', 'graph', 'search', 'conformance'];
        const targetTab = tabKeys[Number(e.key) - 1];
        if (targetTab) {
          e.preventDefault();
          switchTab(targetTab);
        }
      }
    });
  }

  // Predictive Back Gesture Preview (Android/Touch edge swipe + popstate)
  function initPredictiveBack() {
    const preview = document.getElementById('predictiveBackPreview');
    let edgeSwipeStartX = null;
    let edgeSwipeDeltaX = 0;

    window.addEventListener('popstate', (e) => {
      const targetTab = (e.state && e.state.tab) || (tabHistoryStack.length > 1 ? tabHistoryStack[tabHistoryStack.length - 2] : 'overview');
      if (targetTab && targetTab !== activeTab) {
        if (tabHistoryStack.length > 1) tabHistoryStack.pop();
        switchTab(targetTab, false);
      }
    });

    document.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (touch.clientX <= 36 && tabHistoryStack.length > 1) {
        edgeSwipeStartX = touch.clientX;
        edgeSwipeDeltaX = 0;
      } else {
        edgeSwipeStartX = null;
      }
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
      if (edgeSwipeStartX === null || !preview || !e.touches || e.touches.length !== 1) return;
      edgeSwipeDeltaX = Math.max(0, e.touches[0].clientX - edgeSwipeStartX);
      if (edgeSwipeDeltaX > 12) {
        const prevKey = tabHistoryStack[tabHistoryStack.length - 2] || 'overview';
        const prevLabel = tabDisplayNames[prevKey] || prevKey;
        preview.replaceChildren(
          el('div', { className: 'card-subtitle' }, '← Predictive Back'),
          el('div', { className: 'card-title' }, prevLabel)
        );
        preview.classList.add('visible');
        preview.style.transform = 'translateY(-50%) translateX(' + Math.min(0, -120 + edgeSwipeDeltaX) + 'px)';
      }
    }, { passive: true });

    const finishSwipe = () => {
      if (edgeSwipeStartX === null) return;
      if (preview) {
        preview.classList.remove('visible');
        preview.style.transform = '';
      }
      if (edgeSwipeDeltaX > 90 && tabHistoryStack.length > 1) {
        tabHistoryStack.pop();
        const prevKey = tabHistoryStack[tabHistoryStack.length - 1] || 'overview';
        switchTab(prevKey, false);
      }
      edgeSwipeStartX = null;
      edgeSwipeDeltaX = 0;
    };

    document.addEventListener('touchend', finishSwipe, { passive: true });
    document.addEventListener('touchcancel', finishSwipe, { passive: true });
  }

  // One-Time Code (OTP) SMS Autofill Helper
  function initOtpAutofill(targetContainer) {
    const container = targetContainer || document.getElementById('otpVerifyContainer');
    if (!container) return;
    if (container.getAttribute('data-otp-bound') === 'true') return;
    container.setAttribute('data-otp-bound', 'true');

    const inputs = Array.from(container.querySelectorAll('.otp-digit-input'));
    const primary = container.querySelector('#otpPrimaryInput') || inputs[0];
    if (!primary || inputs.length === 0) return;

    const distributeCode = (raw) => {
      const digits = String(raw || '').replace(/\\D/g, '').slice(0, inputs.length);
      if (!digits) return;
      inputs.forEach((inp, idx) => {
        inp.value = digits[idx] || '';
      });
      if (digits.length === inputs.length) {
        showToast('Verification OTP code autofilled (' + digits.length + ' digits)', 'emerald', 2500);
      } else if (inputs[digits.length]) {
        inputs[digits.length].focus();
      }
    };

    primary.addEventListener('input', () => {
      if (primary.value.length > 1) {
        distributeCode(primary.value);
      } else if (primary.value.length === 1 && inputs[1]) {
        inputs[1].focus();
      }
    });

    inputs.forEach((inp, idx) => {
      inp.addEventListener('paste', (e) => {
        const text = e.clipboardData ? e.clipboardData.getData('text') : '';
        if (text) {
          e.preventDefault();
          distributeCode(text);
        }
      });
      inp.addEventListener('input', () => {
        const clean = inp.value.replace(/\\D/g, '');
        if (clean.length > 1) {
          distributeCode(clean);
          return;
        }
        inp.value = clean;
        if (clean && inputs[idx + 1]) {
          inputs[idx + 1].focus();
        }
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' && !inp.value && idx > 0) {
          inputs[idx - 1].focus();
        }
      });
    });
  }

  // BlurHash Placeholder Resolution
  function initBlurHashPlaceholders() {
    document.querySelectorAll('.carousel-card-media, #graphInspectorContainer').forEach((media) => {
      const placeholders = media.querySelectorAll('.blurhash-placeholder');
      placeholders.forEach((placeholder) => {
        const img = (placeholder.parentElement && placeholder.parentElement.querySelector('img')) || media.querySelector('img');
        if (img) {
          if (img.complete) {
            placeholder.classList.add('loaded');
          } else {
            img.addEventListener('load', () => placeholder.classList.add('loaded'), { once: true });
            img.addEventListener('error', () => placeholder.classList.add('loaded'), { once: true });
          }
        } else if (media.id === 'graphInspectorContainer') {
          placeholder.classList.add('loaded');
        }
      });
    });
  }

  // App Initialization
  document.addEventListener('DOMContentLoaded', () => {
    initTabs();
    initSearchWorkbench();
    initNotesTab();
    initShortTermTab();
    initGraphTab();
    initConformanceTab();
    initActionButtons();
    initCommandMenu();
    initPredictiveBack();
    initOtpAutofill();
    initBlurHashPlaceholders();

    // Track cursor coordinates for Amazon Safe Triangle submenu protection
    document.addEventListener('mousemove', (e) => {
      prevMousePoint = currMousePoint;
      currMousePoint = { x: e.clientX, y: e.clientY };
    }, { passive: true });

    const modalContainerEl = document.getElementById('modalContainer');
    if (modalContainerEl) {
      modalContainerEl.addEventListener('click', (e) => {
        if (e.target === modalContainerEl) {
          closeModal();
        }
      });
    }

    const apiKeyInput = document.getElementById('inputDashboardApiKey');
    const btnClaim = document.getElementById('btnLoginClaimKey');
    if (btnClaim) {
      btnClaim.addEventListener('click', () => runGenerateApiKey());
    }

    if (apiKeyInput) {
      const btnSubmitLogin = document.getElementById('btnSubmitApiKey');
      const handleKeyUpdate = async () => {
        const val = apiKeyInput.value.trim();
        if (!val) {
          setLoginError('Enter an API key to sign in.');
          apiKeyInput.focus();
          return;
        }
        setLoginError('');
        if (btnSubmitLogin) {
          btnSubmitLogin.disabled = true;
          setButtonLabel(btnSubmitLogin, 'Signing in...');
        }
        try {
          const resp = await apiFetch('/dashboard/api/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: val })
          });
          if (resp.ok) {
            const data = await resp.json();
            inMemoryApiKey = val;
            isSessionAuthenticated = true;
            sessionKeyName = data.name || 'Active';
            isBootstrapRequired = false;
            apiKeyInput.value = '';
            setLoginError('');
            updateAuthStatusUI();
            connectLiveFeed();
            showToast('Authenticated as ' + sessionKeyName + '.', 'emerald', 3000);
            fetchStats();
            refreshActiveTab();
          } else {
            let errMsg = 'Invalid or expired API key.';
            try {
              const errData = await resp.json();
              if (errData && errData.error && errData.error.message) {
                errMsg = errData.error.message;
              }
            } catch {
              errMsg = 'Sign-in failed (HTTP ' + resp.status + ').';
            }
            setLoginError(errMsg);
          }
        } catch (err) {
          setLoginError('Authentication error: ' + err.message);
        } finally {
          if (btnSubmitLogin) {
            btnSubmitLogin.disabled = false;
            setButtonLabel(btnSubmitLogin, 'Log In');
          }
        }
      };

      const apiKeyForm = document.getElementById('formDashboardApiKey');
      if (apiKeyForm) {
        apiKeyForm.addEventListener('submit', (e) => {
          e.preventDefault();
          handleKeyUpdate();
        });
      }
    }

  function initSidebarToggle() {
    const shell = document.getElementById('appShell');
    const toggleBtn = document.getElementById('btnToggleSidebar');
    const backdrop = document.getElementById('sidebarBackdrop');
    if (!shell || !toggleBtn) return;

    const isMobileViewport = () => window.innerWidth <= 768;

    const setDesktopCollapsed = (collapsed) => {
      shell.classList.toggle('sidebar-collapsed', collapsed);
      toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    };

    const setMobileDrawer = (open) => {
      shell.classList.toggle('mobile-drawer-open', open);
      if (backdrop) backdrop.classList.toggle('visible', open);
      toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    };

    if (isMobileViewport()) {
      setMobileDrawer(false);
    } else if (window.innerWidth < 1024) {
      setDesktopCollapsed(true);
    }

    toggleBtn.addEventListener('click', () => {
      if (isMobileViewport()) {
        setMobileDrawer(!shell.classList.contains('mobile-drawer-open'));
      } else {
        setDesktopCollapsed(!shell.classList.contains('sidebar-collapsed'));
      }
    });

    if (backdrop) {
      backdrop.addEventListener('click', () => setMobileDrawer(false));
    }

    document.querySelectorAll('#appSidebar .nav-tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (isMobileViewport()) {
          setMobileDrawer(false);
        }
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && shell.classList.contains('mobile-drawer-open')) {
        setMobileDrawer(false);
        toggleBtn.focus();
        return;
      }
      if (e.key !== '[' || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      if (isMobileViewport()) {
        setMobileDrawer(!shell.classList.contains('mobile-drawer-open'));
      } else {
        setDesktopCollapsed(!shell.classList.contains('sidebar-collapsed'));
      }
    });
  }

  function initOverviewAccordions() {
    const group = document.getElementById('overviewDiagnosticsAccordion');
    const toggleAllBtn = document.getElementById('btnToggleAllOverviewAccordions');
    if (!group || !toggleAllBtn) return;

    const getItems = () => Array.from(group.querySelectorAll(':scope > details'));
    const syncToggleButton = () => {
      const items = getItems();
      const allOpen = items.length > 0 && items.every((d) => d.open);
      toggleAllBtn.setAttribute('aria-expanded', allOpen ? 'true' : 'false');
      setButtonLabel(toggleAllBtn, allOpen ? 'Collapse all' : 'Expand all');
    };

    toggleAllBtn.addEventListener('click', () => {
      const expand = toggleAllBtn.getAttribute('aria-expanded') !== 'true';
      for (const details of getItems()) {
        details.open = expand;
      }
      syncToggleButton();
    });

    group.addEventListener(
      'toggle',
      (event) => {
        if (event.target && event.target.matches('details.accordion-card')) {
          syncToggleButton();
        }
      },
      { capture: true }
    );
  }

    initSidebarToggle();
    initOverviewAccordions();
    initLiveFeed();
    const initialTab = getTabFromHash();
    if (initialTab && initialTab !== 'overview') {
      tabHistoryStack.length = 0;
      tabHistoryStack.push(initialTab);
      switchTab(initialTab, false);
    }
    checkAuthStatus();

    // Idle pre-rendering of likely next tabs (only once authenticated)
    setTimeout(() => {
      if (isSessionAuthenticated || inMemoryApiKey || !authRequiredFlag) {
        prerenderTab('notes');
        prerenderTab('shortTerm');
      }
    }, 1200);

    // Global click listener to close open dropdowns and live-feed info popover when clicking outside
    document.addEventListener('click', (e) => {
      const infoPop = document.getElementById('liveFeedInfoPopover');
      const infoBtn = document.getElementById('btnLiveFeedInfo');
      if (
        infoPop &&
        !infoPop.classList.contains('hidden') &&
        !infoPop.contains(e.target) &&
        (!infoBtn || !infoBtn.contains(e.target))
      ) {
        closeLiveFeedInfoPopover();
      }
      document.querySelectorAll('.searchable-dropdown.open').forEach((w) => {
        if (!w.contains(e.target)) {
          w.classList.remove('open');
          const m = w.querySelector('.dropdown-menu');
          if (m) m.classList.remove('open');
          const inp = w.querySelector('input');
          if (inp) inp.setAttribute('aria-expanded', 'false');
          const chv = w.querySelector('.dropdown-chevron');
          if (chv) chv.setAttribute('aria-expanded', 'false');
        }
      });
    });
  });
})();
`;
