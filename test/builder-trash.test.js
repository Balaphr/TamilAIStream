import assert from 'node:assert/strict';
import test from 'node:test';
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
    const keys = [...this.objects.keys()].filter(key => key.startsWith(prefix)).sort();
    const offset = Number(cursor || 0);
    const objects = keys.slice(offset, offset + limit);
    const nextOffset = offset + objects.length;
    return {
      objects: objects.map(key => ({ key, uploaded: this.objects.get(key).uploaded })),
      truncated: nextOffset < keys.length,
      cursor: nextOffset < keys.length ? String(nextOffset) : undefined,
    };
  }

  async delete(key) {
    this.objects.delete(key);
  }
}

function song(id, name, audioKey, coverKey) {
  return {
    id,
    name,
    title: name,
    category: 'Tamil Songs',
    mediaType: 'song',
    streamUrl: `/api/media/${audioKey}`,
    audioUrl: `/api/media/${audioKey}`,
    coverUrl: coverKey ? `/api/media/${coverKey}` : '',
    thumbnail: coverKey ? `/api/media/${coverKey}` : '',
    enabled: true,
    featured: false,
    featuredRank: 1,
  };
}

async function setup(items) {
  const bucket = new MemoryBucket();
  for (const item of items) {
    for (const key of [item.audioUrl, item.coverUrl].filter(Boolean)) {
      const objectKey = decodeURIComponent(key.slice('/api/media/'.length));
      await bucket.put(objectKey, 'media');
    }
  }
  const draft = {
    revision: 1,
    settings: {},
    items,
    movies: [],
    upcoming: [],
    directors: [],
    customSections: [],
    faq: [],
  };
  await bucket.put('builder-draft.json', JSON.stringify({ draft, publishedRevision: 1 }));
  await bucket.put('content-manifest.json', JSON.stringify({
    version: 1,
    builderRevision: 1,
    data: { songs: items, stations: [], siteSettings: {}, moviesCollections: [] },
  }));
  const env = { MEDIA_BUCKET: bucket, ADMIN_HMAC_SECRET: 'test-secret' };
  const login = await request(env, '/api/admin/login', 'POST', {
    username: 'admin@tamilaistream.com',
    password: 'admin@123',
  });
  assert.equal(login.response.status, 200);
  return { bucket, env, token: login.data.csrf, draft };
}

async function request(env, path, method = 'GET', body, token) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await worker.fetch(new Request(`https://test.local${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  return { response, data: await response.json() };
}

async function readJson(bucket, key) {
  return JSON.parse(await (await bucket.get(key)).text());
}

test('soft delete, restore, and permanent delete preserve shared media and block stale drafts', async () => {
  const deletedSong = song('song-a', 'Trash Test', 'audio/shared.mp3', 'albums/unique.jpg');
  const activeSong = song('song-b', 'Still Live', 'audio/shared.mp3', 'albums/active.jpg');
  const { bucket, env, token, draft } = await setup([deletedSong, activeSong]);

  const removed = await request(env, '/api/admin/trash', 'POST', { itemId: deletedSong.id }, token);
  assert.equal(removed.response.status, 200);
  assert.equal(removed.data.removedFromLive, true);
  assert.deepEqual((await readJson(bucket, 'content-manifest.json')).data.songs.map(item => item.id), ['song-b']);
  assert.ok(await bucket.head('audio/shared.mp3'));
  assert.ok(await bucket.head('albums/unique.jpg'));

  const restored = await request(env, '/api/admin/trash/restore', 'POST', { id: removed.data.item.id }, token);
  assert.equal(restored.response.status, 200);
  assert.ok((await readJson(bucket, 'content-manifest.json')).data.songs.some(item => item.id === deletedSong.id));

  const removedAgain = await request(env, '/api/admin/trash', 'POST', { itemId: deletedSong.id }, token);
  const purged = await request(env, '/api/admin/trash/permanent-delete', 'POST', { id: removedAgain.data.item.id }, token);
  assert.equal(purged.response.status, 200);
  assert.equal(purged.data.deletedFiles, 1);
  assert.equal(purged.data.retainedSharedFiles, 1);
  assert.ok(await bucket.head('audio/shared.mp3'));
  assert.equal(await bucket.head('albums/unique.jpg'), null);

  const staleDraft = await request(env, '/api/admin/draft', 'PUT', { ...draft, revision: removedAgain.data.draft.revision }, token);
  assert.equal(staleDraft.response.status, 409);
});

test('R2 reconciliation trashes missing audio and clears missing artwork', async () => {
  const missingAudio = song('song-missing', 'Missing Audio', 'audio/missing.mp3', 'albums/missing.jpg');
  const missingCover = song('song-cover', 'Missing Cover', 'audio/cover.mp3', 'albums/cover.jpg');
  const { bucket, env, token } = await setup([missingAudio, missingCover]);
  await bucket.delete('audio/missing.mp3');
  await bucket.delete('albums/cover.jpg');

  const result = await request(env, '/api/admin/r2-reconcile', 'POST', {}, token);
  assert.equal(result.response.status, 200);
  const state = await readJson(bucket, 'builder-draft.json');
  const manifest = await readJson(bucket, 'content-manifest.json');
  assert.equal(state.draft.items.some(item => item.id === missingAudio.id), false);
  assert.equal(manifest.data.songs.some(item => item.id === missingAudio.id), false);
  assert.equal(state.draft.items.find(item => item.id === missingCover.id).coverUrl, '');
  assert.equal(manifest.data.songs.find(item => item.id === missingCover.id).thumbnail, '');

  const trash = await request(env, '/api/admin/trash', 'GET', undefined, token);
  const entry = trash.data.items.find(item => item.item.id === missingAudio.id);
  assert.equal(entry.source, 'r2-external-delete');
  assert.equal(entry.missingAudio, true);
  const restore = await request(env, '/api/admin/trash/restore', 'POST', { id: entry.id }, token);
  assert.equal(restore.response.status, 409);
});

test('R2 sync does not re-import trashed media and Delete All Permanently purges it', async () => {
  const item = song('song-only', 'Only Trash', 'audio/only.mp3', 'albums/only.jpg');
  const { bucket, env, token } = await setup([item]);
  const removed = await request(env, '/api/admin/trash', 'POST', { itemId: item.id }, token);
  const sync = await request(env, '/api/admin/r2-sync', 'POST', {}, token);
  assert.equal(sync.response.status, 200);
  assert.equal(sync.data.draft.items.some(entry => entry.id === item.id || entry.streamUrl === item.streamUrl), false);

  const purged = await request(env, '/api/admin/trash/permanent-delete', 'POST', { all: true }, token);
  assert.equal(purged.response.status, 200);
  assert.equal(purged.data.deletedItems, 1);
  assert.equal(purged.data.deletedFiles, 2);
  assert.equal(await bucket.head('audio/only.mp3'), null);
  assert.equal(await bucket.head('albums/only.jpg'), null);
  const trash = await readJson(bucket, 'builder-trash.json');
  assert.deepEqual(trash.items, []);
  assert.ok(trash.purgedIds.includes(item.id));
});
