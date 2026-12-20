import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import worker from '../src/index.js';

const VID = 'g_test_guest_1';

class MemoryBucket {
  objects = new Map();

  async put(key, value, options = {}) {
    const text = typeof value === 'string' ? value : await value.text();
    this.objects.set(key, { text, size: Buffer.byteLength(text), httpMetadata: options.httpMetadata || {} });
  }

  async get(key, opts = {}) {
    const o = this.objects.get(key);
    if (!o) return null;
    const slice = opts.range
      ? o.text.slice(opts.range.offset, opts.range.offset + opts.range.length)
      : o.text;
    return {
      text: async () => slice,
      body: new Blob([slice]).stream(),
      size: o.size,
      etag: 'etag-' + key,
      httpEtag: '"etag-' + key + '"',
      httpMetadata: o.httpMetadata,
      writeHttpMetadata(headers) {
        if (o.httpMetadata && o.httpMetadata.contentType) headers.set('Content-Type', o.httpMetadata.contentType);
      },
    };
  }

  async head(key) {
    return this.get(key);
  }

  async delete(key) {
    this.objects.delete(key);
  }
}

async function setup() {
  const bucket = new MemoryBucket();
  await bucket.put('songs/sample.mp3', 'fake-mp3-bytes', { httpMetadata: { contentType: 'audio/mpeg' } });
  const env = { MEDIA_BUCKET: bucket, ADMIN_HMAC_SECRET: 'test-secret' };
  return { bucket, env };
}

async function request(env, path, method = 'GET', body, headers = {}) {
  // A real browser always sends a User-Agent; without one the security gate
  // classifies the client as unknown automation and refuses audio, which is
  // the correct behaviour and not what this suite is here to test.
  const all = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', ...headers };
  if (body !== undefined) all['Content-Type'] = 'application/json';
  const response = await worker.fetch(new Request(`https://test.local${path}`, {
    method,
    headers: all,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  const text = await response.text();
  const type = response.headers.get('Content-Type') || '';
  const data = type.includes('json') ? JSON.parse(text) : text;
  return { response, data };
}

// The server caps a single progress report, so 90s is reported in chunks.
async function playMs(env, totalMs) {
  let left = totalMs;
  while (left > 0) {
    const chunk = Math.min(15000, left);
    await track(env, 'progress', chunk);
    left -= chunk;
  }
}

async function track(env, action, deltaMs) {
  const payload = { vid: VID, action };
  if (typeof deltaMs === 'number') payload.deltaMs = deltaMs;
  const { response, data } = await request(env, '/api/guest/track', 'POST', payload);
  assert.equal(response.status, 200, `${action} should be accepted`);
  return data;
}

async function status(env) {
  const { response, data } = await request(env, `/api/guest/status?vid=${VID}`);
  assert.equal(response.status, 200);
  return data;
}

/* ---------- server-authoritative 30s / 60s / 90s progression ---------- */

test('a fresh guest has the full 30s window and is not blocked', async () => {
  const { env } = await setup();
  const s = await status(env);
  assert.equal(s.stage, 0);
  assert.equal(s.blocked, false);
  assert.equal(s.playedMs, 0);
  assert.equal(s.remainingMs, 30000);
  assert.equal(s.attempts, 0);
  assert.equal(s.blockedAt, 0);
});

test('listening advances the stage at 30s and 60s without blocking', async () => {
  const { env } = await setup();

  await playMs(env, 30000);
  let s = await status(env);
  assert.equal(s.stage, 1, 'first popup at 30s');
  assert.equal(s.blocked, false);
  assert.equal(s.remainingMs, 30000, 'an exact multiple opens a fresh window');

  await playMs(env, 30000);
  s = await status(env);
  assert.equal(s.stage, 2, 'second popup at 60s');
  assert.equal(s.blocked, false);
  assert.equal(s.playedMs, 60000);
});

test('the third popup at 90s blocks the guest and reports no time left', async () => {
  const { env } = await setup();

  await playMs(env, 90000);
  await track(env, 'popup');
  const s = await status(env);

  assert.equal(s.playedMs, 90000);
  assert.equal(s.stage, 3);
  assert.equal(s.blocked, true);
  assert.equal(s.remainingMs, 0, 'a blocked guest has no remaining time');
  assert.ok(s.blockedAt > 0, 'the moment of blocking is recorded');
});

test('the block is sticky across refresh, cancel and further progress', async () => {
  const { env } = await setup();
  await playMs(env, 90000);
  assert.equal((await status(env)).blocked, true);

  // Simulates a refresh (status re-read), a "Continue as Guest" tap and a
  // tampered client reporting more progress — none of them may unblock.
  await track(env, 'cancel');
  await track(env, 'progress', 0);
  await track(env, 'popup');

  const s = await status(env);
  assert.equal(s.blocked, true, 'only login may clear the block');
  assert.equal(s.stage, 3);
  assert.equal(s.attempts, 1, 'each "Continue as Guest" is counted');
});

test('a blocked guest cannot stream audio, but a member can', async () => {
  const { env } = await setup();
  await playMs(env, 90000);

  const blocked = await request(env, `/api/media/songs/sample.mp3?vid=${VID}`);
  assert.equal(blocked.response.status, 403);
  assert.equal(blocked.data.blocked, true);
  assert.equal(blocked.data.error, 'login_required');

  // Members are exempt via X-User-Id — the block never leaks onto accounts.
  const member = await request(env, `/api/media/songs/sample.mp3?vid=${VID}`, 'GET', undefined, { 'x-user-id': 'user_123' });
  assert.notEqual(member.response.status, 403);

  // An unblocked guest still streams normally.
  const { env: other } = await setup();
  const guest = await request(other, '/api/media/songs/sample.mp3?vid=other_guest');
  assert.notEqual(guest.response.status, 403);
});

test('login clears the restriction permanently for that guest id', async () => {
  const { env } = await setup();
  await playMs(env, 90000);
  assert.equal((await status(env)).blocked, true);

  const afterLogin = await track(env, 'login');
  assert.equal(afterLogin.converted, true);
  assert.equal(afterLogin.blocked, false);
  assert.equal(afterLogin.playedMs, 0);
  assert.equal(afterLogin.stage, 0);
  assert.equal(afterLogin.attempts, 0);
  assert.equal(afterLogin.blockedAt, 0);

  // A converted record can never be re-blocked by later guest reports.
  await playMs(env, 90000);
  await track(env, 'popup');
  const s = await status(env);
  assert.equal(s.converted, true);
  assert.equal(s.blocked, false);
  assert.equal(s.playedMs, 0);
});

/* ---------- the client must not regress into a popup loop ---------- */

test('the legacy competing login modal is gone from script.js', async () => {
  const scriptSource = await readFile(new URL('../script.js', import.meta.url), 'utf8');
  assert.equal(scriptSource.includes('playbackLoginModal'), false);
  assert.equal(scriptSource.includes('_PlaybackLoginPrompt'), false);
  assert.equal(scriptSource.includes('Sign in with Email'), false);
  // The init hook that re-armed it on every page load must be gone too.
  assert.equal(/_PlaybackLoginPrompt\.init\(\)/.test(scriptSource), false);
});

test('script.js resumes the exact song and position after login', async () => {
  const scriptSource = await readFile(new URL('../script.js', import.meta.url), 'utf8');
  assert.match(scriptSource, /function resumeAfterGateLogin\(\)/);
  assert.match(scriptSource, /window\.addEventListener\('tamilai:gate-resume'/);
  assert.match(scriptSource, /localStorage\.removeItem\('tamilai-gate-resume'\)/);
  assert.match(scriptSource, /resumeAfterGateLogin\(\);\s*\n\s*\n\s*\/\/ Initialize audio settings/s);
  // A plain refresh must still never autoplay.
  assert.match(scriptSource, /NEVER auto-play on page load\/refresh/);
});

test('access-control.js persists the gate pause and recovers from bfcache', async () => {
  const accessSource = await readFile(new URL('../access-control.js', import.meta.url), 'utf8');
  assert.match(accessSource, /GATE_RESUME_KEY = 'tamilai-gate-resume'/);
  assert.match(accessSource, /scope: 'ac'/);
  assert.match(accessSource, /function saveGateResume\(/);
  assert.match(accessSource, /function clearGateResume\(/);
  assert.match(accessSource, /addEventListener\('pageshow', handlePageShow\)/);
  // Returning from Sign In while still signed out must not re-fire the popup.
  assert.match(accessSource, /tamilai_guest_signin_pending/);
  // The mandatory fallback must be non-dismissible too.
  assert.match(accessSource, /_showBuiltinPopup\('login_required', null, true\)/);
  // 90s reached locally still blocks even when the server has not answered.
  assert.match(accessSource, /localStage >= 3/);
  // Never latch behind a mandatory screen that is already up.
  assert.match(accessSource, /UpgradePopup\.isVisible\(\)\) return;/);
});

test('upgrade-popup.js offers one non-dismissible sign-in path', async () => {
  const popupSource = await readFile(new URL('../upgrade-popup.js', import.meta.url), 'utf8');
  // Single-click guard: a second click while navigating must be ignored.
  assert.match(popupSource, /if \(_navigating\) return;/);
  assert.match(popupSource, /_navigating = true;/);
  // The redirect keeps the full URL so login returns to the same page/state.
  assert.match(popupSource, /window\.location\.search \+ window\.location\.hash/);
  assert.match(popupSource, /tamilai_guest_signin_pending/);
  // Mandatory screen: no close button, no "Continue as Guest".
  assert.match(popupSource, /\(_mandatory \? '' :\s*\n\s*'<button class="ac-popup-close"/);
  assert.match(popupSource, /\(_mandatory \? '' :\s*\n\s*'<button class="ac-popup-btn ac-popup-btn-guest"/);
  assert.match(popupSource, /function showMandatoryLogin\(\)/);
  assert.match(popupSource, /\{ mandatory: true \}/);
  assert.match(popupSource, /title = 'Sign In to Continue'/);
});

test('the website gate tags media and clears its resume marker on logout', async () => {
  const siteSource = await readFile(new URL('../public/assets/site.js', import.meta.url), 'utf8');
  assert.match(siteSource, /function guestMediaUrl\(url\)/);
  assert.match(siteSource, /const mediaUrl=guestMediaUrl\(item\.streamUrl\)/);
  assert.match(siteSource, /clearGateResume\(\);gatePausedItemId=null;/);
  // The mandatory screen must be reached from the server view as well as the local stage.
  assert.match(siteSource, /guestLastShownStage>=3/);
});

test('a malformed redirect can no longer bounce login back to the home page', async () => {
  const authSource = await readFile(new URL('../auth.js', import.meta.url), 'utf8');
  const start = authSource.indexOf('function getRedirect()');
  assert.ok(start >= 0, 'getRedirect() should exist');
  const end = authSource.indexOf('\n    }', start);
  const fn = authSource.slice(start, end);
  // The second decode is best-effort: a stray '%' must keep the once-decoded
  // target instead of throwing the whole lookup away.
  assert.match(fn, /try \{ decoded = decodeURIComponent\(decoded\)/);
  assert.equal(/if \(r && decodeURIComponent\(r\)\.trim\(\)\)/.test(fn), false);
  const loginSource = await readFile(new URL('../login.js', import.meta.url), 'utf8');
  assert.match(loginSource, /URLSearchParams\(window\.location\.search\)\.get\('redirect'\)/);
  assert.match(loginSource, /DOM\.loginEmail\.focus\(\)/);
});
