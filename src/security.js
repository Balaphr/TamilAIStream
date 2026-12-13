/* ============================================================================
   Cybersecurity & data protection — server-side detection and enforcement.

   Signals used are ONLY verifiable request data: client IP, Cloudflare
   country/ASN/ray headers, Bot Management score (when enabled on the zone),
   user-agent string, request path/rate patterns. A user-agent that claims
   to be an AI crawler (GPTBot, ClaudeBot, …) is labelled "self-declared —
   identity unverified": IP/UA alone can never prove which service sent a
   request, and this module never asserts otherwise.

   Storage (R2):
     security/state.json  counters + per-IP risk/block/whitelist records
     security/log.json    capped event ring (auditable, newest last)

   Enforcement happens in the Worker fetch entry before routing:
     - blocked IPs            -> 403
     - abusive automation     -> rate-limited (429) then auto-blocked
     - flagged clients on media without a signed token -> 403
   Legitimate browsers, members, admins and verified search bots are never
   impeded. FM streams are third-party URLs and cannot be signed/proxied;
   they are protected at the detection/logging layer only.
   ============================================================================ */

const STATE_KEY = 'security/state.json';
const LOG_KEY = 'security/log.json';
const MAX_LOG = 2000;
const MAX_IPS = 3000;
const MAX_RECENT_SEARCHES_PER_IP = 20;
const MAX_RECENT_PATHS_PER_IP = 12;
const MEDIA_TOKEN_TTL_MS = 10 * 60 * 1000;
const BULK_MEDIA_DISTINCT_PER_MIN = 25;
const ADMIN_PROBE_PER_MIN = 10;
const API_HITS_PER_MIN = 300;
const AUTO_BLOCK_SCORE = 100;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'X-Robots-Tag': 'noindex, nofollow',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

async function readJSON(env, key, fallback) {
  try {
    const obj = await env.MEDIA_BUCKET.get(key);
    return obj ? JSON.parse(await obj.text()) : fallback;
  } catch { return fallback; }
}
async function writeJSON(env, key, data) {
  await env.MEDIA_BUCKET.put(key, JSON.stringify(data), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
  });
}

function emptyState() {
  return {
    totals: { events: 0, blocked: 0, challenged: 0, aiClaimed: 0, scrapers: 0, apiAbuse: 0, mediaProtected: 0, adminProbes: 0 },
    ips: {},
    updatedAt: Date.now(),
  };
}
function ensureState(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : emptyState();
  s.totals = { ...emptyState().totals, ...(s.totals || {}) };
  s.ips = s.ips || {};
  for (const row of Object.values(s.ips)) {
    if (!row || typeof row !== 'object') continue;
    row.recentSearches = Array.isArray(row.recentSearches) ? row.recentSearches : [];
    row.recentPaths = Array.isArray(row.recentPaths) ? row.recentPaths.slice(0, MAX_RECENT_PATHS_PER_IP) : [];
    row.lastPaths = Array.isArray(row.lastPaths) ? row.lastPaths.slice(0, MAX_RECENT_PATHS_PER_IP) : row.recentPaths;
    row.searchCount = Number(row.searchCount) || row.recentSearches.length || 0;
    row.lastSearchAt = Number(row.lastSearchAt) || 0;
    row.lastCategory = row.lastCategory || '';
    row.websiteBlocked = row.websiteBlocked === true || (row.websiteBlocked === undefined && row.blocked === true);
    row.builderBlocked = row.builderBlocked === true || (row.builderBlocked === undefined && row.blocked === true);
    row.websiteWhitelisted = row.websiteWhitelisted === true || (row.websiteWhitelisted === undefined && row.whitelisted === true);
    row.builderWhitelisted = row.builderWhitelisted === true || (row.builderWhitelisted === undefined && row.whitelisted === true);
    row.websiteRequests = Number(row.websiteRequests) || 0;
    row.builderRequests = Number(row.builderRequests) || 0;
    row.websiteEvents = Number(row.websiteEvents) || 0;
    row.builderEvents = Number(row.builderEvents) || 0;
    row.websiteSearchCount = Number(row.websiteSearchCount) || 0;
    row.builderSearchCount = Number(row.builderSearchCount) || 0;
    row.websiteLastSeen = Number(row.websiteLastSeen) || 0;
    row.builderLastSeen = Number(row.builderLastSeen) || 0;
    row.sourceKind = row.sourceKind || sourceKindFor(row.botClass || 'browser', row.botLabel || '');
    row.sourceLabel = row.sourceLabel || row.botLabel || sourceLabelFor(row.sourceKind);
  }
  return s;
}

function sourceKindFor(botClass, botLabel = '') {
  const label = String(botLabel || '').toLowerCase();
  if (botClass === 'known-search-bot') {
    if (label.includes('google')) return 'googlebot';
    if (label.includes('bing')) return 'bingbot';
    if (label.includes('duckduck')) return 'duckduckbot';
    if (label.includes('yandex')) return 'yandexbot';
    if (label.includes('baidu')) return 'baiduspider';
    if (label.includes('apple')) return 'applebot';
    return 'search-bot';
  }
  if (botClass === 'ai-crawler-claimed') {
    if (label.includes('gptbot')) return 'gptbot-claimed';
    if (label.includes('chatgpt')) return 'chatgpt-claimed';
    if (label.includes('claude')) return 'claude-claimed';
    if (label.includes('anthropic')) return 'anthropic-claimed';
    if (label.includes('ccbot')) return 'ccbot-claimed';
    if (label.includes('perplexity')) return 'perplexity-claimed';
    if (label.includes('cohere')) return 'cohere-claimed';
    if (label.includes('meta')) return 'meta-claimed';
    if (label.includes('google-extended')) return 'google-extended-claimed';
    if (label.includes('bytespider')) return 'bytespider-claimed';
    if (label.includes('diffbot')) return 'diffbot-claimed';
    return 'ai-crawler-claimed';
  }
  if (botClass === 'scraper-tool') return 'scraper-tool';
  if (botClass === 'unknown-automated') return 'unknown-automation';
  return 'browser';
}

function sourceLabelFor(sourceKind, botLabel = '') {
  if (botLabel) return botLabel;
  const labels = {
    'googlebot': 'Googlebot (self-declared)',
    'bingbot': 'Bingbot (self-declared)',
    'duckduckbot': 'DuckDuckBot (self-declared)',
    'yandexbot': 'YandexBot (self-declared)',
    'baiduspider': 'Baiduspider (self-declared)',
    'applebot': 'Applebot (self-declared)',
    'search-bot': 'Search bot (self-declared)',
    'gptbot-claimed': 'GPTBot claim — identity unverified',
    'chatgpt-claimed': 'ChatGPT-User claim — identity unverified',
    'claude-claimed': 'Claude claim — identity unverified',
    'anthropic-claimed': 'Anthropic claim — identity unverified',
    'ccbot-claimed': 'CCBot claim — identity unverified',
    'perplexity-claimed': 'Perplexity claim — identity unverified',
    'cohere-claimed': 'Cohere claim — identity unverified',
    'meta-claimed': 'Meta crawler claim — identity unverified',
    'google-extended-claimed': 'Google-Extended claim — identity unverified',
    'bytespider-claimed': 'Bytespider claim — identity unverified',
    'diffbot-claimed': 'Diffbot claim — identity unverified',
    'ai-crawler-claimed': 'AI crawler claim — identity unverified',
    'scraper-tool': 'Automated scraping tool',
    'unknown-automation': 'Unknown automation',
    'browser': 'Browser / user',
  };
  return labels[sourceKind] || 'Browser / user';
}

function cleanSearchText(value) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
    : '';
}

async function cloneRequestBody(request) {
  try {
    if (!request || typeof request.clone !== 'function') return null;
    return await request.clone().json();
  } catch { return null; }
}

async function extractSearchQueries(request, url) {
  const queries = [];
  const found = new Set();
  const add = (value) => {
    const q = cleanSearchText(value);
    if (q && !found.has(q.toLowerCase())) { found.add(q.toLowerCase()); queries.push(q); }
  };
  for (const key of ['q', 'query', 'search', 'keyword', 'term']) add(url.searchParams.get(key) || '');
  if (['POST', 'PUT', 'PATCH'].includes((request.method || 'GET').toUpperCase())) {
    const body = await cloneRequestBody(request);
    if (body && typeof body === 'object') {
      for (const key of ['query', 'q', 'search', 'keyword', 'term']) add(body[key] || '');
      const events = Array.isArray(body.events) ? body.events : [];
      for (const ev of events.slice(0, 100)) {
        if (!ev || typeof ev !== 'object') continue;
        if (ev.type === 'search' || ev.event === 'search') add(ev.query || ev.q || ev.search || '');
      }
    }
  }
  return queries.slice(0, MAX_RECENT_SEARCHES_PER_IP);
}
function ensureLog(raw) {
  const l = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { events: [], updatedAt: Date.now() };
  l.events = Array.isArray(l.events) ? l.events : [];
  return l;
}

/* ---------------------------------------------------------- classification --- */

const SEARCH_BOTS = [
  ['googlebot', 'Googlebot (self-declared)'],
  ['bingbot', 'Bingbot (self-declared)'],
  ['duckduckbot', 'DuckDuckBot (self-declared)'],
  ['yandexbot', 'YandexBot (self-declared)'],
  ['baiduspider', 'Baiduspider (self-declared)'],
  ['applebot', 'Applebot (self-declared)'],
];
const AI_CLAIMS = [
  ['gptbot', 'GPTBot claim'], ['chatgpt', 'ChatGPT-User claim'],
  ['claudebot', 'ClaudeBot claim'], ['claude', 'Claude claim'],
  ['ccbot', 'CCBot claim'], ['anthropic', 'Anthropic claim'],
  ['perplexity', 'Perplexity claim'], ['cohere', 'Cohere claim'],
  ['meta-externalagent', 'Meta-ExternalAgent claim'], ['google-extended', 'Google-Extended claim'],
  ['bytespider', 'Bytespider claim'], ['diffbot', 'Diffbot claim'],
];
const SCRAPER_TOOLS = [
  ['curl/', 'curl'], ['wget', 'wget'], ['python-requests', 'python-requests'],
  ['python-httpx', 'python-httpx'], ['scrapy', 'Scrapy'], ['go-http-client', 'Go-http-client'],
  ['java/', 'Java HTTP client'], ['okhttp', 'OkHttp'], ['libwww-perl', 'libwww-perl'],
  ['headlesschrome', 'Headless Chrome'], ['puppeteer', 'Puppeteer'], ['playwright', 'Playwright'],
  ['selenium', 'Selenium'], ['phantomjs', 'PhantomJS'], ['axios/', 'axios (script)'],
  ['node-fetch', 'node-fetch'], ['httpie', 'HTTPie'],
];

export function clientIp(request) {
  return (request.headers.get('cf-connecting-ip')
    || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || 'unknown').slice(0, 64);
}

export function classifyRequest(request) {
  const ua = request.headers.get('user-agent') || '';
  const lower = ua.toLowerCase();
  const botScoreRaw = request.headers.get('cf-bot-score');
  const botScore = botScoreRaw !== null && botScoreRaw !== '' ? Number(botScoreRaw) : null;

  let botClass = 'browser';
  let botLabel = '';
  if (!ua) { botClass = 'unknown-automated'; botLabel = 'No User-Agent'; }
  else {
    for (const [token, label] of SEARCH_BOTS) {
      if (lower.includes(token)) { botClass = 'known-search-bot'; botLabel = label; break; }
    }
    if (botClass === 'browser') {
      for (const [token, label] of AI_CLAIMS) {
        if (lower.includes(token)) { botClass = 'ai-crawler-claimed'; botLabel = label + ' (self-declared UA — identity unverified)'; break; }
      }
    }
    if (botClass === 'browser') {
      for (const [token, label] of SCRAPER_TOOLS) {
        if (lower.includes(token)) { botClass = 'scraper-tool'; botLabel = label; break; }
      }
    }
    if (botClass === 'browser' && /(bot|crawl|spider|scrape|monitor|checker)/i.test(ua)) {
      botClass = 'unknown-automated'; botLabel = 'Bot-like User-Agent';
    }
  }
  const isBrowserUA = /mozilla\/|applewebkit|chrome\/|safari\/|firefox\//i.test(ua);

  return {
    ip: clientIp(request),
    country: (request.headers.get('cf-ipcountry') || '').slice(0, 8) || 'XX',
    asn: (request.headers.get('cf-asn') || '').slice(0, 32),
    ray: (request.headers.get('cf-ray') || '').slice(0, 32),
    ua: ua.slice(0, 300),
    botScore: Number.isFinite(botScore) ? botScore : null,
    botClass,
    botLabel,
    isBrowserUA,
  };
}


/* ------------------------------------------------------------- evaluation --- */

function minuteKey(ts) { return Math.floor(ts / 60000); }
function categoryOf(pathname) {
  if (pathname.startsWith('/api/media/')) return 'streaming-media';
  if (pathname.startsWith('/api/admin/')) return 'admin-api';
  if (pathname.startsWith('/api/guest/')) return 'guest-access';
  if (pathname.startsWith('/api/listeners/')) return 'listeners';
  if (pathname.startsWith('/api/analytics')) return 'analytics';
  if (pathname.startsWith('/api/user/')) return 'user-api';
  if (pathname.startsWith('/api/')) return 'api';
  return 'website';
}

function scopeOf(pathname) {
  const p = String(pathname || '');
  if (
    p.startsWith('/api/admin/')
    || p === '/builder'
    || p === '/builder.html'
    || p.startsWith('/builder/')
    || p === '/admin.html'
    || p === '/admin-upload.html'
    || p === '/admin-login.html'
    || p === '/dashboard.html'
  ) return 'builder';
  if (
    p.startsWith('/api/media/')
    || p.startsWith('/api/site')
    || p.startsWith('/api/guest/')
    || p.startsWith('/api/listeners/')
    || p.startsWith('/api/analytics')
    || p.startsWith('/api/user/')
    || p.startsWith('/api/manifest')
    || p.startsWith('/api/help')
    || p === '/'
    || p === '/index.html'
    || p === '/login.html'
    || p.startsWith('/assets/')
  ) return 'website';
  return 'website';
}

function emptyScopeStats() {
  return {
    website: { requests: 0, events: 0, blocked: 0, challenged: 0, aiClaimed: 0, scrapers: 0, apiAbuse: 0, mediaProtected: 0, adminProbes: 0, searches: 0, ips: {} },
    builder: { requests: 0, events: 0, blocked: 0, challenged: 0, aiClaimed: 0, scrapers: 0, apiAbuse: 0, mediaProtected: 0, adminProbes: 0, searches: 0, ips: {} },
  };
}

function scopedIpRow(scopeStats, scope, ip) {
  if (!scopeStats[scope].ips[ip]) {
    scopeStats[scope].ips[ip] = {
      ip, requests: 0, events: 0, blocked: 0, challenged: 0, searches: 0,
      firstSeen: 0, lastSeen: 0,
    };
  }
  return scopeStats[scope].ips[ip];
}

function ensureScopeStats(state) {
  if (!state.scopes || typeof state.scopes !== 'object') state.scopes = emptyScopeStats();
  for (const scope of ['website', 'builder']) {
    if (!state.scopes[scope] || typeof state.scopes[scope] !== 'object') state.scopes[scope] = emptyScopeStats()[scope];
    for (const key of Object.keys(emptyScopeStats()[scope])) {
      if (state.scopes[scope][key] === undefined) state.scopes[scope][key] = emptyScopeStats()[scope][key];
    }
    if (!state.scopes[scope].ips || typeof state.scopes[scope].ips !== 'object') state.scopes[scope].ips = {};
  }
  return state.scopes;
}

function recordScopedActivity(state, scope, ip, now, category, action, botClass, searchCount) {
  const scopes = ensureScopeStats(state);
  const bucket = scopes[scope];
  const row = scopedIpRow(scopes, scope, ip);
  bucket.requests++;
  row.requests++;
  if (!row.firstSeen) row.firstSeen = now;
  row.lastSeen = now;
  bucket.searches += searchCount || 0;
  row.searches += searchCount || 0;
  if (action && action !== 'allowed') {
    bucket.events++;
    row.events++;
    if (action === 'blocked') { bucket.blocked++; row.blocked++; }
    if (action === 'challenged') { bucket.challenged++; row.challenged++; }
    if (botClass === 'ai-crawler-claimed') bucket.aiClaimed++;
    if (botClass === 'scraper-tool' || botClass === 'unknown-automated') bucket.scrapers++;
    if (category === 'admin-api' || category === 'api') bucket.apiAbuse++;
    if (category === 'streaming-media') bucket.mediaProtected++;
    if (category === 'admin-api') bucket.adminProbes++;
  }
}

function scopeSummary(state, scope, liveIps) {
  const scopes = ensureScopeStats(state);
  const bucket = scopes[scope];
  const scopedRows = Object.values(bucket.ips || {});
  const globalRows = scope === 'builder'
    ? liveIps.filter(r => r.builderRequests > 0)
    : liveIps.filter(r => r.websiteRequests > 0);
  const blockedKey = scope === 'builder' ? 'builderBlocked' : 'websiteBlocked';
  const whitelistKey = scope === 'builder' ? 'builderWhitelisted' : 'websiteWhitelisted';
  return {
    ...bucket,
    ips: undefined,
    trackedIps: scopedRows.length,
    suspiciousIps: globalRows.filter(r => (r.score || 0) >= 25).length,
    blockedIps: globalRows.filter(r => r[blockedKey] === true).length,
    whitelistedIps: globalRows.filter(r => r[whitelistKey] === true).length,
    aiClaimedEvents: bucket.aiClaimed,
  };
}

function isScopedBlocked(row, scope) {
  return scope === 'builder' ? row.builderBlocked === true : row.websiteBlocked === true;
}

function isScopedWhitelisted(row, scope) {
  return scope === 'builder' ? row.builderWhitelisted === true : row.websiteWhitelisted === true;
}

function syncLegacyScopeFlags(row) {
  row.blocked = row.websiteBlocked === true || row.builderBlocked === true;
  row.whitelisted = row.websiteWhitelisted === true || row.builderWhitelisted === true;
  if (!row.blocked) row.blockReason = '';
}

function matchesScopeFilter(rowOrEvent, scope, scopeStats) {
  if (!scope || scope === 'all') return true;
  if (rowOrEvent && rowOrEvent.scope) return rowOrEvent.scope === scope;
  const ip = rowOrEvent && rowOrEvent.ip;
  if (!ip || !scopeStats || !scopeStats[scope] || !scopeStats[scope].ips) return false;
  return Boolean(scopeStats[scope].ips[ip]);
}

function matchesAllowedScopeIp(row, scope, scopeStats) {
  switch (scope) {
    case 'website': return row.websiteRequests > 0 || Boolean(scopeStats.website.ips[row.ip]);
    case 'builder': return row.builderRequests > 0 || Boolean(scopeStats.builder.ips[row.ip]);
    default: return true;
  }
}

function ipRow(state, ip, cls, now) {
  let row = state.ips[ip];
  if (!row) {
    row = state.ips[ip] = {
      ip, country: cls.country, asn: cls.asn, botClass: cls.botClass, botLabel: cls.botLabel,
      sourceKind: sourceKindFor(cls.botClass, cls.botLabel),
      sourceLabel: sourceLabelFor(sourceKindFor(cls.botClass, cls.botLabel), cls.botLabel),
      ua: cls.ua, firstSeen: now, lastSeen: now, requests: 0, events: 0,
      searchCount: 0, lastSearchAt: 0, recentSearches: [], recentPaths: [], lastPaths: [], lastCategory: '',
      websiteBlocked: false, builderBlocked: false, websiteWhitelisted: false, builderWhitelisted: false,
      websiteRequests: 0, builderRequests: 0, websiteEvents: 0, builderEvents: 0,
      websiteSearchCount: 0, builderSearchCount: 0, websiteLastSeen: 0, builderLastSeen: 0,
      score: 0, level: 'low', blocked: false, blockReason: '', whitelisted: false,
      minute: minuteKey(now), minuteApi: 0, minuteAdmin: 0, mediaKeys: [],
    };
  }
  row.lastSeen = now;
  if (cls.country && cls.country !== 'XX') row.country = cls.country;
  if (cls.asn) row.asn = cls.asn;
  if (!Array.isArray(row.recentSearches)) row.recentSearches = [];
  if (!Array.isArray(row.recentPaths)) row.recentPaths = [];
  if (!Array.isArray(row.lastPaths)) row.lastPaths = row.recentPaths;
  row.searchCount = Number(row.searchCount) || row.recentSearches.length || 0;
  row.lastSearchAt = Number(row.lastSearchAt) || 0;
  if (cls.botClass !== 'browser') {
    row.botClass = cls.botClass;
    row.botLabel = cls.botLabel;
    row.sourceKind = sourceKindFor(cls.botClass, cls.botLabel);
    row.sourceLabel = sourceLabelFor(row.sourceKind, cls.botLabel);
  } else if (!row.sourceKind) {
    row.sourceKind = 'browser';
    row.sourceLabel = 'Browser / user';
  }
  if (cls.ua) row.ua = cls.ua;
  if (minuteKey(now) !== row.minute) {
    row.minute = minuteKey(now); row.minuteApi = 0; row.minuteAdmin = 0; row.mediaKeys = [];
    row.signalFlags = {};
    // Risk decays over time: a quiet minute halves accumulated score so a
    // one-off burst can never permanently condemn an IP.
    row.score = Math.floor((row.score || 0) / 2);
    if (row.score < 25) row.level = 'low';
  }
  if (!row.signalFlags) row.signalFlags = {};
  return row;
}

function levelFor(score) {
  if (score >= AUTO_BLOCK_SCORE) return 'critical';
  if (score >= 60) return 'high';
  if (score >= 25) return 'medium';
  return 'low';
}

async function recordEvent(env, state, log, ev) {
  state.totals.events++;
  if (ev.action === 'blocked') state.totals.blocked++;
  if (ev.action === 'challenged') state.totals.challenged++;
  if (ev.botClass === 'ai-crawler-claimed') state.totals.aiClaimed++;
  if (ev.botClass === 'scraper-tool' || ev.botClass === 'unknown-automated') state.totals.scrapers++;
  if (ev.category === 'admin-api' || ev.category === 'api') state.totals.apiAbuse++;
  if (ev.category === 'streaming-media' && ev.action !== 'allowed') state.totals.mediaProtected++;
  if (ev.category === 'admin-api' && ev.action !== 'allowed') state.totals.adminProbes++;
  log.events.push(ev);
  if (log.events.length > MAX_LOG) log.events.splice(0, log.events.length - MAX_LOG);
}


/**
 * Evaluate one request. Returns null to let the request proceed, or a
 * Response to short-circuit (403 blocked / 429 challenged).
 * `ctx` = { waitUntil } optional for background writes.
 */
export async function securityGate(request, env, url, ctx) {
  try {
    if (!env.MEDIA_BUCKET || !url.pathname.startsWith('/api/')) return null;
    const now = Date.now();
    const cls = classifyRequest(request);
    const ip = cls.ip;
    if (ip === 'unknown') return null;

    const [stateRaw, logRaw] = await Promise.all([
      readJSON(env, STATE_KEY, null),
      readJSON(env, LOG_KEY, null),
    ]);
    const state = ensureState(stateRaw);
    const log = ensureLog(logRaw);
    const row = ipRow(state, ip, cls, now);
    row.requests++;
    const category = categoryOf(url.pathname);
    const scope = scopeOf(url.pathname);
    row.lastCategory = category;
    if (scope === 'builder') { row.builderRequests = (row.builderRequests || 0) + 1; row.builderLastSeen = now; }
    else { row.websiteRequests = (row.websiteRequests || 0) + 1; row.websiteLastSeen = now; }
    recordScopedActivity(state, scope, ip, now, category, null, cls.botClass, 0);
    const safePath = url.pathname.slice(0, 200);
    row.recentPaths.unshift({ ts: now, method: (request.method || 'GET').slice(0, 10), path: safePath, category });
    if (row.recentPaths.length > MAX_RECENT_PATHS_PER_IP) row.recentPaths.length = MAX_RECENT_PATHS_PER_IP;
    row.lastPaths = row.recentPaths;
    const searchQueries = await extractSearchQueries(request, url).catch(() => []);
    if (searchQueries.length) {
      row.searchCount = (row.searchCount || 0) + searchQueries.length;
      if (scope === 'builder') row.builderSearchCount = (row.builderSearchCount || 0) + searchQueries.length;
      else row.websiteSearchCount = (row.websiteSearchCount || 0) + searchQueries.length;
      const scopesNow = ensureScopeStats(state);
      const scopedRow = scopedIpRow(scopesNow, scope, ip);
      scopedRow.searches += searchQueries.length;
      scopesNow[scope].searches += searchQueries.length;
      row.lastSearchAt = now;
      for (const q of searchQueries) {
        row.recentSearches.unshift({ q, ts: now, scope });
        if (row.recentSearches.length > MAX_RECENT_SEARCHES_PER_IP) row.recentSearches.length = MAX_RECENT_SEARCHES_PER_IP;
      }
    }
    const isApi = url.pathname.startsWith('/api/');
    const isAdminPath = url.pathname.startsWith('/api/admin/');
    if (isApi) row.minuteApi++;
    if (isAdminPath) row.minuteAdmin++;

    const sourceKind = sourceKindFor(cls.botClass, cls.botLabel);
    const baseEv = {
      ts: now, ip, country: cls.country, asn: cls.asn, ray: cls.ray,
      ua: cls.ua, botClass: cls.botClass, botLabel: cls.botLabel,
      sourceKind, sourceLabel: sourceLabelFor(sourceKind, cls.botLabel),
      botScore: cls.botScore, path: safePath,
      method: request.method, category, scope,
      searches: searchQueries,
    };

    // 1) Hard blocklist for THIS scope only. A Website block never locks the
    // administrator out of Builder, and a Builder block never stops normal
    // website listening. Whitelist for this scope wins over auto rules.
    if (isScopedBlocked(row, scope) && !isScopedWhitelisted(row, scope)) {
      const ev = { ...baseEv, level: 'critical', reason: row.blockReason || ('IP blocklisted for ' + scope + ' scope by administrator or auto-block'), action: 'blocked' };
      await recordEvent(env, state, log, ev);
      recordScopedActivity(state, scope, ip, now, category, 'blocked', cls.botClass, searchQueries.length);
      if (scope === 'builder') row.builderEvents = (row.builderEvents || 0) + 1;
      else row.websiteEvents = (row.websiteEvents || 0) + 1;
      syncLegacyScopeFlags(row);
      state.updatedAt = now;
      const writes = [writeJSON(env, STATE_KEY, state), writeJSON(env, LOG_KEY, log)];
      if (ctx && ctx.waitUntil) ctx.waitUntil(Promise.all(writes)); else await Promise.all(writes);
      return json({ error: 'blocked', message: 'Access denied.' }, 403);
    }

    // Signed-token media requests skip scoring: handleMediaGet verifies the
    // token (invalid/expired -> 403 there). Blocklisted IPs above stay blocked.
    if (url.pathname.startsWith('/api/media/') && url.searchParams.get('t')) {
      state.updatedAt = now;
      const p = writeJSON(env, STATE_KEY, state);
      if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
      return null;
    }

    // 2) Scoring — only automation/abuse signals score. Browsers stay at 0.
    // Each signal scores ONCE per minute window (flags), never per request:
    // a burst of N abusive hits in one minute is one offence, not N.
    let score = row.score || 0;
    let reason = '';
    const flag = (name, pts, why) => {
      if (!row.signalFlags[name]) { row.signalFlags[name] = true; score += pts; if (!reason) reason = why; }
    };
    if (cls.botClass === 'scraper-tool') flag('scraper', 30, 'Automated scraping tool (' + cls.botLabel + ')');
    else if (cls.botClass === 'unknown-automated') flag('unknownbot', 20, 'Unknown automated client (' + cls.botLabel + ')');
    else if (cls.botClass === 'ai-crawler-claimed') flag('aiclaim', 8, 'AI crawler claim — ' + cls.botLabel);
    if (cls.botScore !== null && cls.botScore < 30 && cls.botClass === 'browser') flag('botscore', 15, 'Very low Cloudflare bot score (' + cls.botScore + ')');
    if (!cls.ua && isApi) flag('noua', 15, 'Missing User-Agent on API request');
    if (category === 'streaming-media') {
      const k = url.pathname.slice('/api/media/'.length);
      if (row.mediaKeys.indexOf(k) < 0) row.mediaKeys.push(k);
      if (row.mediaKeys.length > BULK_MEDIA_DISTINCT_PER_MIN) flag('bulkmedia', 40, 'Bulk media access (' + row.mediaKeys.length + ' distinct objects/min)');
    }
    // Admin probing counts only UNAUTHENTICATED, non-browser admin hits.
    // A signed-in Studio (Bearer/cookie present) and ordinary browser boot
    // calls (session check) never score here.
    const hasAdminCred = !!(request.headers.get('authorization') || (request.headers.get('cookie') || '').includes('admin_session_token'));
    const isLoginFlowPath = /\/(session|login|logout|verify-credentials|verify-code)$/.test(url.pathname);
    if (isAdminPath && !hasAdminCred && !isLoginFlowPath && cls.botClass !== 'browser' && row.minuteAdmin > ADMIN_PROBE_PER_MIN) {
      flag('adminprobe', 35, 'Repeated unauthenticated admin API probing (' + row.minuteAdmin + '/min)');
    }
    if (isApi && row.minuteApi > API_HITS_PER_MIN) flag('apiflood', 30, 'API request flood (' + row.minuteApi + '/min)');
    row.score = Math.min(200, score);
    row.level = levelFor(row.score);

    const suspicious = row.score >= 25 || cls.botClass === 'scraper-tool' || cls.botClass === 'ai-crawler-claimed';
    if (!suspicious && !row.whitelisted) {
      state.updatedAt = now;
      const p = writeJSON(env, STATE_KEY, state);
      if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
      return null;
    }

    // 3) Auto-block at critical score — scoped to the surface being accessed.
    // A fresh signal must fire THIS request (`reason` set): a pre-existing
    // high score from the other scope's abuse must never newly block here.
    const scopedWhitelisted = isScopedWhitelisted(row, scope);
    const canAutoBlock = !scopedWhitelisted && cls.botClass !== 'known-search-bot' && row.score >= AUTO_BLOCK_SCORE && !!reason;
    let action = 'logged';
    if (canAutoBlock) {
      if (scope === 'builder') row.builderBlocked = true;
      else row.websiteBlocked = true;
      row.blockReason = 'Auto-blocked (' + scope + '): ' + (reason || 'repeated abuse');
      syncLegacyScopeFlags(row);
      action = 'blocked';
    } else if (row.score >= 60 && !!reason && !scopedWhitelisted && cls.botClass !== 'known-search-bot') {
      action = 'challenged';
    }
    const ev = { ...baseEv, level: row.level, reason: reason || 'Suspicious automation pattern', action };
    await recordEvent(env, state, log, ev);
    recordScopedActivity(state, scope, ip, now, category, action, cls.botClass, 0);
    if (scope === 'builder') row.builderEvents = (row.builderEvents || 0) + 1;
    else row.websiteEvents = (row.websiteEvents || 0) + 1;
    syncLegacyScopeFlags(row);
    if (Object.keys(state.ips).length > MAX_IPS) {
      const sorted = Object.entries(state.ips).sort((a, b) => (a[1].lastSeen || 0) - (b[1].lastSeen || 0));
      for (const [k] of sorted.slice(0, Object.keys(state.ips).length - MAX_IPS)) delete state.ips[k];
    }
    state.updatedAt = now;
    const writes = [writeJSON(env, STATE_KEY, state), writeJSON(env, LOG_KEY, log)];
    if (ctx && ctx.waitUntil) ctx.waitUntil(Promise.all(writes)); else await Promise.all(writes);

    if (action === 'blocked') return json({ error: 'blocked', message: 'Access denied.' }, 403);
    if (action === 'challenged') return json({ error: 'rate_limited', message: 'Too many requests. Slow down and retry shortly.' }, 429);
    return null;
  } catch (e) {
    // Security layer must never take the site down: fail open on errors.
    return null;
  }
}


/* ------------------------------------------------------- signed media tokens --- */

function tokenSecret(env) {
  const s = typeof env?.ADMIN_HMAC_SECRET === 'string' ? env.ADMIN_HMAC_SECRET.trim() : '';
  return s || 'tamil-ai-stream-admin-hmac-secret-2024';
}

async function hmacHex(data, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Issue a short-lived signed token for one media key: "<expMs>.<hmac>". */
export async function issueMediaToken(env, key) {
  const exp = Date.now() + MEDIA_TOKEN_TTL_MS;
  const sig = await hmacHex(key + '.' + exp, tokenSecret(env));
  return exp + '.' + sig;
}

export async function verifyMediaToken(env, key, token) {
  if (!token || typeof token !== 'string') return false;
  const dot = token.indexOf('.');
  if (dot < 1) return false;
  const exp = Number(token.slice(0, dot));
  const sig = token.slice(dot + 1);
  if (!Number.isFinite(exp) || exp < Date.now() || !sig) return false;
  const expected = await hmacHex(key + '.' + exp, tokenSecret(env));
  return timingSafeEqualStr(sig, expected);
}

/** POST /api/media/token { key } -> { token, expiresAt } (member/admin/guest). */
export async function handleMediaTokenPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const body = await request.json().catch(() => null);
    const key = body && typeof body.key === 'string' ? body.key.replace(/^\/+/, '').slice(0, 300) : '';
    if (!key || key.includes('..')) return json({ error: 'key is required.' }, 400);
    const token = await issueMediaToken(env, key);
    return json({ ok: true, token, expiresAt: Date.now() + MEDIA_TOKEN_TTL_MS });
  } catch (e) {
    return json({ error: e.message || 'Could not issue media token.' }, 500);
  }
}


/* ------------------------------------------------------------ admin handlers --- */

export async function handleSecurityDashboardGet(env, url) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const params = url.searchParams;
    const q = (params.get('q') || '').toLowerCase();
    const level = (params.get('level') || '').toLowerCase();
    const action = (params.get('action') || '').toLowerCase();
    const category = (params.get('category') || '').toLowerCase();
    const source = (params.get('source') || '').toLowerCase();
    const requestedScope = (params.get('scope') || 'all').toLowerCase();
    const scope = ['website', 'builder'].includes(requestedScope) ? requestedScope : 'all';
    const limit = Math.min(500, Math.max(1, Number(params.get('limit')) || 100));

    const [stateRaw, logRaw] = await Promise.all([
      readJSON(env, STATE_KEY, null),
      readJSON(env, LOG_KEY, null),
    ]);
    const state = ensureState(stateRaw);
    const log = ensureLog(logRaw);
    const now = Date.now();

    let events = log.events.slice().sort((a, b) => b.ts - a.ts);
    if (q) events = events.filter(e => (e.ip + ' ' + e.ua + ' ' + e.path + ' ' + e.botLabel + ' ' + e.sourceKind + ' ' + e.sourceLabel + ' ' + (e.searches || []).join(' ')).toLowerCase().includes(q));
    if (level) events = events.filter(e => e.level === level);
    if (action) events = events.filter(e => e.action === action);
    if (category) events = events.filter(e => e.category === category);
    if (source) events = events.filter(e => {
      const kind = e.sourceKind || sourceKindFor(e.botClass || 'browser', e.botLabel || '');
      if (source === 'ai') return e.botClass === 'ai-crawler-claimed';
      if (source === 'search') return e.botClass === 'known-search-bot';
      if (source === 'scraper') return e.botClass === 'scraper-tool' || e.botClass === 'unknown-automated';
      return kind === source || e.botClass === source;
    });
    const scopes = ensureScopeStats(state);
    if (scope !== 'all') events = events.filter(e => matchesScopeFilter(e, scope, scopes));

    const ips = Object.values(state.ips)
      .map(r => {
        const sourceKind = r.sourceKind || sourceKindFor(r.botClass || 'browser', r.botLabel || '');
        return {
          ip: r.ip, country: r.country, asn: r.asn, botClass: r.botClass, botLabel: r.botLabel,
          sourceKind, sourceLabel: r.sourceLabel || sourceLabelFor(sourceKind, r.botLabel || ''),
          ua: (r.ua || '').slice(0, 240), firstSeen: r.firstSeen, lastSeen: r.lastSeen,
          firstSeenAt: r.firstSeen ? new Date(r.firstSeen).toISOString() : '',
          lastSeenAt: r.lastSeen ? new Date(r.lastSeen).toISOString() : '',
          requests: r.requests || 0, events: r.events || 0, score: r.score || 0, level: r.level || 'low',
          searchCount: r.searchCount || 0,
          websiteSearchCount: r.websiteSearchCount || 0,
          builderSearchCount: r.builderSearchCount || 0,
          lastSearchAt: r.lastSearchAt || 0,
          lastSearchAtIso: r.lastSearchAt ? new Date(r.lastSearchAt).toISOString() : '',
          recentSearches: (r.recentSearches || []).slice(0, MAX_RECENT_SEARCHES_PER_IP),
          recentPaths: (r.recentPaths || r.lastPaths || []).slice(0, MAX_RECENT_PATHS_PER_IP),
          lastPaths: (r.lastPaths || r.recentPaths || []).slice(0, MAX_RECENT_PATHS_PER_IP),
          lastCategory: r.lastCategory || '',
          websiteRequests: r.websiteRequests || 0,
          builderRequests: r.builderRequests || 0,
          websiteEvents: r.websiteEvents || 0,
          builderEvents: r.builderEvents || 0,
          websiteLastSeen: r.websiteLastSeen || 0,
          builderLastSeen: r.builderLastSeen || 0,
          websiteBlocked: r.websiteBlocked === true,
          builderBlocked: r.builderBlocked === true,
          websiteWhitelisted: r.websiteWhitelisted === true,
          builderWhitelisted: r.builderWhitelisted === true,
          blocked: !!r.blocked, blockReason: r.blockReason || '', whitelisted: !!r.whitelisted,
          online: now - (r.lastSeen || 0) <= 5 * 60000,
        };
      })
      .filter(r => {
        if (scope !== 'all' && !matchesScopeFilter(r, scope, scopes)) return false;
        if (!source) return true;
        if (source === 'ai') return r.botClass === 'ai-crawler-claimed';
        if (source === 'search') return r.botClass === 'known-search-bot';
        if (source === 'scraper') return r.botClass === 'scraper-tool' || r.botClass === 'unknown-automated';
        return r.sourceKind === source || r.botClass === source;
      })
      .sort((a, b) => (b.score - a.score) || (b.lastSeen - a.lastSeen));

    const aiEvents = log.events.filter(e => e.botClass === 'ai-crawler-claimed').length;
    return json({
      ok: true,
      updatedAt: now,
      summary: {
        ...state.totals,
        aiClaimedEvents: aiEvents,
        suspiciousIps: ips.filter(i => i.score >= 25).length,
        blockedIps: ips.filter(i => i.blocked).length,
        whitelistedIps: ips.filter(i => i.whitelisted).length,
        website: scopeSummary(state, 'website', ips),
        builder: scopeSummary(state, 'builder', ips),
      },
      events: events.slice(0, limit),
      eventsTotal: events.length,
      ips,
      websiteIps: ips.filter(r => r.websiteRequests > 0 || matchesAllowedScopeIp(r, 'website', scopes)),
      builderIps: ips.filter(r => r.builderRequests > 0 || matchesAllowedScopeIp(r, 'builder', scopes)),
      filters: { q, level, action, category, source, scope, limit },
    });
  } catch (e) {
    return json({ error: e.message || 'Could not load security dashboard.' }, 500);
  }
}

function requestedScope(body) {
  const s = body && typeof body.scope === 'string' ? body.scope.toLowerCase() : '';
  return s === 'builder' || s === 'website' ? s : 'website';
}

async function mutateIp(env, body, mutate) {
  const ip = body && typeof body.ip === 'string' ? body.ip.trim().slice(0, 64) : '';
  if (!ip) return json({ error: 'ip is required.' }, 400);
  const scope = requestedScope(body);
  const state = ensureState(await readJSON(env, STATE_KEY, null));
  const now = Date.now();
  let row = state.ips[ip];
  if (!row) {
    row = state.ips[ip] = {
      ip, country: 'XX', asn: '', botClass: 'browser', botLabel: '', sourceKind: 'browser', sourceLabel: 'Browser / user',
      ua: '', firstSeen: now, lastSeen: now, requests: 0, events: 0,
      searchCount: 0, lastSearchAt: 0, recentSearches: [], recentPaths: [], lastPaths: [], lastCategory: '',
      websiteBlocked: false, builderBlocked: false, websiteWhitelisted: false, builderWhitelisted: false,
      websiteRequests: 0, builderRequests: 0, websiteEvents: 0, builderEvents: 0,
      websiteSearchCount: 0, builderSearchCount: 0, websiteLastSeen: 0, builderLastSeen: 0,
      score: 0, level: 'low', blocked: false, blockReason: '', whitelisted: false,
      minute: minuteKey(now), minuteApi: 0, minuteAdmin: 0, mediaKeys: [],
    };
  }
  mutate(row, scope);
  syncLegacyScopeFlags(row);
  state.updatedAt = now;
  await writeJSON(env, STATE_KEY, state);
  return json({
    ok: true, ip, scope,
    blocked: !!row.blocked, whitelisted: !!row.whitelisted,
    websiteBlocked: row.websiteBlocked === true,
    builderBlocked: row.builderBlocked === true,
    websiteWhitelisted: row.websiteWhitelisted === true,
    builderWhitelisted: row.builderWhitelisted === true,
    score: row.score || 0,
  });
}

export async function handleSecurityBlockPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const body = await request.json().catch(() => null);
    const reason = body && typeof body.reason === 'string' ? body.reason.slice(0, 200) : 'Blocked by administrator';
    return mutateIp(env, body, (row, scope) => {
      if (scope === 'builder') { row.builderBlocked = true; row.builderWhitelisted = false; }
      else { row.websiteBlocked = true; row.websiteWhitelisted = false; }
      row.blockReason = reason;
      // NOTE: do not inflate behavioural score to AUTO_BLOCK_SCORE here — the
      // scoped blocked flag alone drives enforcement for this scope only.
      row.level = 'critical';
    });
  } catch (e) { return json({ error: e.message || 'Could not block IP.' }, 500); }
}

export async function handleSecurityUnblockPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const body = await request.json().catch(() => null);
    return mutateIp(env, body, (row, scope) => {
      if (scope === 'builder') row.builderBlocked = false;
      else row.websiteBlocked = false;
      row.score = 0;
      row.level = 'low';
    });
  } catch (e) { return json({ error: e.message || 'Could not unblock IP.' }, 500); }
}

export async function handleSecurityWhitelistPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const body = await request.json().catch(() => null);
    const on = !(body && body.whitelisted === false);
    return mutateIp(env, body, (row, scope) => {
      if (scope === 'builder') { row.builderWhitelisted = on; if (on) row.builderBlocked = false; }
      else { row.websiteWhitelisted = on; if (on) row.websiteBlocked = false; }
    });
  } catch (e) { return json({ error: e.message || 'Could not update whitelist.' }, 500); }
}

export { MEDIA_TOKEN_TTL_MS };

