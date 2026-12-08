import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import worker from '../src/index.js';

class MemoryBucket {
  objects = new Map();

  async put(key, value, options = {}) {
    const text = typeof value === 'string' ? value : await value.text();
    this.objects.set(key, { text, httpMetadata: options.httpMetadata || {} });
  }

  async get(key) {
    const object = this.objects.get(key);
    return object ? { text: async () => object.text, httpMetadata: object.httpMetadata } : null;
  }

  async delete(key) {
    this.objects.delete(key);
  }
}

async function setup() {
  const bucket = new MemoryBucket();
  await bucket.put('builder-draft.json', JSON.stringify({ draft: { revision: 1, settings: {}, items: [] }, publishedRevision: 1 }));
  await bucket.put('content-manifest.json', JSON.stringify({ version: 1, builderRevision: 1, data: { songs: [], stations: [], siteSettings: {}, moviesCollections: [] } }));
  const env = { MEDIA_BUCKET: bucket, ADMIN_HMAC_SECRET: 'test-secret' };
  const login = await request(env, '/api/admin/login', 'POST', {
    username: 'admin@tamilaistream.com',
    password: 'admin@123',
  });
  assert.equal(login.response.status, 200);
  return { bucket, env, token: login.data.csrf };
}

async function request(env, path, method = 'GET', body, token, headers = {}) {
  const all = { ...headers };
  if (body !== undefined) all['Content-Type'] = 'application/json';
  if (token) all.Authorization = `Bearer ${token}`;
  const response = await worker.fetch(new Request(`https://test.local${path}`, {
    method,
    headers: all,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  return { response, data: await response.json() };
}

/* ---------- INR currency symbol ---------- */

async function paySymbolFor(settings) {
  const source = await readFile(new URL('../public/assets/site.js', import.meta.url), 'utf8');
  const start = source.indexOf('const RUPEE=');
  const fnStart = source.indexOf('function paySymbol(){');
  assert.ok(start >= 0 && fnStart > start, 'paySymbol helper should exist in site.js');
  const fnEnd = source.indexOf('\n}', fnStart) + 2;
  assert.ok(fnEnd > fnStart, 'paySymbol helper should be a complete function');
  const sandbox = { site: { settings } };
  vm.runInNewContext(`${source.slice(start, fnEnd)}\nglobalThis.__paySymbol = paySymbol;`, sandbox);
  return sandbox.__paySymbol();
}

test('pricing repairs the shipped mojibake back to the rupee sign', async () => {
  // UTF-8 bytes of U+20B9 decoded as CP1252: a-circumflex + U+201A + superscript 1.
  const mojibake = String.fromCharCode(0xE2, 0x201A, 0xB9);
  const latin1 = String.fromCharCode(0xE2, 0xB9);
  assert.equal(mojibake, 'â‚¹');
  assert.equal(await paySymbolFor({ paySymbol: mojibake }), '₹');
  assert.equal(await paySymbolFor({ paySymbol: latin1 }), '₹');
});

test('pricing renders the rupee sign when the symbol is missing', async () => {
  assert.equal(await paySymbolFor({}), '₹');
  assert.equal(await paySymbolFor({ paySymbol: '   ' }), '₹');
  assert.equal(await paySymbolFor({ paySymbol: undefined }), '₹');
});

test('an INR site always shows ₹ even when a wrong symbol was saved', async () => {
  assert.equal(await paySymbolFor({ paySymbol: 'Rs', payCurrency: 'INR' }), '₹');
  assert.equal(await paySymbolFor({ paySymbol: 'INR', payCurrency: 'inr' }), '₹');
});

test('a non-INR site keeps its own currency symbol', async () => {
  assert.equal(await paySymbolFor({ paySymbol: '$', payCurrency: 'USD' }), '$');
  assert.equal(await paySymbolFor({ paySymbol: '€', payCurrency: 'EUR' }), '€');
});

test('the builder seed stores the rupee sign, not mojibake', async () => {
  const seed = await readFile(new URL('../src/builder-seed.js', import.meta.url), 'utf8');
  const match = seed.match(/"paySymbol":"([^"]*)"/);
  assert.ok(match, 'seed should define paySymbol');
  assert.equal(match[1], '₹');
  assert.equal(match[1].codePointAt(0), 0x20b9);
});

/* ---------- Admin-only plan activation (backend enforced) ---------- */

test('activating a plan without an admin session is refused by the server', async () => {
  const { env } = await setup();

  const anonymous = await request(env, '/api/admin/subscription/activate', 'POST', { planId: '499' });
  assert.equal(anonymous.response.status, 401);

  const forged = await request(env, '/api/admin/subscription/activate', 'POST', { planId: '499' }, 'not-a-real-token');
  assert.equal(forged.response.status, 401);
});

test('the admin activates the ₹499 plan with no payment and the server records it', async () => {
  const { bucket, env, token } = await setup();

  const activated = await request(env, '/api/admin/subscription/activate', 'POST', { planId: '499' }, token);
  assert.equal(activated.response.status, 200);
  assert.equal(activated.data.success, true);
  assert.equal(activated.data.planId, '499');
  assert.ok(activated.data.activatedAt);

  const stored = JSON.parse(await (await bucket.get('admin-subscription.json')).text());
  assert.equal(stored.planId, '499');
  assert.ok(stored.activatedAt);

  const status = await request(env, '/api/admin/subscription', 'GET', undefined, token);
  assert.equal(status.response.status, 200);
  assert.equal(status.data.admin, true);
  assert.equal(status.data.planId, '499');
});

test('the admin status endpoint reports no plan to visitors without a session', async () => {
  const { env, token } = await setup();
  await request(env, '/api/admin/subscription/activate', 'POST', { planId: '499' }, token);

  const anonymous = await request(env, '/api/admin/subscription', 'GET');
  assert.equal(anonymous.response.status, 200);
  assert.equal(anonymous.data.admin, false);
  assert.equal(anonymous.data.planId, null);

  const forged = await request(env, '/api/admin/subscription', 'GET', undefined, 'forged-token');
  assert.equal(forged.response.status, 200);
  assert.equal(forged.data.admin, false);
});

test('only known plans can be activated, so arbitrary ids are rejected', async () => {
  const { env, token } = await setup();

  for (const planId of ['free', '999', '../../etc', '']) {
    const rejected = await request(env, '/api/admin/subscription/activate', 'POST', { planId }, token);
    assert.equal(rejected.response.status, 400, `planId ${JSON.stringify(planId)} should be rejected`);
  }

  const starter = await request(env, '/api/admin/subscription/activate', 'POST', { planId: '99' }, token);
  assert.equal(starter.response.status, 200);
  assert.equal(starter.data.planId, '99');
});

test('a later activation replaces the recorded plan', async () => {
  const { env, token } = await setup();
  await request(env, '/api/admin/subscription/activate', 'POST', { planId: '99' }, token);
  await request(env, '/api/admin/subscription/activate', 'POST', { planId: '499' }, token);

  const status = await request(env, '/api/admin/subscription', 'GET', undefined, token);
  assert.equal(status.data.planId, '499');
});
