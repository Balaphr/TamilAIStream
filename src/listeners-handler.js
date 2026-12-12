/* ============================================================================
   Listener analytics — real event ingestion, presence and admin dashboards.

   Storage (three small R2 JSON objects so the live board never has to read
   the raw event log):

     listeners/live.json   presence map — only sessions seen in the last few
                           minutes. Polled by the Studio every few seconds.
     listeners/state.json  aggregates + the dedupe index + a short "recent"
                           ring used for the activity feed.
     listeners/log.json    the original event records (capped), used by the
                           history table and its date/user/song/session filters.

   Every event carries a client-generated unique id (`eid`). The server keeps
   a bounded index of ids it has already applied, so a retried batch after a
   network drop, a double click, or a page refresh can never be counted twice.
   Session ids live in sessionStorage on the client, so reloading the page
   continues the same session instead of starting a duplicate.
   ========================================================================== */

const LIVE_KEY = 'listeners/live.json';
const STATE_KEY = 'listeners/state.json';
const LOG_KEY = 'listeners/log.json';

const ONLINE_WINDOW_MS = 90 * 1000;      // heartbeat is 15s; 6 missed = offline
const PRESENCE_TTL_MS = 15 * 60 * 1000;  // drop presence rows after 15 minutes idle
const EVENT_ID_TTL_MS = 7 * 86400000;    // remember event ids for a week
const MAX_EVENT_IDS = 8000;
const MAX_EVENTS = 5000;
const MAX_SESSIONS = 2000;
const MAX_IDENTITIES = 1500;
const MAX_RECENT = 60;
const MAX_TOP_PER_USER = 30;
const HISTORY_DAYS = 90;
const MAX_BATCH = 100;
const MAX_DELTA_MS = 120000;             // one progress tick can never exceed 2 min

const EVENT_TYPES = new Set([
  'session_start', 'session_end', 'presence',
  'play_start', 'play_progress', 'play_end',
  'search', 'login', 'logout', 'register',
]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'CDN-Cache-Control': 'no-store',
      'Surrogate-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': '*',
    },
  });
}

async function readJSON(env, key, fallback) {
  try {
    const object = await env.MEDIA_BUCKET.get(key);
    return object ? JSON.parse(await object.text()) : fallback;
  } catch (e) {
    return fallback;
  }
}

async function writeJSON(env, key, data) {
  await env.MEDIA_BUCKET.put(key, JSON.stringify(data), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
  });
}

const str = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
/* Number(null) is 0 and Number('') is 0, so an absent query parameter must be
   rejected before coercion - otherwise "limit" silently collapses to the
   minimum and every dashboard page shows a single row. */
const clamp = (value, min, max, fallback = 0) => {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const dayKey = (ts) => new Date(ts).toISOString().slice(0, 10);
const identityOf = (ev) => (ev.kind === 'member' && ev.uid ? ev.uid : null);
const guestOf = (ev) => (ev.kind === 'member' ? null : ev.vid);

/* ------------------------------------------------- session ownership -----
   Strict isolation: every session id is bound to exactly ONE owner for the
   life of that session row — either a member uid or a guest vid, never both.
   The first event seen for a sid fixes the binding. Any later event on the
   same sid that claims a different identity (stale queue after logout, a
   second account in the same tab, a forged/mixed batch) is re-attributed to
   the bound owner, so activity can NEVER be credited to the wrong account.
   A genuine sign-in/sign-out arrives on a NEW sid from the client (it
   rotates on identity change), so rebinding is never needed here. */
function bindSessionIdentity(state, ev) {
  const existing = state.sessions[ev.sid];
  if (!existing) {
    // First sight of this session: lock in its owner.
    if (ev.kind === 'member') {
      ev.vid = ev.vid || '';
    } else if (!ev.vid) {
      // Guests must always carry a vid. Derive a stable one from the sid so
      // a vid-less guest still gets their own isolated row — never a shared
      // or admin row.
      ev.vid = 'g_' + ev.sid.replace(/[^a-zA-Z0-9]/g, '').slice(0, 24);
    }
    return ev;
  }
  if (existing.kind === 'member') {
    // Session belongs to a member: everything on it stays that member's,
    // even if a stale guest event arrives on the same sid.
    ev.kind = 'member';
    ev.uid = existing.uid;
    ev.name = ev.name || existing.name || '';
    ev.email = ev.email || existing.email || '';
    ev.avatar = ev.avatar || existing.avatar || '';
    ev.vid = existing.vid || ev.vid || '';
  } else {
    // Session belongs to a guest: it can never become a member mid-flight.
    // Strip any claimed member identity from the event.
    ev.kind = 'guest';
    ev.uid = null;
    ev.name = '';
    ev.email = '';
    ev.avatar = '';
    ev.vid = existing.vid || ev.vid || ('g_' + ev.sid.replace(/[^a-zA-Z0-9]/g, '').slice(0, 24));
  }
  return ev;
}

/* ---------------------------------------------------------------- state --- */

function emptyState() {
  return {
    totals: { events: 0, plays: 0, listensMs: 0, searches: 0, sessions: 0, memberSessions: 0, guestSessions: 0 },
    songs: {},
    searches: {},
    recentSearches: [],
    byDate: {},
    members: {},
    guests: {},
    sessions: {},
    recent: [],
    eventIds: {},
    updatedAt: Date.now(),
  };
}

function emptyLive() {
  return { presence: {}, updatedAt: Date.now() };
}

function emptyLog() {
  return { events: [], updatedAt: Date.now() };
}

function ensureState(raw) {
  const state = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : emptyState();
  state.totals = { ...emptyState().totals, ...(state.totals || {}) };
  state.songs = state.songs || {};
  state.searches = state.searches || {};
  state.recentSearches = Array.isArray(state.recentSearches) ? state.recentSearches : [];
  state.byDate = state.byDate || {};
  state.members = state.members || {};
  state.guests = state.guests || {};
  state.sessions = state.sessions || {};
  state.recent = Array.isArray(state.recent) ? state.recent : [];
  state.eventIds = state.eventIds && typeof state.eventIds === 'object' ? state.eventIds : {};
  return state;
}

function ensureLive(raw) {
  const live = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : emptyLive();
  live.presence = live.presence && typeof live.presence === 'object' ? live.presence : {};
  return live;
}

function ensureLog(raw) {
  const log = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : emptyLog();
  log.events = Array.isArray(log.events) ? log.events : [];
  return log;
}

/* ---------------------------------------------------------- validation --- */

function normaliseEvent(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const type = str(raw.type, 40);
  if (!EVENT_TYPES.has(type)) return null;

  const eid = str(raw.eid, 64);
  const sid = str(raw.sid, 64);
  if (!eid || !sid) return null;

  let ts = Number(raw.ts);
  if (!Number.isFinite(ts) || ts > now + 60000 || ts < now - 7 * 86400000) ts = now;

  const kind = raw.kind === 'member' ? 'member' : 'guest';
  const uid = kind === 'member' ? str(raw.uid, 254) : null;
  if (kind === 'member' && !uid) return null;

  const ev = {
    eid, type, ts, sid, kind,
    vid: str(raw.vid, 64),
    uid,
    name: kind === 'member' ? str(raw.name, 80) : '',
    email: kind === 'member' ? str(raw.email, 160) : '',
    avatar: kind === 'member' ? str(raw.avatar, 400) : '',
    page: str(raw.page, 120),
    contentId: str(raw.contentId, 160),
    title: str(raw.title, 160),
    mediaType: raw.mediaType === 'song' ? 'song' : raw.mediaType === 'radio' ? 'radio' : '',
    query: str(raw.query, 120),
    reason: str(raw.reason, 40),
    deltaMs: Math.round(clamp(raw.deltaMs, 0, MAX_DELTA_MS, 0)),
    results: Math.round(clamp(raw.results, 0, 100000, 0)),
    durationMs: Math.round(clamp(raw.durationMs, 0, 86400000, 0)),
    referrer: str(raw.referrer, 300),
    device: str(raw.device, 20),
  };
  if (!ev.vid) ev.vid = '';
  return ev;
}

/* -------------------------------------------------------- bookkeeping ---- */

function touchIdentity(map, id, ev, now) {
  if (!id) return null;
  let row = map[id];
  if (!row) {
    row = map[id] = {
      id,
      name: ev.name || '',
      email: ev.email || '',
      avatar: ev.avatar || '',
      firstSeen: ev.ts,
      lastSeen: ev.ts,
      sessions: [],
      plays: 0,
      songPlays: 0,
      fmPlays: 0,
      listensMs: 0,
      songMs: 0,
      fmMs: 0,
      searches: 0,
      recentSearches: [],
      top: {},
      lastContentId: '',
      lastContentTitle: '',
      lastMediaType: '',
      lastContentAt: 0,
      logins: 0,
      lastLoginAt: 0,
      lastLogoutAt: 0,
    };
  }
  if (ev.name && !row.name) row.name = ev.name;
  if (ev.email && !row.email) row.email = ev.email;
  if (ev.avatar && !row.avatar) row.avatar = ev.avatar;
  if (ev.ts > row.lastSeen) row.lastSeen = ev.ts;
  return row;
}

function touchTop(row, ev) {
  if (!row || !ev.contentId) return;
  let entry = row.top[ev.contentId];
  if (!entry) {
    if (Object.keys(row.top).length >= MAX_TOP_PER_USER) {
      let weakest = null;
      for (const [key, value] of Object.entries(row.top)) {
        if (!weakest || value.listensMs < row.top[weakest].listensMs) weakest = key;
      }
      if (weakest) delete row.top[weakest];
    }
    entry = row.top[ev.contentId] = { title: ev.title, mediaType: ev.mediaType, plays: 0, listensMs: 0 };
  }
  if (ev.title) entry.title = ev.title;
  if (ev.mediaType) entry.mediaType = ev.mediaType;
  return entry;
}

function addListen(state, ev, amount) {
  if (!amount) return;
  const day = dayKey(ev.ts);
  const bucket = state.byDate[day] || (state.byDate[day] = { plays: 0, listensMs: 0, searches: 0, sessions: {}, members: {}, guests: {} });
  bucket.listensMs += amount;
  state.totals.listensMs += amount;

  const session = state.sessions[ev.sid];
  if (session) session.listensMs += amount;

  const memberId = identityOf(ev);
  const guestId = guestOf(ev);
  const member = memberId ? touchIdentity(state.members, memberId, ev, ev.ts) : null;
  const guest = guestId ? touchIdentity(state.guests, guestId, ev, ev.ts) : null;
  const target = ev.mediaType === 'song' ? 'songMs' : 'fmMs';
  if (member) { member.listensMs += amount; member[target] += amount; touchTop(member, ev); member.top[ev.contentId] && (member.top[ev.contentId].listensMs += amount); }
  if (guest) { guest.listensMs += amount; guest[target] += amount; touchTop(guest, ev); guest.top[ev.contentId] && (guest.top[ev.contentId].listensMs += amount); }

  if (ev.contentId) {
    const song = state.songs[ev.contentId] || (state.songs[ev.contentId] = {
      title: ev.title || '', mediaType: ev.mediaType || '', artist: '', plays: 0, listensMs: 0, listeners: {},
    });
    if (ev.title) song.title = ev.title;
    if (ev.mediaType) song.mediaType = ev.mediaType;
    song.listensMs += amount;
    const listenerKey = memberId || guestId;
    if (listenerKey) song.listeners[listenerKey] = true;
  }
}

function recordPlay(state, ev) {
  const day = dayKey(ev.ts);
  const bucket = state.byDate[day] || (state.byDate[day] = { plays: 0, listensMs: 0, searches: 0, sessions: {}, members: {}, guests: {} });
  bucket.plays++;
  state.totals.plays++;

  const session = state.sessions[ev.sid];
  if (session) {
    session.plays++;
    session.contentId = ev.contentId;
    session.contentTitle = ev.title;
    session.mediaType = ev.mediaType;
  }

  const memberId = identityOf(ev);
  const guestId = guestOf(ev);
  const member = memberId ? touchIdentity(state.members, memberId, ev, ev.ts) : null;
  const guest = guestId ? touchIdentity(state.guests, guestId, ev, ev.ts) : null;
  const counter = ev.mediaType === 'song' ? 'songPlays' : 'fmPlays';
  for (const row of [member, guest]) {
    if (!row) continue;
    row.plays++;
    row[counter]++;
    row.lastContentId = ev.contentId;
    row.lastContentTitle = ev.title;
    row.lastMediaType = ev.mediaType;
    row.lastContentAt = ev.ts;
    const entry = touchTop(row, ev);
    if (entry) entry.plays++;
  }

  if (ev.contentId) {
    const song = state.songs[ev.contentId] || (state.songs[ev.contentId] = {
      title: ev.title || '', mediaType: ev.mediaType || '', artist: '', plays: 0, listensMs: 0, listeners: {},
    });
    if (ev.title) song.title = ev.title;
    if (ev.mediaType) song.mediaType = ev.mediaType;
    song.plays++;
    const listenerKey = memberId || guestId;
    if (listenerKey) song.listeners[listenerKey] = true;
  }
}

function recordSearch(state, ev) {
  const q = ev.query.toLowerCase();
  if (!q) return;
  const day = dayKey(ev.ts);
  const bucket = state.byDate[day] || (state.byDate[day] = { plays: 0, listensMs: 0, searches: 0, sessions: {}, members: {}, guests: {} });
  bucket.searches++;
  state.totals.searches++;
  state.searches[q] = (state.searches[q] || 0) + 1;

  const session = state.sessions[ev.sid];
  if (session) session.searches++;

  const memberId = identityOf(ev);
  const guestId = guestOf(ev);
  const member = memberId ? touchIdentity(state.members, memberId, ev, ev.ts) : null;
  const guest = guestId ? touchIdentity(state.guests, guestId, ev, ev.ts) : null;
  for (const row of [member, guest]) {
    if (!row) continue;
    row.searches++;
    row.recentSearches.unshift({ q: ev.query, at: ev.ts });
    if (row.recentSearches.length > 10) row.recentSearches.length = 10;
  }

  const label = member ? (member.name || member.email || 'Member') : `Guest ${ev.vid.slice(0, 6)}`;
  state.recentSearches.unshift({ q: ev.query, at: ev.ts, by: label, kind: ev.kind });
  if (state.recentSearches.length > 50) state.recentSearches.length = 50;
}

function ensureSession(state, ev, live) {
  let session = state.sessions[ev.sid];
  if (!session) {
    session = state.sessions[ev.sid] = {
      sid: ev.sid,
      vid: ev.vid,
      kind: ev.kind,
      uid: ev.uid,
      name: ev.name || '',
      start: ev.ts,
      lastSeen: ev.ts,
      end: 0,
      page: ev.page,
      plays: 0,
      listensMs: 0,
      searches: 0,
      contentId: '',
      contentTitle: '',
      mediaType: '',
      device: ev.device,
      referrer: ev.referrer,
    };
    state.totals.sessions++;
    if (ev.kind === 'member') state.totals.memberSessions++;
    else state.totals.guestSessions++;
    const day = dayKey(ev.ts);
    const bucket = state.byDate[day] || (state.byDate[day] = { plays: 0, listensMs: 0, searches: 0, sessions: {}, members: {}, guests: {} });
    bucket.sessions[ev.sid] = true;
    const memberId = identityOf(ev);
    const guestId = guestOf(ev);
    if (memberId) {
      const row = touchIdentity(state.members, memberId, ev, ev.ts);
      if (row && row.sessions.indexOf(ev.sid) < 0) { row.sessions.unshift(ev.sid); if (row.sessions.length > 50) row.sessions.length = 50; }
      bucket.members[memberId] = true;
    }
    if (guestId) {
      const row = touchIdentity(state.guests, guestId, ev, ev.ts);
      if (row && row.sessions.indexOf(ev.sid) < 0) { row.sessions.unshift(ev.sid); if (row.sessions.length > 50) row.sessions.length = 50; }
      bucket.guests[guestId] = true;
    }
  }
  /* Session ownership is immutable: kind/uid/vid were fixed when the session
     row was created (bindSessionIdentity guarantees ev already matches them).
     Never rewrite them from a later event on the same sid. */
  if (ev.ts > session.lastSeen) session.lastSeen = ev.ts;
  if (ev.page) session.page = ev.page;
  if (ev.name && !session.name) session.name = ev.name;

  let presence = live.presence[ev.sid];
  if (!presence) {
    presence = live.presence[ev.sid] = {
      sid: ev.sid, vid: ev.vid, kind: ev.kind, uid: ev.uid || null,
      name: ev.name || '', email: ev.email || '', avatar: ev.avatar || '',
      page: ev.page || '', contentId: '', contentTitle: '', mediaType: '',
      playing: false, startedAt: session.start, lastSeen: ev.ts,
      listenedMs: 0, plays: session.plays, searches: session.searches,
    };
  }
  if (ev.type === 'logout') {
    /* They just signed out of this browser, so the session stops being a
       registered listener straight away instead of staying "online" for the
       next 90 seconds on the strength of an old heartbeat. */
    presence.kind = 'guest';
    presence.uid = null;
    presence.name = '';
    presence.email = '';
    presence.avatar = '';
  } else if (ev.kind === 'member' && ev.uid) {
    presence.kind = 'member';
    presence.uid = ev.uid;
    if (ev.name) presence.name = ev.name;
    if (ev.email) presence.email = ev.email;
    if (ev.avatar) presence.avatar = ev.avatar;
  } else if (ev.kind !== 'member' && presence.uid) {
    /* Any guest event on a session that was signed in means the visitor has
       left the account (or the logout event was lost). */
    presence.kind = 'guest';
    presence.uid = null;
    presence.name = '';
    presence.email = '';
    presence.avatar = '';
  }
  if (ev.ts > presence.lastSeen) presence.lastSeen = ev.ts;
  presence.startedAt = session.start;
  presence.plays = session.plays;
  presence.searches = session.searches;
  presence.listenedMs = session.listensMs;
  if (ev.page) presence.page = ev.page;
  return { session, presence };
}

function feedEntry(ev, name) {
  const text =
    ev.type === 'search' ? ev.query :
    ev.type === 'play_start' ? ev.title :
    ev.type === 'login' ? 'signed in' :
    ev.type === 'logout' ? 'signed out' :
    ev.type === 'register' ? 'created an account' :
    ev.type === 'session_start' ? 'opened the website' :
    ev.type === 'play_end' ? (ev.title ? `stopped ${ev.title}` : 'stopped listening') : '';
  if (!text) return null;
  return { type: ev.type, ts: ev.ts, sid: ev.sid, kind: ev.kind, name, text, contentId: ev.contentId };
}

/* ------------------------------------------------------------ ingestion --- */

async function handleListenersEventPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const body = await request.json();
    const incoming = body && Array.isArray(body.events) ? body.events : null;
    if (!incoming || incoming.length === 0) return json({ error: 'No events.' }, 400);
    if (incoming.length > MAX_BATCH) return json({ error: `Batch too large (max ${MAX_BATCH}).` }, 400);

    const now = Date.now();
    const [stateRaw, liveRaw, logRaw] = await Promise.all([
      readJSON(env, STATE_KEY, null),
      readJSON(env, LIVE_KEY, null),
      readJSON(env, LOG_KEY, null),
    ]);
    const state = ensureState(stateRaw);
    const live = ensureLive(liveRaw);
    const log = ensureLog(logRaw);

    let accepted = 0;
    let duplicates = 0;

    for (const raw of incoming) {
      let ev = normaliseEvent(raw, now);
      if (!ev) continue;
      /* Enforce session ownership BEFORE anything is credited: a guest
         session can never write to a member row (or the reverse), no matter
         what identity the client put on this event. */
      ev = bindSessionIdentity(state, ev);
      if (state.eventIds[ev.eid]) { duplicates++; continue; }
      state.eventIds[ev.eid] = now;
      accepted++;
      state.totals.events++;

      const { session, presence } = ensureSession(state, ev, live);

      if (ev.type === 'session_start') {
        if (!presence.startedAt) presence.startedAt = ev.ts;
        if (ev.referrer && !session.referrer) session.referrer = ev.referrer;
        if (ev.device) session.device = ev.device;
      } else if (ev.type === 'session_end') {
        session.end = Math.max(session.end, ev.ts);
        if (ev.durationMs && session.start) session.end = session.start + ev.durationMs;
        presence.playing = false;
        presence.contentId = '';
        presence.contentTitle = '';
      } else if (ev.type === 'presence') {
        presence.page = ev.page || presence.page;
        presence.contentId = ev.contentId;
        presence.contentTitle = ev.title;
        presence.mediaType = ev.mediaType;
        presence.playing = !!ev.contentId;
        session.contentId = ev.contentId;
        session.contentTitle = ev.title;
        session.mediaType = ev.mediaType;
      } else if (ev.type === 'play_start') {
        recordPlay(state, ev);
        presence.contentId = ev.contentId;
        presence.contentTitle = ev.title;
        presence.mediaType = ev.mediaType;
        presence.playing = true;
      } else if (ev.type === 'play_progress' || ev.type === 'play_end') {
        addListen(state, ev, ev.deltaMs);
        if (ev.type === 'play_end') {
          presence.playing = false;
          if (presence.contentId === ev.contentId) { presence.contentId = ''; presence.contentTitle = ''; presence.mediaType = ''; }
        }
      } else if (ev.type === 'search') {
        recordSearch(state, ev);
      } else if (ev.type === 'login' || ev.type === 'register') {
        const memberId = identityOf(ev);
        const row = memberId ? touchIdentity(state.members, memberId, ev, ev.ts) : null;
        if (row) { row.logins++; row.lastLoginAt = ev.ts; }
      } else if (ev.type === 'logout') {
        const memberId = identityOf(ev);
        const row = memberId ? state.members[memberId] : null;
        if (row) row.lastLogoutAt = ev.ts;
        presence.playing = false;
      }

      const name = ev.kind === 'member' ? (ev.name || ev.email || 'Member') : `Guest ${ev.vid.slice(0, 6)}`;
      const entry = feedEntry(ev, name);
      if (entry) { state.recent.unshift(entry); if (state.recent.length > MAX_RECENT) state.recent.length = MAX_RECENT; }

      log.events.push({
        eid: ev.eid, type: ev.type, ts: ev.ts, sid: ev.sid, kind: ev.kind,
        vid: ev.vid, uid: ev.uid, name: ev.name, page: ev.page,
        contentId: ev.contentId, title: ev.title, mediaType: ev.mediaType,
        query: ev.query, deltaMs: ev.deltaMs, reason: ev.reason,
      });
    }

    prune(state, live, log, now);

    state.updatedAt = now;
    live.updatedAt = now;
    log.updatedAt = now;

    await Promise.all([
      writeJSON(env, STATE_KEY, state),
      writeJSON(env, LIVE_KEY, live),
      writeJSON(env, LOG_KEY, log),
    ]);

    return json({ ok: true, accepted, duplicates });
  } catch (error) {
    return json({ error: error.message || 'Could not record events.' }, 500);
  }
}

function prune(state, live, log, now) {
  for (const [eid, ts] of Object.entries(state.eventIds)) {
    if (now - ts > EVENT_ID_TTL_MS) delete state.eventIds[eid];
  }
  const ids = Object.keys(state.eventIds);
  if (ids.length > MAX_EVENT_IDS) {
    const drop = ids.slice(0, ids.length - MAX_EVENT_IDS);
    for (const eid of drop) delete state.eventIds[eid];
  }

  if (log.events.length > MAX_EVENTS) log.events.splice(0, log.events.length - MAX_EVENTS);

  for (const [sid, row] of Object.entries(live.presence)) {
    if (now - row.lastSeen > PRESENCE_TTL_MS) delete live.presence[sid];
  }
  const online = Object.entries(live.presence).sort((a, b) => b[1].lastSeen - a[1].lastSeen);
  if (online.length > MAX_SESSIONS) {
    for (const [sid] of online.slice(MAX_SESSIONS)) delete live.presence[sid];
  }

  trimMap(state.sessions, 'lastSeen', MAX_SESSIONS);
  trimMap(state.members, 'lastSeen', MAX_IDENTITIES);
  trimMap(state.guests, 'lastSeen', MAX_IDENTITIES);

  const cutoff = dayKey(now - HISTORY_DAYS * 86400000);
  for (const day of Object.keys(state.byDate)) if (day < cutoff) delete state.byDate[day];
}

function trimMap(map, field, max) {
  const keys = Object.keys(map);
  if (keys.length <= max) return;
  keys.sort((a, b) => (Number(map[b][field]) || 0) - (Number(map[a][field]) || 0));
  for (const key of keys.slice(max)) delete map[key];
}

/* --------------------------------------------------------------- reads --- */

function presenceRow(row, now) {
  const sessionMs = Math.max(0, (row.lastSeen || now) - (row.startedAt || row.lastSeen || now));
  return {
    sid: row.sid,
    kind: row.kind,
    uid: row.uid || null,
    vid: row.vid || '',
    name: row.kind === 'member' ? (row.name || 'Listener') : `Guest ${String(row.vid || '').slice(0, 6)}`,
    email: row.kind === 'member' ? (row.email || '') : '',
    avatar: row.kind === 'member' ? (row.avatar || '') : '',
    page: row.page || '',
    contentId: row.contentId || '',
    contentTitle: row.contentTitle || '',
    mediaType: row.mediaType || '',
    playing: !!row.playing,
    online: now - row.lastSeen <= ONLINE_WINDOW_MS,
    startedAt: row.startedAt || row.lastSeen,
    lastSeen: row.lastSeen,
    sessionMs,
    listenedMs: row.listenedMs || 0,
    plays: row.plays || 0,
    searches: row.searches || 0,
  };
}

async function handleListenersLiveGet(env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const now = Date.now();
    const [liveRaw, stateRaw] = await Promise.all([
      readJSON(env, LIVE_KEY, null),
      readJSON(env, STATE_KEY, null),
    ]);
    const live = ensureLive(liveRaw);
    const state = ensureState(stateRaw);

    const rows = Object.values(live.presence)
      .filter(row => now - row.lastSeen <= PRESENCE_TTL_MS)
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map(row => presenceRow(row, now));

    const members = rows.filter(row => row.kind === 'member');
    const guests = rows.filter(row => row.kind !== 'member');
    const playing = rows.filter(row => row.playing);

    const feed = state.recent
      .slice(0, 40)
      .map(entry => ({
        type: entry.type,
        at: entry.ts,
        sid: entry.sid,
        kind: entry.kind,
        name: entry.name,
        text: entry.text,
        contentId: entry.contentId,
        online: live.presence[entry.sid] ? now - live.presence[entry.sid].lastSeen <= ONLINE_WINDOW_MS : false,
      }));

    return json({
      updatedAt: now,
      counts: {
        online: rows.length,
        membersOnline: members.length,
        guestsOnline: guests.length,
        playing: playing.length,
        playingSongs: playing.filter(row => row.mediaType === 'song').length,
        playingFm: playing.filter(row => row.mediaType === 'radio').length,
        sessionsToday: Object.keys(state.byDate[dayKey(now)]?.sessions || {}).length,
      },
      members,
      guests,
      feed,
    });
  } catch (error) {
    return json({ error: error.message || 'Could not load live listeners.' }, 500);
  }
}

function parseTimeParam(value, fallback) {
  if (!value) return fallback;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && asNumber > 1e11) return asNumber;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : '');

/* Lightweight numbers for the Overview cards — state + presence only, so the
   Studio never has to parse the raw event log just to show a count. */
async function handleListenersSummaryGet(env) {
  const now = Date.now();
  const [stateRaw, liveRaw] = await Promise.all([
    readJSON(env, STATE_KEY, null),
    readJSON(env, LIVE_KEY, null),
  ]);
  const state = ensureState(stateRaw);
  const live = ensureLive(liveRaw);
  const onlineRows = Object.values(live.presence).filter(row => now - row.lastSeen <= ONLINE_WINDOW_MS);
  const members = Object.values(state.members);
  const guests = Object.values(state.guests);
  const today = state.byDate[dayKey(now)] || {};

  let memberMs = 0, guestMs = 0, memberPlays = 0, guestPlays = 0;
  for (const row of members) { memberMs += row.listensMs || 0; memberPlays += row.plays || 0; }
  for (const row of guests) { guestMs += row.listensMs || 0; guestPlays += row.plays || 0; }

  return {
    registeredUsers: members.length,
    knownGuests: guests.length,
    online: onlineRows.length,
    activeMembers: onlineRows.filter(row => row.kind === 'member').length,
    activeGuests: onlineRows.filter(row => row.kind !== 'member').length,
    playing: onlineRows.filter(row => row.playing).length,
    memberSeconds: Math.round(memberMs / 1000),
    guestSeconds: Math.round(guestMs / 1000),
    memberPlays,
    guestPlays,
    secondsToday: Math.round((today.listensMs || 0) / 1000),
    playsToday: today.plays || 0,
    searchesToday: today.searches || 0,
    sessionsToday: Object.keys(today.sessions || {}).length,
    totalListensMs: state.totals.listensMs,
    totalSeconds: Math.round(state.totals.listensMs / 1000),
    totalPlays: state.totals.plays,
    totalSearches: state.totals.searches,
    totalSessions: state.totals.sessions,
    updatedAt: now,
    subsActive: (await loadSubscriptionPlans(env)).active,
  };
}

/* Subscription records live at user-subscription/<uid>.json. They are only
   needed for the "paid subscriptions" card and the PLAN column, so the result
   is memoised for five minutes instead of being re-read on every poll. */
let subscriptionCache = { at: 0, plans: {}, active: 0 };

async function loadSubscriptionPlans(env) {
  const now = Date.now();
  if (now - subscriptionCache.at < 5 * 60 * 1000) return subscriptionCache;
  const plans = {};
  let active = 0;
  try {
    const listed = await env.MEDIA_BUCKET.list({ prefix: 'user-subscription/', limit: 200 });
    const keys = (listed && listed.objects ? listed.objects : []).map(object => object.key).slice(0, 100);
    const records = await Promise.all(keys.map(async key => {
      try {
        const object = await env.MEDIA_BUCKET.get(key);
        return object ? JSON.parse(await object.text()) : null;
      } catch (e) {
        return null;
      }
    }));
    for (const record of records) {
      if (!record || !record.userId) continue;
      if (record.status && record.status !== 'active') continue;
      active++;
      plans[record.userId] = record.planTitle || record.planId || 'active';
    }
  } catch (e) {
    /* no subscription records yet */
  }
  subscriptionCache = { at: now, plans, active };
  return subscriptionCache;
}

function identityDetail(row, now, onlineSet) {
  const top = Object.entries(row.top || {})
    .map(([id, entry]) => ({ contentId: id, ...entry }))
    .sort((a, b) => b.listensMs - a.listensMs || b.plays - a.plays)
    .slice(0, 10);
  return {
    id: row.id,
    name: row.name || '',
    email: row.email || '',
    avatar: row.avatar || '',
    firstSeen: row.firstSeen,
    lastSeen: row.lastSeen,
    /* "Online" has to come from the live presence rows, not from how recently
       the identity itself was touched: a member who signed out a second ago
       was seen a second ago but is no longer listening. */
    online: onlineSet ? onlineSet.has(String(row.id)) : now - row.lastSeen <= ONLINE_WINDOW_MS,
    sessions: (row.sessions || []).length,
    sessionIds: (row.sessions || []).slice(0, 20),
    plays: row.plays || 0,
    songPlays: row.songPlays || 0,
    fmPlays: row.fmPlays || 0,
    listensMs: row.listensMs || 0,
    songMs: row.songMs || 0,
    fmMs: row.fmMs || 0,
    searches: row.searches || 0,
    recentSearches: (row.recentSearches || []).slice(0, 10),
    top,
    lastContentId: row.lastContentId || '',
    lastContentTitle: row.lastContentTitle || '',
    lastMediaType: row.lastMediaType || '',
    lastContentAt: row.lastContentAt || 0,
    logins: row.logins || 0,
    lastLoginAt: row.lastLoginAt || 0,
    lastLogoutAt: row.lastLogoutAt || 0,
  };
}

async function handleListenersDashboardGet(env, url) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const params = new URL(url).searchParams;
    const now = Date.now();
    const from = parseTimeParam(params.get('from'), now - 30 * 86400000);
    const to = parseTimeParam(params.get('to'), now);
    const uid = str(params.get('uid'), 254);
    const vid = str(params.get('vid'), 64);
    const contentId = str(params.get('contentId'), 160);
    const sid = str(params.get('sid'), 64);
    const type = str(params.get('type'), 40);
    const query = str(params.get('q'), 120).toLowerCase();
    const limit = Math.round(clamp(params.get('limit'), 1, 500, 100));

    const [stateRaw, liveRaw, logRaw, subs] = await Promise.all([
      readJSON(env, STATE_KEY, null),
      readJSON(env, LIVE_KEY, null),
      readJSON(env, LOG_KEY, null),
      loadSubscriptionPlans(env),
    ]);
    const state = ensureState(stateRaw);
    const live = ensureLive(liveRaw);
    const log = ensureLog(logRaw);

    const onlineIds = new Set(
      Object.values(live.presence)
        .filter(row => now - row.lastSeen <= ONLINE_WINDOW_MS)
        .map(row => row.sid)
    );

    /* Who is actually signed in / browsing right now, per identity. */
    const onlineMemberIds = new Set();
    const onlineGuestIds = new Set();
    for (const row of Object.values(live.presence)) {
      if (now - row.lastSeen > ONLINE_WINDOW_MS) continue;
      if (row.kind === 'member' && row.uid) onlineMemberIds.add(String(row.uid));
      else if (row.vid) onlineGuestIds.add(String(row.vid));
    }

    const decorate = (row, onlineSet) => {
      const detail = identityDetail(row, now, onlineSet);
      return {
        ...detail,
        plan: subs.plans[row.id] || '',
        seconds: Math.round(detail.listensMs / 1000),
        songSeconds: Math.round(detail.songMs / 1000),
        fmSeconds: Math.round(detail.fmMs / 1000),
        avatarUrl: detail.avatar,
        active: detail.online,
        lastPlayedName: detail.lastContentTitle,
        lastPlayedAt: iso(detail.lastContentAt),
        lastSeenAt: iso(detail.lastSeen),
        lastLoginAt: iso(detail.lastLoginAt),
        loggedOutAt: detail.lastLogoutAt ? iso(detail.lastLogoutAt) : null,
      };
    };

    const members = Object.values(state.members)
      .map(row => decorate(row, onlineMemberIds))
      .sort((a, b) => b.lastSeen - a.lastSeen);

    const guests = Object.values(state.guests)
      .map(row => decorate(row, onlineGuestIds))
      .sort((a, b) => b.lastSeen - a.lastSeen);

    const sessions = Object.values(state.sessions)
      .map(row => ({
        ...row,
        online: onlineIds.has(row.sid),
        durationMs: Math.max(0, (row.end || row.lastSeen) - row.start),
        seconds: Math.round(Math.max(0, (row.end || row.lastSeen) - row.start) / 1000),
      }))
      .sort((a, b) => b.lastSeen - a.lastSeen);

    const topItems = Object.entries(state.songs)
      .map(([id, entry]) => ({
        contentId: id,
        name: entry.title || id,
        mediaType: entry.mediaType || 'song',
        plays: entry.plays || 0,
        listensMs: entry.listensMs || 0,
        seconds: Math.round((entry.listensMs || 0) / 1000),
        listeners: Object.keys(entry.listeners || {}).length,
        lastAtMs: sessions.reduce((max, session) => (session.contentId === id && session.lastSeen > max ? session.lastSeen : max), 0),
      }))
      .sort((a, b) => b.plays - a.plays || b.listensMs - a.listensMs)
      .slice(0, 25)
      .map(item => ({ ...item, lastAt: iso(item.lastAtMs) }));

    const history = log.events
      .filter(ev => ev.ts >= from && ev.ts <= to)
      .filter(ev => !sid || ev.sid === sid)
      .filter(ev => !uid || ev.uid === uid)
      .filter(ev => !vid || ev.vid === vid)
      .filter(ev => !contentId || ev.contentId === contentId)
      .filter(ev => !type || ev.type === type)
      .filter(ev => !query || String(ev.query || '').toLowerCase().includes(query) || String(ev.title || '').toLowerCase().includes(query))
      .sort((a, b) => b.ts - a.ts);

    const days = [];
    for (let offset = 20; offset >= 0; offset--) {
      const day = dayKey(now - offset * 86400000);
      const bucket = state.byDate[day];
      const listensMs = bucket ? bucket.listensMs || 0 : 0;
      days.push({
        date: day,
        plays: bucket ? bucket.plays || 0 : 0,
        listensMs,
        seconds: Math.round(listensMs / 1000),
        searches: bucket ? bucket.searches || 0 : 0,
        sessions: bucket ? Object.keys(bucket.sessions || {}).length : 0,
      });
    }

    const todayKey = dayKey(now);
    const today = state.byDate[todayKey] || { plays: 0, listensMs: 0, searches: 0 };

    const searches = Object.entries(state.searches)
      .map(([q, count]) => ({ q, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 30);

    return json({
      updatedAt: now,
      filters: { from, to, uid, vid, contentId, sid, type, query, limit },
      summary: {
        totalEvents: state.totals.events,
        totalPlays: state.totals.plays,
        totalListensMs: state.totals.listensMs,
        totalSeconds: Math.round(state.totals.listensMs / 1000),
        totalSearches: state.totals.searches,
        totalSessions: state.totals.sessions,
        registeredUsers: members.length,
        knownGuests: guests.length,
        online: onlineIds.size,
        onlineMembers: members.filter(row => row.online).length,
        onlineGuests: guests.filter(row => row.online).length,
        playing: Object.values(live.presence).filter(row => row.playing && now - row.lastSeen <= ONLINE_WINDOW_MS).length,
        playsToday: today.plays,
        listensMsToday: today.listensMs,
        secondsToday: Math.round((today.listensMs || 0) / 1000),
        searchesToday: today.searches,
        sessionsToday: Object.keys(today.sessions || {}).length,
        memberSeconds: Math.round(members.reduce((sum, row) => sum + row.listensMs, 0) / 1000),
        guestSeconds: Math.round(guests.reduce((sum, row) => sum + row.listensMs, 0) / 1000),
        memberPlays: members.reduce((sum, row) => sum + row.plays, 0),
        guestPlays: guests.reduce((sum, row) => sum + row.plays, 0),
        activeMembers: members.filter(row => row.online).length,
        activeGuests: guests.filter(row => row.online).length,
        subsActive: subs.active,
      },
      users: members,
      members,
      guests,
      sessions,
      topItems,
      searches,
      recentSearches: state.recentSearches.slice(0, 30),
      days,
      history: history.slice(0, limit),
      historyTotal: history.length,
      feed: state.recent.slice(0, 40),
    });
  } catch (error) {
    return json({ error: error.message || 'Could not load listener dashboard.' }, 500);
  }
}

export {
  handleListenersEventPost,
  handleListenersLiveGet,
  handleListenersDashboardGet,
  handleListenersSummaryGet,
};
