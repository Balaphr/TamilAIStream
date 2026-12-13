/* ============================================================================
   Guest listening limit — server-authoritative enforcement.

   A guest may listen cumulatively for 30s, sees the login popup, may
   "Continue as Guest" for another 30s, sees it again, may continue for a
   final 30s, and at the third popup login becomes mandatory: the record is
   flagged `blocked` and stays blocked across refreshes, tab closes and
   revisits (same guest identity). Successful login clears the record.

   This module is the source of truth — the client timer only mirrors it.
   Listening time is accumulated from client-reported deltas that are
   sanity-capped per report, so a tampered client cannot inflate (or
   trivially hide) elapsed listening beyond the caps.

   Storage: R2 `guest-access/<vid>.json`
   ============================================================================ */

const GUEST_WINDOW_MS = 30 * 1000;      // each guest window
const GUEST_MAX_POPUPS = 3;             // 3rd popup => mandatory login
const MAX_PROGRESS_MS_PER_REPORT = 15000;
const RECORD_TTL_MS = 30 * 86400000;    // keep records 30 days

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': '*',
    },
  });
}

const cleanId = (v) => (typeof v === 'string' ? v.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64) : '');

async function readRecord(env, vid) {
  try {
    const obj = await env.MEDIA_BUCKET.get('guest-access/' + vid + '.json');
    if (!obj) return null;
    const rec = JSON.parse(await obj.text());
    if (!rec || typeof rec !== 'object') return null;
    if (Date.now() - (Number(rec.updatedAt) || 0) > RECORD_TTL_MS) return null;
    return rec;
  } catch { return null; }
}

async function writeRecord(env, rec) {
  rec.updatedAt = Date.now();
  await env.MEDIA_BUCKET.put('guest-access/' + rec.vid + '.json', JSON.stringify(rec), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
  });
}

function publicView(rec) {
  const blocked = !!rec.blocked && !rec.converted;
  const playedMs = rec.playedMs || 0;
  return {
    ok: true,
    vid: rec.vid,
    stage: rec.stage,                    // popups already shown (0..3)
    blocked,                             // mandatory login reached
    playedMs,                            // cumulative guest listening
    windowMs: GUEST_WINDOW_MS,
    // A blocked guest has no time left. Otherwise an exact multiple of the
    // window (0s, 30s, 60s...) means a whole fresh window just opened.
    remainingMs: blocked ? 0 : Math.max(0, GUEST_WINDOW_MS - (playedMs % GUEST_WINDOW_MS)),
    converted: !!rec.converted,
    attempts: rec.attempts || 0,         // "Continue as Guest" dismissals
    blockedAt: rec.blockedAt || 0,
  };
}

function stageFor(playedMs) {
  // stage = popups that SHOULD have been shown by now (capped at max).
  return Math.min(GUEST_MAX_POPUPS, Math.floor((playedMs || 0) / GUEST_WINDOW_MS));
}

export async function handleGuestStatusGet(request, env, url) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const vid = cleanId(url.searchParams.get('vid') || '');
    if (!vid) return json({ error: 'vid is required.' }, 400);
    const rec = await readRecord(env, vid);
    if (!rec) {
      return json({ ok: true, vid, stage: 0, blocked: false, playedMs: 0, windowMs: GUEST_WINDOW_MS, remainingMs: GUEST_WINDOW_MS, converted: false, attempts: 0, blockedAt: 0 });
    }
    return json(publicView(rec));
  } catch (e) {
    return json({ error: e.message || 'Could not load guest status.' }, 500);
  }
}

export async function handleGuestTrackPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage is not configured.' }, 500);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') return json({ error: 'Invalid body.' }, 400);

    const vid = cleanId(body.vid || '');
    if (!vid) return json({ error: 'vid is required.' }, 400);
    const action = typeof body.action === 'string' ? body.action : 'progress';
    const now = Date.now();

    let rec = await readRecord(env, vid);
    if (!rec) {
      rec = { vid, stage: 0, playedMs: 0, blocked: false, converted: false, attempts: 0, firstSeen: now, updatedAt: now };
    }

    if (action === 'login') {
      // Successful login removes the restriction permanently for this vid.
      rec.converted = true;
      rec.blocked = false;
      rec.blockedAt = 0;
      rec.playedMs = 0;
      rec.stage = 0;
      rec.attempts = 0;
      await writeRecord(env, rec);
      return json(publicView(rec));
    }

    if (rec.converted) return json(publicView(rec));

    // The block is sticky: only the 'login' action above may clear it.
    // Recording it here keeps the timestamp stable across repeat reports.
    const markBlocked = () => {
      if (!rec.blocked) {
        rec.blocked = true;
        rec.blockedAt = now;
      }
    };

    if (action === 'progress') {
      let delta = Number(body.deltaMs);
      if (!Number.isFinite(delta) || delta < 0) delta = 0;
      delta = Math.min(MAX_PROGRESS_MS_PER_REPORT, Math.round(delta));
      rec.playedMs = (rec.playedMs || 0) + delta;
      const shouldStage = stageFor(rec.playedMs);
      if (shouldStage > rec.stage) rec.stage = shouldStage;
      if (rec.playedMs >= GUEST_WINDOW_MS * GUEST_MAX_POPUPS) markBlocked();
      await writeRecord(env, rec);
      return json(publicView(rec));
    }

    if (action === 'popup') {
      // A popup boundary was reached on the client — record it server-side.
      const shouldStage = Math.max(rec.stage || 0, stageFor(rec.playedMs || 0));
      rec.stage = Math.min(GUEST_MAX_POPUPS, shouldStage);
      if (rec.stage >= GUEST_MAX_POPUPS) markBlocked();
      await writeRecord(env, rec);
      return json(publicView(rec));
    }

    if (action === 'cancel') {
      // Guest chose "Continue as Guest" on the current popup. Stage is driven
      // by cumulative listening time (see stageFor), NOT by dismissals — a
      // cancel only re-affirms the current popup was shown, so the stage can
      // never run ahead of actual played time. Blocked only at the final
      // threshold (90s cumulative), which the 'popup' action records.
      const shouldStage = Math.max(rec.stage || 0, stageFor(rec.playedMs || 0));
      rec.stage = Math.min(GUEST_MAX_POPUPS, shouldStage);
      rec.attempts = (rec.attempts || 0) + 1;
      if (rec.playedMs >= GUEST_WINDOW_MS * GUEST_MAX_POPUPS) markBlocked();
      await writeRecord(env, rec);
      return json(publicView(rec));
    }

    return json({ error: 'Unknown action.' }, 400);
  } catch (e) {
    return json({ error: e.message || 'Could not update guest access.' }, 500);
  }
}

/* Used by the media route: returns true when this guest vid is blocked. */
export async function isGuestBlocked(env, vid) {
  const clean = cleanId(vid || '');
  if (!clean || !env.MEDIA_BUCKET) return false;
  const rec = await readRecord(env, clean);
  return !!(rec && rec.blocked && !rec.converted);
}

export { GUEST_WINDOW_MS, GUEST_MAX_POPUPS };

