import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import worker from '../src/index.js';

class MemoryBucket {
  objects = new Map();

  async put(key, value, options = {}) {
    let text;
    if (typeof value === 'string') {
      text = value;
    } else if (value && typeof value.text === 'function') {
      text = await value.text();
    } else {
      text = String(value);
    }
    this.objects.set(key, { text, uploaded: new Date(), httpMetadata: options.httpMetadata || {} });
  }

  async get(key) {
    const object = this.objects.get(key);
    return object ? { text: async () => object.text, httpMetadata: object.httpMetadata } : null;
  }

  async head(key) {
    const object = this.objects.get(key);
    return object ? { key, uploaded: object.uploaded } : null;
  }

  async list({ prefix = '', limit = 1000, cursor } = {}) {
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    const offset = Number(cursor || 0);
    const objects = keys.slice(offset, offset + limit);
    const nextOffset = offset + objects.length;
    return {
      objects: objects.map((key) => ({ key, uploaded: this.objects.get(key).uploaded })),
      truncated: nextOffset < keys.length,
      cursor: nextOffset < keys.length ? String(nextOffset) : undefined,
    };
  }

  async delete(key) {
    this.objects.delete(key);
  }
}

async function setup() {
  const bucket = new MemoryBucket();
  await bucket.put('builder-draft.json', JSON.stringify({
    draft: { revision: 1, settings: {}, items: [], movies: [], upcoming: [], directors: [], customSections: [], faq: [] },
    publishedRevision: 1,
  }));
  await bucket.put('content-manifest.json', JSON.stringify({
    version: 1,
    builderRevision: 1,
    data: { songs: [], stations: [], siteSettings: {}, moviesCollections: [] },
  }));
  const env = { MEDIA_BUCKET: bucket, ADMIN_HMAC_SECRET: 'test-secret' };
  return { bucket, env };
}

async function request(env, path, method = 'GET', body, headers = {}) {
  const finalHeaders = { ...headers };
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  const response = await worker.fetch(new Request(`https://test.local${path}`, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  return { status: response.status, data: await response.json() };
}

async function mint(env, userId, password) {
  const res = await request(env, '/api/auth/session', 'POST', {
    userId,
    email: userId,
    password: password || 'password123',
  });
  assert.equal(res.status, 200, `mint failed: ${JSON.stringify(res.data)}`);
  return res.data.token;
}

function userHeaders(userId, token) {
  const headers = { 'X-User-Id': userId };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/* ─── Session minting ─────────────────────────────────────────────── */

test('a bare userId can no longer mint a server session', async () => {
  const { env } = await setup();
  const res = await request(env, '/api/auth/session', 'POST', { userId: 'victim@example.com' });
  assert.equal(res.status, 401);
  assert.equal(res.data.token, undefined);
});

test('a session is only issued for a verified password', async () => {
  const { env } = await setup();
  const ok = await request(env, '/api/auth/session', 'POST', {
    userId: 'a@example.com',
    email: 'a@example.com',
    password: 'password123',
  });
  assert.equal(ok.status, 200);
  assert.ok(ok.data.token);

  const bad = await request(env, '/api/auth/session', 'POST', {
    userId: 'a@example.com',
    email: 'a@example.com',
    password: 'wrongpass1',
  });
  assert.equal(bad.status, 401);
  assert.equal(bad.data.token, undefined);
});

test('the correct password of another account cannot claim that account id', async () => {
  const { env } = await setup();
  await mint(env, 'victim@example.com');

  // The attacker knows their own password but declares the victim's id.
  const hijack = await request(env, '/api/auth/session', 'POST', {
    userId: 'victim@example.com',
    email: 'attacker@example.com',
    password: 'password123',
  });
  assert.equal(hijack.status, 403);

  // Declaring a foreign email with the attacker's password fails too.
  const emailHijack = await request(env, '/api/auth/session', 'POST', {
    userId: 'victim@example.com',
    email: 'victim@example.com',
    password: 'attackerpass1',
  });
  assert.equal(emailHijack.status, 401);
});

test('a forged Google ID token is rejected', async () => {
  const { env } = await setup();
  const res = await request(env, '/api/auth/session', 'POST', {
    userId: 'someone',
    idToken: 'not.a.realtoken',
  });
  assert.equal(res.status, 401);
  assert.equal(res.data.token, undefined);
});

test('an admin session may mint a session for its studio id', async () => {
  const { env } = await setup();
  const login = await request(env, '/api/admin/login', 'POST', {
    username: 'admin@tamilaistream.com',
    password: 'admin@123',
  });
  assert.equal(login.status, 200);
  const res = await request(env, '/api/auth/session', 'POST', {
    userId: 'admin-verified',
    adminToken: login.data.csrf,
  });
  assert.equal(res.status, 200);
  assert.ok(res.data.token);
});

/* ─── /api/user/data ownership ────────────────────────────────────── */

test('/api/user/data refuses a spoofed X-User-Id with no session token', async () => {
  const { env } = await setup();
  const read = await request(env, '/api/user/data', 'GET', undefined, { 'X-User-Id': 'victim@example.com' });
  assert.equal(read.status, 401);

  const write = await request(env, '/api/user/data', 'POST', { data: { likedSongs: ['stolen'] } }, { 'X-User-Id': 'victim@example.com' });
  assert.equal(write.status, 401);

  const stored = await env.MEDIA_BUCKET.get('user-data/victim@example.com.json');
  assert.equal(stored, null);
});

test('a session token only unlocks the account it was minted for', async () => {
  const { env } = await setup();
  const tokenA = await mint(env, 'a@example.com');
  const tokenB = await mint(env, 'b@example.com');

  const save = await request(env, '/api/user/data', 'POST',
    { data: { likedSongs: [1, 2, 3] } },
    userHeaders('a@example.com', tokenA));
  assert.equal(save.status, 200);

  // B's token + A's declared id must not read A's data.
  const crossRead = await request(env, '/api/user/data', 'GET', undefined,
    userHeaders('a@example.com', tokenB));
  assert.equal(crossRead.status, 401);

  // B's token + A's declared id must not overwrite A's data.
  const crossWrite = await request(env, '/api/user/data', 'POST',
    { data: { likedSongs: ['evil'] } },
    userHeaders('a@example.com', tokenB));
  assert.equal(crossWrite.status, 401);

  const ownRead = await request(env, '/api/user/data', 'GET', undefined,
    userHeaders('a@example.com', tokenA));
  assert.equal(ownRead.status, 200);
  assert.deepEqual(ownRead.data.data.likedSongs, [1, 2, 3]);

  const bRead = await request(env, '/api/user/data', 'GET', undefined,
    userHeaders('b@example.com', tokenB));
  assert.equal(bRead.status, 200);
  assert.equal(bRead.data.isNew, true);

  const storedA = JSON.parse(await (await env.MEDIA_BUCKET.get('user-data/a@example.com.json')).text());
  assert.deepEqual(storedA.likedSongs, [1, 2, 3]);
});

test('partial saves never erase stored fields with null', async () => {
  const { env } = await setup();
  const token = await mint(env, 'a@example.com');
  await request(env, '/api/user/data', 'POST',
    { data: { likedSongs: [1], playlists: ['road trip'], listeningHistory: [{ id: 's1' }] } },
    userHeaders('a@example.com', token));
  await request(env, '/api/user/data', 'POST',
    { data: { likedSongs: null, playlists: null } },
    userHeaders('a@example.com', token));

  const read = await request(env, '/api/user/data', 'GET', undefined,
    userHeaders('a@example.com', token));
  assert.deepEqual(read.data.data.likedSongs, [1]);
  assert.deepEqual(read.data.data.playlists, ['road trip']);
  assert.deepEqual(read.data.data.listeningHistory, [{ id: 's1' }]);
});

/* ─── Checkout ownership ──────────────────────────────────────────── */

test('another account cannot read or change someone else order', async () => {
  const { env } = await setup();
  const tokenA = await mint(env, 'a@example.com');
  const tokenB = await mint(env, 'b@example.com');

  const created = await request(env, '/api/user/checkout', 'POST',
    { planId: '499', provider: 'upi' },
    userHeaders('a@example.com', tokenA));
  assert.equal(created.status, 200);
  const orderId = created.data.order.id;

  const cross = await request(env, `/api/user/checkout/${orderId}/contact`, 'POST',
    { fullName: 'Somebody Else' },
    userHeaders('b@example.com', tokenB));
  assert.equal(cross.status, 404);

  const crossVerify = await request(env, `/api/user/checkout/${orderId}/verify`, 'POST',
    { otp: '000000' },
    userHeaders('b@example.com', tokenB));
  assert.equal(crossVerify.status, 404);

  const order = JSON.parse(await (await env.MEDIA_BUCKET.get(`user-checkout/${orderId}`)).text());
  assert.equal(order.userId, 'a@example.com');
  assert.equal(order.status, 'created');
  assert.equal(order.contact, undefined);

  const own = await request(env, `/api/user/checkout/${orderId}/contact`, 'POST',
    { fullName: 'A User' },
    userHeaders('a@example.com', tokenA));
  assert.equal(own.status, 200);
});

/* ─── Client-side isolation rules ─────────────────────────────────── */

const authSource = await readFile(new URL('../auth.js', import.meta.url), 'utf8');
const syncSource = await readFile(new URL('../user-data-sync.js', import.meta.url), 'utf8');
const siteSource = await readFile(new URL('../public/assets/site.js', import.meta.url), 'utf8');
const playerSource = await readFile(new URL('../script.js', import.meta.url), 'utf8');

test('login no longer writes the read-only currentUserId getter', () => {
  // UserDataSync only exposes a getter, so assigning it threw inside the
  // async createSession and silently skipped storeToken / onLogin.
  assert.equal(/UserDataSync\.currentUserId\s*=/.test(authSource), false);
  assert.match(authSource, /UserDataSync\.reset\(\)/);
  // The one-shot stale-player cleanup must reach the exported object.
  assert.match(authSource, /window\.Auth\.cleanStalePlayerState\(\)/);
  assert.equal(/try \{ Auth\.cleanStalePlayerState\(\); \} catch/.test(authSource), false);
});

test('guests get a tab-scoped id and never receive a server session token', () => {
  // sessionStorage only: a localStorage guest id is shared by every tab and
  // every visitor on the browser.
  assert.match(authSource, /ssSet\(K\.GUEST_SESSION_ID/);
  assert.equal(authSource.includes('lsSet(K.GUEST_SESSION_ID'), false);

  const guestBranch = authSource.match(/if \(isGuest\) \{[\s\S]*?\} else \{/);
  assert.ok(guestBranch, 'guest session branch should exist');
  assert.match(guestBranch[0], /lsRemove\('tamilAIStream_session_token'\)/);
  assert.match(guestBranch[0], /getGuestSessionId\(\)/);

  // Guests are the only callers that never send a proof, and the server
  // refuses to mint without one.
  assert.match(authSource, /if \(!isGuest && \(sessionUser\.uid \|\| sessionUser\.email\)\)/);
  assert.match(syncSource, /return !!_serverToken\(\) && !!_getUserId\(\);/);
});

test('guest and anonymous scopes never reach the sync server', () => {
  assert.match(syncSource, /async function _flushToServer\(\) \{\s*const userId = _getUserId\(\);\s*if \(!userId \|\| !_canUseServer\(\)\) return false;/);
  assert.match(syncSource, /async function loadFromServer\(\) \{\s*const userId = _getUserId\(\);\s*if \(!userId \|\| !_canUseServer\(\)\)/);
  // null means "absent locally" and must never be pushed to the server.
  assert.match(syncSource, /if \(value !== null && value !== undefined\) payload\[field\] = value;/);
  // Logout reports whether the previous account is safe to delete locally.
  assert.match(syncSource, /return \{ flushed: flushed \};/);
  // Every personal key, including the ones page scripts write directly.
  assert.match(syncSource, /'tamilai-favorites'/);
  assert.match(syncSource, /'tamilai-nowplaying'/);
});

test('the site player reads and writes likes, last song and prefs per account', () => {
  assert.match(siteSource, /UserDataSync\.scopedKey\(key\)/);
  // The resume-after-sign-in handoff is a same-tab round trip, so it must
  // not outlive the visitor in shared localStorage.
  assert.match(siteSource, /sessionStorage\.setItem\(GATE_RESUME_KEY/);
  assert.equal(siteSource.includes('localStorage.setItem(GATE_RESUME_KEY'), false);
});

test('the last song comes back paused on every player', () => {
  assert.match(playerSource, /const wasUserPaused = saved\.userPaused === true;/);
  assert.match(playerSource, /CRITICAL FIX: NEVER auto-play on page load\/refresh\./);
  const restore = siteSource.match(/function restoreNowPlaying\(\)\{[\s\S]*?\n\}/);
  assert.ok(restore, 'restoreNowPlaying() should exist');
  assert.match(restore[0], /userPaused=true;/);
  assert.match(restore[0], /never start audio on its\s*own/);
});
