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
  return s;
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

function ipRow(state, ip, cls, now) {
  let row = state.ips[ip];
  if (!row) {
    row = state.ips[ip] = {
      ip, country: cls.country, asn: cls.asn, botClass: cls.botClass, botLabel: cls.botLabel,
      ua: cls.ua, firstSeen: now, lastSeen: now, requests: 0, events: 0,
      score: 0, level: 'low', blocked: false, blockReason: '', whitelisted: false,
      minute: minuteKey(now), minuteApi: 0, minuteAdmin: 0, mediaKeys: [],
    };
  }
  row.lastSeen = now;
  if (cls.country && cls.country !== 'XX') row.country = cls.country;
  if (cls.asn) row.asn = cls.asn;
  if (cls.botClass !== 'browser') { row.botClass = cls.botClass; row.botLabel = cls.botLabel; }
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
    const isApi = url.pathname.startsWith('/api/');
    const isAdminPath = url.pathname.startsWith('/api/admin/');
    if (isApi) row.minuteApi++;
    if (isAdminPath) row.minuteAdmin++;

    const baseEv = {
      ts: now, ip, country: cls.country, asn: cls.asn, ray: cls.ray,
      ua: cls.ua, botClass: cls.botClass, botLabel: cls.botLabel,
      botScore: cls.botScore, path: url.pathname.slice(0, 200),
      method: request.method, category,
    };

    // 1) Hard blocklist — always enforced (whitelist wins over auto rules).
    if (row.blocked && !row.whitelisted) {
      const ev = { ...baseEv, level: 'critical', reason: row.blockReason || 'IP blocklisted by administrator or auto-block', action: 'blocked' };
      await recordEvent(env, state, log, ev);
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

    // 3) Auto-block at critical score (never for whitelist/search bots).
    const canAutoBlock = !row.whitelisted && cls.botClass !== 'known-search-bot' && row.score >= AUTO_BLOCK_SCORE;
    let action = 'logged';
    if (canAutoBlock) {
      row.blocked = true;
      row.blockReason = 'Auto-blocked: ' + (reason || 'repeated abuse');
      action = 'blocked';
    } else if (row.score >= 60 && !row.whitelisted && cls.botClass !== 'known-search-bot') {
      action = 'challenged';
    }
    const ev = { ...baseEv, level: row.level, reason: reason || 'Suspicious automation pattern', action };
    await recordEvent(env, state, log, ev);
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
    const limit = Math.min(500, Math.max(1, Number(params.get('limit')) || 100));

    const [stateRaw, logRaw] = await Promise.all([
      readJSON(env, STATE_KEY, null),
      readJSON(env, LOG_KEY, null),
    ]);
    const state = ensureState(stateRaw);
    const log = ensureLog(logRaw);
    const now = Date.now();

    let events = log.events.slice().sort((a, b) => b.ts - a.ts);
    if (q) events = events.filter(e => (e.ip + ' ' + e.ua + ' ' + e.path + ' ' + e.botLabel).toLowerCase().includes(q));
    if (level) events = events.filter(e => e.level === level);
    if (action) events = events.filter(e => e.action === action);
    if (category) events = events.filter(e => e.category === category);

    const ips = Object.values(state.ips)
      .map(r => ({
        ip: r.ip, country: r.country, asn: r.asn, botClass: r.botClass, botLabel: r.botLabel,
        ua: (r.ua || '').slice(0, 160), firstSeen: r.firstSeen, lastSeen: r.lastSeen,
        requests: r.requests || 0, events: r.events || 0, score: r.score || 0, level: r.level || 'low',
        blocked: !!r.blocked, blockReason: r.blockReason || '', whitelisted: !!r.whitelisted,
        online: now - (r.lastSeen || 0) <= 5 * 60000,
      }))
      .sort((a, b) => (b.score - a.score) || (b.lastSeen - a.lastSeen));

    const aiEvents = log.events.filter(e => e.botClass === 'ai-crawler-claimed').length;
    return json({
      ok: true,
      updatedAt: now,
      summary: { ...state.totals, aiClaimedEvents: aiEvents, suspiciousIps: ips.filter(i => i.score >= 25).length, blockedIps: ips.filter(i => i.blocked).length, whitelistedIps: ips.filter(i => i.whitelisted).length },
      events: events.slice(0, limit),
      eventsTotal: events.length,
      ips,
      filters: { q, level, action, category, limit },
    });
  } catch (e) {
    return json({ error: e.message || 'Could not load security dashboard.' }, 500);
  }
}

async function mutateIp(env, body, mutate) {
  const ip = body && typeof body.ip === 'string' ? body.ip.trim().slice(0, 64) : '';
  if (!ip) return json({ error: 'ip is required.' }, 400);
  const state = ensureState(await readJSON(env, STATE_KEY, null));
  const now = Date.now();
  let row = state.ips[ip];
  if (!row) {
    row = state.ips[ip] = { ip, country: 'XX', asn: '', botClass: 'browser', botLabel: '', ua: '', firstSeen: now, lastSeen: now, requests: 0, events: 0, score: 0, level: 'low', blocked: false, blockReason: '', whitelisted: false, minute: minuteKey(now), minuteApi: 0, minuteAdmin: 0, mediaKeys: [] };
  }
  mutate(row);
  state.updatedAt = now;
  await writeJSON(env, STATE_KEY, state);
  return json({ ok: true, ip, blocked: !!row.blocked, whitelisted: !!row.whitelisted, score: row.score || 0 });
}

export async function handleSecurityBlockPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const body = await request.json().catch(() => null);
    const reason = body && typeof body.reason === 'string' ? body.reason.slice(0, 200) : 'Blocked by administrator';
    return mutateIp(env, body, (row) => { row.blocked = true; row.whitelisted = false; row.blockReason = reason; row.score = Math.max(row.score || 0, AUTO_BLOCK_SCORE); row.level = 'critical'; });
  } catch (e) { return json({ error: e.message || 'Could not block IP.' }, 500); }
}

export async function handleSecurityUnblockPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const body = await request.json().catch(() => null);
    return mutateIp(env, body, (row) => { row.blocked = false; row.blockReason = ''; row.score = 0; row.level = 'low'; });
  } catch (e) { return json({ error: e.message || 'Could not unblock IP.' }, 500); }
}

export async function handleSecurityWhitelistPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const body = await request.json().catch(() => null);
    const on = !(body && body.whitelisted === false);
    return mutateIp(env, body, (row) => { row.whitelisted = on; if (on) row.blocked = false; });
  } catch (e) { return json({ error: e.message || 'Could not update whitelist.' }, 500); }
}

export { MEDIA_TOKEN_TTL_MS };

