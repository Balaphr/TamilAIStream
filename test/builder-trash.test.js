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

test('Own Storage credentials are encrypted and uploads verify public playback', async () => {
  const { bucket, env, token } = await setup([]);
  const apiKey = 'own-storage-test-key-1234';
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers || {});
    calls.push({ url, method: init.method || 'GET', headers, body: init.body, redirect: init.redirect });
    if (url.pathname === '/api/verify') return new Response(null, { status: headers.get('x-api-key') === 'invalid-key' ? 401 : 200 });
    if (url.pathname === '/api/upload/audio') return Response.json({ object_id: 'own-audio-1' });
    if (url.pathname === '/api/media/own-audio-1') return new Response('a', { status: 206 });
    return new Response(null, { status: 404 });
  };
  try {
    const connected = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey }, token);
    assert.equal(connected.response.status, 200);
    assert.equal(connected.data.status, 'connected');
    assert.equal(JSON.stringify(connected.data).includes(apiKey), false);

    const savedConfig = await (await bucket.get('builder-own-storage.json')).text();
    assert.equal(savedConfig.includes(apiKey), false);
    const status = await request(env, '/api/admin/own-storage/status', 'GET', undefined, token);
    assert.equal(status.data.status, 'connected');
    assert.equal(status.data.last4, '1234');
    assert.equal(JSON.stringify(status.data).includes(apiKey), false);

    const rejected = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'invalid-key' }, token);
    assert.equal(rejected.response.status, 401);
    assert.equal((await request(env, '/api/admin/own-storage/status', 'GET', undefined, token)).data.status, 'connected');

    const form = new FormData();
    form.append('category', 'audio');
    form.append('file', new Blob(['audio bytes'], { type: 'audio/mpeg' }), 'song.mp3');
    const uploadResponse = await worker.fetch(new Request('https://test.local/api/admin/own-storage/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    }), env);
    const upload = await uploadResponse.json();
    assert.equal(uploadResponse.status, 200);
    assert.equal(upload.storageProvider, 'own');
    assert.equal(upload.objectId, 'own-audio-1');
    assert.equal(upload.url, 'https://tamil-storage.tamilai.stream/api/media/own-audio-1');
    assert.equal(calls.find(call => call.url.pathname === '/api/upload/audio').body.get('file').name, 'song.mp3');
    assert.equal(calls.some(call => call.url.pathname === '/api/media/own-audio-1' && call.headers.get('range') === 'bytes=0-0'), true);

    const privateConfig = await worker.fetch(new Request('https://test.local/api/media/builder-own-storage.json'), env);
    assert.equal(privateConfig.status, 404);
    const mediaListResponse = await worker.fetch(new Request('https://test.local/api/media/list'), env);
    const mediaList = await mediaListResponse.json();
    assert.equal(mediaList.objects.some(object => object.key === 'builder-own-storage.json'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Own Storage Builder Trash moves, restores, and permanently deletes provider files', async () => {
  const { bucket, env, token } = await setup([]);
  const apiKey = 'own-storage-trash-test-key';
  const actions = [];
  const providerTrash = new Set();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method || 'GET';
    actions.push(`${method} ${url.pathname}`);
    if (url.pathname === '/api/verify') return new Response(null, { status: 200 });
    if (url.pathname === '/api/trash' && method === 'GET') {
      return Response.json([...providerTrash].map(object_id => ({ object_id })));
    }
    if (url.pathname.startsWith('/api/files/')) {
      providerTrash.add(url.pathname.split('/').pop());
      return new Response(null, { status: 200 });
    }
    const itemTrashMatch = /^\/api\/trash\/([^/]+)\/(restore|permanent)$/.exec(url.pathname);
    if (itemTrashMatch) {
      if (itemTrashMatch[2] === 'restore') providerTrash.delete(itemTrashMatch[1]);
      return new Response(null, { status: 200 });
    }
    if (url.pathname.startsWith('/api/media/')) {
      const objectId = url.pathname.split('/').pop();
      return new Response(null, { status: providerTrash.has(objectId) ? 404 : 206 });
    }
    return new Response(null, { status: 404 });
  };
  try {
    const connected = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey }, token);
    assert.equal(connected.response.status, 200);

    const songItem = {
      id: 'own-song-1',
      name: 'Own Storage Song',
      category: 'Tamil',
      mediaType: 'song',
      streamUrl: 'https://tamil-storage.tamilai.stream/api/media/audio-1',
      audioStorageProvider: 'own',
      audioObjectId: 'audio-1',
      coverUrl: 'https://tamil-storage.tamilai.stream/api/media/cover-1',
      coverStorageProvider: 'own',
      coverObjectId: 'cover-1',
      enabled: true,
    };
    const savedState = JSON.parse(await (await bucket.get('builder-draft.json')).text());
    savedState.draft.items = [songItem];
    await bucket.put('builder-draft.json', JSON.stringify(savedState));
    const savedManifest = JSON.parse(await (await bucket.get('content-manifest.json')).text());
    savedManifest.data.songs = [songItem];
    await bucket.put('content-manifest.json', JSON.stringify(savedManifest));

    const removed = await request(env, '/api/admin/trash', 'POST', { itemId: songItem.id }, token);
    assert.equal(removed.response.status, 200);
    assert.deepEqual(removed.data.item.files.map(file => file.objectId).sort(), ['audio-1', 'cover-1']);
    assert.equal((await readJson(bucket, 'content-manifest.json')).data.songs.length, 0);
    assert.ok(actions.includes('DELETE /api/files/audio-1'));
    assert.ok(actions.includes('DELETE /api/files/cover-1'));

    const restored = await request(env, '/api/admin/trash/restore', 'POST', { id: removed.data.item.id }, token);
    assert.equal(restored.response.status, 200);
    assert.ok(actions.includes('POST /api/trash/audio-1/restore'));
    assert.ok(actions.includes('POST /api/trash/cover-1/restore'));

    const removedAgain = await request(env, '/api/admin/trash', 'POST', { itemId: songItem.id }, token);
    const purged = await request(env, '/api/admin/trash/permanent-delete', 'POST', { id: removedAgain.data.item.id }, token);
    assert.equal(purged.response.status, 200);
    assert.equal(purged.data.deletedFiles, 2);
    assert.ok(actions.includes('DELETE /api/trash/audio-1/permanent'));
    assert.ok(actions.includes('DELETE /api/trash/cover-1/permanent'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Own Storage shared media is not moved or purged while another live item uses it', async () => {
  const { bucket, env, token } = await setup([]);
  const actions = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method || 'GET';
    actions.push(`${method} ${url.pathname}`);
    if (url.pathname === '/api/verify') return new Response(null, { status: 200 });
    if (url.pathname.startsWith('/api/files/') || url.pathname.endsWith('/permanent')) return new Response(null, { status: 200 });
    return new Response(null, { status: 404 });
  };
  try {
    assert.equal((await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-shared-test-key' }, token)).response.status, 200);
    const first = {
      id: 'own-shared-song-a',
      name: 'Shared A',
      category: 'Tamil',
      mediaType: 'song',
      streamUrl: 'https://tamil-storage.tamilai.stream/api/media/shared-audio',
      audioStorageProvider: 'own',
      audioObjectId: 'shared-audio',
      coverUrl: 'https://tamil-storage.tamilai.stream/api/media/unique-cover',
      coverStorageProvider: 'own',
      coverObjectId: 'unique-cover',
      enabled: true,
    };
    const second = { ...first, id: 'own-shared-song-b', name: 'Shared B', coverUrl: '', coverStorageProvider: 'external', coverObjectId: '' };
    const savedState = JSON.parse(await (await bucket.get('builder-draft.json')).text());
    savedState.draft.items = [first, second];
    await bucket.put('builder-draft.json', JSON.stringify(savedState));
    const savedManifest = JSON.parse(await (await bucket.get('content-manifest.json')).text());
    savedManifest.data.songs = [first, second];
    await bucket.put('content-manifest.json', JSON.stringify(savedManifest));

    const removed = await request(env, '/api/admin/trash', 'POST', { itemId: first.id }, token);
    assert.equal(removed.response.status, 200);
    assert.equal(removed.data.item.files.find(file => file.objectId === 'shared-audio').inProviderTrash, false);
    assert.equal(actions.includes('DELETE /api/files/shared-audio'), false);

    const purged = await request(env, '/api/admin/trash/permanent-delete', 'POST', { id: removed.data.item.id }, token);
    assert.equal(purged.response.status, 200);
    assert.equal(purged.data.retainedSharedFiles, 1);
    assert.equal(actions.includes('DELETE /api/trash/shared-audio/permanent'), false);
    assert.ok((await readJson(bucket, 'content-manifest.json')).data.songs.some(item => item.id === second.id));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Builder restores shared Own Storage media according to its current provider state', async () => {
  const { bucket, env, token } = await setup([]);
  const providerTrash = new Set();
  const actions = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method || 'GET';
    actions.push(`${method} ${url.pathname}`);
    if (url.pathname === '/api/verify') return new Response(null, { status: 200 });
    if (url.pathname === '/api/trash' && method === 'GET') {
      return Response.json([...providerTrash].map(object_id => ({ object_id })));
    }
    if (url.pathname === '/api/files/shared-audio' && method === 'DELETE') {
      providerTrash.add('shared-audio');
      return new Response(null, { status: 200 });
    }
    if (url.pathname === '/api/trash/shared-audio/restore' && method === 'POST') {
      providerTrash.delete('shared-audio');
      return new Response(null, { status: 200 });
    }
    if (url.pathname === '/api/media/shared-audio') {
      return new Response(null, { status: providerTrash.has('shared-audio') ? 404 : 206 });
    }
    return new Response(null, { status: 404 });
  };
  try {
    assert.equal((await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-restore-test-key' }, token)).response.status, 200);
    const first = {
      id: 'own-shared-restore-a',
      name: 'Shared restore A',
      category: 'Tamil',
      mediaType: 'song',
      streamUrl: 'https://tamil-storage.tamilai.stream/api/media/shared-audio',
      audioStorageProvider: 'own',
      audioObjectId: 'shared-audio',
      enabled: true,
    };
    const second = { ...first, id: 'own-shared-restore-b', name: 'Shared restore B' };
    const savedState = JSON.parse(await (await bucket.get('builder-draft.json')).text());
    savedState.draft.items = [first, second];
    await bucket.put('builder-draft.json', JSON.stringify(savedState));
    const savedManifest = JSON.parse(await (await bucket.get('content-manifest.json')).text());
    savedManifest.data.songs = [first, second];
    await bucket.put('content-manifest.json', JSON.stringify(savedManifest));

    const removedFirst = await request(env, '/api/admin/trash', 'POST', { itemId: first.id }, token);
    assert.equal(removedFirst.response.status, 200);
    assert.equal(providerTrash.has('shared-audio'), false);
    const removedSecond = await request(env, '/api/admin/trash', 'POST', { itemId: second.id }, token);
    assert.equal(removedSecond.response.status, 200);
    assert.equal(providerTrash.has('shared-audio'), true);

    const restoredFirst = await request(env, '/api/admin/trash/restore', 'POST', { id: removedFirst.data.item.id }, token);
    assert.equal(restoredFirst.response.status, 200);
    const restoredSecond = await request(env, '/api/admin/trash/restore', 'POST', { id: removedSecond.data.item.id }, token);
    assert.equal(restoredSecond.response.status, 200);
    assert.equal(actions.filter(action => action === 'POST /api/trash/shared-audio/restore').length, 1);
    const currentDraft = await readJson(bucket, 'builder-draft.json');
    assert.deepEqual(currentDraft.draft.items.map(item => item.id).sort(), [first.id, second.id].sort());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Own Storage provider Trash exposes safe metadata and supports explicit restore and empty', async () => {
  const { bucket, env, token } = await setup([]);
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method || 'GET';
    calls.push(`${method} ${url.pathname}`);
    if (url.pathname === '/api/verify') return new Response(null, { status: 200 });
    if (url.pathname === '/api/trash' && method === 'GET') {
      return Response.json([
        { object_id: 'external-trash-1', filename: 'old.mp3', size: 1024, category: 'audio' },
        { object_id: 'builder-trash-1', filename: 'linked.mp3', size: 2048, category: 'audio' },
      ]);
    }
    if (url.pathname === '/api/trash' && method === 'DELETE') return new Response(null, { status: 204 });
    if (url.pathname === '/api/trash/external-trash-1/restore' && method === 'POST') return new Response(null, { status: 200 });
    if (url.pathname === '/api/trash/external-trash-1/permanent' && method === 'DELETE') return new Response(null, { status: 200 });
    return new Response(null, { status: 404 });
  };
  try {
    const connected = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-trash-list-key' }, token);
    assert.equal(connected.response.status, 200);
    await bucket.put('builder-trash.json', JSON.stringify({
      version: 1,
      items: [{
        id: 'builder-entry',
        item: { id: 'deleted-builder-song' },
        files: [{ provider: 'own', objectId: 'builder-trash-1', role: 'audio' }],
      }],
      purgedIds: [],
      purgedKeys: [],
    }));

    const listed = await request(env, '/api/admin/own-storage/trash', 'GET', undefined, token);
    assert.equal(listed.response.status, 200);
    assert.deepEqual(listed.data.items, [{
      objectId: 'external-trash-1',
      name: 'old.mp3',
      category: 'audio',
      size: 1024,
      deletedAt: '',
    }]);

    assert.equal((await request(env, '/api/admin/own-storage/trash/external-trash-1/restore', 'POST', {}, token)).response.status, 200);
    assert.equal((await request(env, '/api/admin/own-storage/trash/external-trash-1/permanent', 'DELETE', undefined, token)).response.status, 200);
    const emptied = await request(env, '/api/admin/own-storage/trash', 'DELETE', undefined, token);
    assert.equal(emptied.response.status, 200);
    assert.ok(calls.includes('POST /api/trash/external-trash-1/restore'));
    assert.ok(calls.includes('DELETE /api/trash/external-trash-1/permanent'));
    assert.ok(calls.includes('DELETE /api/trash'));
    const savedTrash = await readJson(bucket, 'builder-trash.json');
    assert.equal(savedTrash.items[0].files[0].permanentlyDeleted, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Own Storage Trash reconciliation removes externally trashed audio from the live library', async () => {
  const { bucket, env, token } = await setup([]);
  const actions = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method || 'GET';
    actions.push(`${method} ${url.pathname}`);
    if (url.pathname === '/api/verify') return new Response(null, { status: 200 });
    if (url.pathname === '/api/trash' && method === 'GET') {
      return Response.json([{ object_id: 'externally-trashed-audio', filename: 'song.mp3', category: 'audio' }]);
    }
    if (url.pathname === '/api/trash/externally-trashed-audio/restore' && method === 'POST') return new Response(null, { status: 200 });
    if (url.pathname === '/api/media/still-active-cover') return new Response(null, { status: 206 });
    return new Response(null, { status: 404 });
  };
  try {
    const connected = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-reconcile-test-key' }, token);
    assert.equal(connected.response.status, 200);
    const songItem = {
      id: 'external-delete-song',
      name: 'External Delete',
      category: 'Tamil',
      mediaType: 'song',
      streamUrl: 'https://tamil-storage.tamilai.stream/api/media/externally-trashed-audio',
      audioStorageProvider: 'own',
      audioObjectId: 'externally-trashed-audio',
      coverUrl: 'https://tamil-storage.tamilai.stream/api/media/still-active-cover',
      coverStorageProvider: 'own',
      coverObjectId: 'still-active-cover',
      enabled: true,
    };
    const savedState = JSON.parse(await (await bucket.get('builder-draft.json')).text());
    savedState.draft.items = [songItem];
    await bucket.put('builder-draft.json', JSON.stringify(savedState));
    const savedManifest = JSON.parse(await (await bucket.get('content-manifest.json')).text());
    savedManifest.data.songs = [songItem];
    await bucket.put('content-manifest.json', JSON.stringify(savedManifest));

    const reconciled = await request(env, '/api/admin/own-storage/reconcile', 'POST', {}, token);
    assert.equal(reconciled.response.status, 200);
    assert.equal(reconciled.data.movedItems, 1);
    assert.equal((await readJson(bucket, 'builder-draft.json')).draft.items.length, 0);
    assert.equal((await readJson(bucket, 'content-manifest.json')).data.songs.length, 0);
    const trash = await request(env, '/api/admin/trash', 'GET', undefined, token);
    assert.equal(trash.data.items[0].source, 'own-storage-external-delete');
    assert.equal(trash.data.items[0].files.find(file => file.objectId === 'externally-trashed-audio').inProviderTrash, true);
    assert.equal(trash.data.items[0].files.find(file => file.objectId === 'still-active-cover').inProviderTrash, false);

    const restored = await request(env, '/api/admin/trash/restore', 'POST', { id: trash.data.items[0].id }, token);
    assert.equal(restored.response.status, 200);
    assert.ok(actions.includes('POST /api/trash/externally-trashed-audio/restore'));
    assert.equal(actions.includes('POST /api/trash/still-active-cover/restore'), false);
    assert.ok((await readJson(bucket, 'content-manifest.json')).data.songs.some(item => item.id === songItem.id));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Own Storage status and connect work without ADMIN_HMAC_SECRET', async () => {
  const { bucket, env } = await setup([]);
  delete env.ADMIN_HMAC_SECRET;
  const login = await request(env, '/api/admin/login', 'POST', {
    username: 'admin@tamilaistream.com',
    password: 'admin@123',
  });
  assert.equal(login.response.status, 200);
  const token = login.data.csrf;
  const apiKey = 'own-storage-no-secret-key-5678';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.pathname === '/api/verify') return new Response(null, { status: 200 });
    return new Response(null, { status: 404 });
  };
  try {
    const before = await request(env, '/api/admin/own-storage/status', 'GET', undefined, token);
    assert.equal(before.response.status, 200);
    assert.equal(before.data.status, 'disconnected');
    assert.equal(before.data.error, undefined);

    const connected = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey }, token);
    assert.equal(connected.response.status, 200);
    assert.equal(connected.data.status, 'connected');
    assert.equal(connected.data.last4, '5678');
    assert.equal(JSON.stringify(connected.data).includes(apiKey), false);

    const savedConfig = await (await bucket.get('builder-own-storage.json')).text();
    assert.equal(savedConfig.includes(apiKey), false);

    const status = await request(env, '/api/admin/own-storage/status', 'GET', undefined, token);
    assert.equal(status.response.status, 200);
    assert.equal(status.data.status, 'connected');
    assert.equal(status.data.last4, '5678');
    assert.equal(JSON.stringify(status.data).includes(apiKey), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Own Storage status reports a decrypt error after ADMIN_HMAC_SECRET rotates but disconnect still works', async () => {
  const { env, token } = await setup([]);
  const apiKey = 'own-storage-rotate-key-9012';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.pathname === '/api/verify') return new Response(null, { status: 200 });
    return new Response(null, { status: 404 });
  };
  try {
    const connected = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey }, token);
    assert.equal(connected.response.status, 200);

    const rotated = { ...env, ADMIN_HMAC_SECRET: 'rotated-secret' };
    const login = await request(rotated, '/api/admin/login', 'POST', {
      username: 'admin@tamilaistream.com',
      password: 'admin@123',
    });
    assert.equal(login.response.status, 200);

    const status = await request(rotated, '/api/admin/own-storage/status', 'GET', undefined, login.data.csrf);
    assert.equal(status.response.status, 500);
    assert.equal(status.data.status, 'error');
    assert.equal(status.data.configured, true);
    assert.equal(status.data.last4, '9012');
    assert.match(status.data.error, /decrypt/i);

    const disconnected = await request(rotated, '/api/admin/own-storage/disconnect', 'POST', undefined, login.data.csrf);
    assert.equal(disconnected.response.status, 200);
    assert.equal(disconnected.data.status, 'disconnected');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


function ownProviderMock(options = {}) {
  const { health = { status: 'online', storage: 'connected' }, trash = [], uploadStatus = () => 200, baseUrl = 'https://tamil-storage.tamilai.stream' } = options;
  const calls = [];
  let seq = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method || 'GET';
    const headers = new Headers(init.headers || {});
    calls.push({ method, path: url.pathname, host: url.origin, apiKey: headers.get('x-api-key'), range: headers.get('range') });
    if (url.pathname === '/api/health') return Response.json(health);
    if (url.pathname === '/api/verify') return new Response(null, { status: 200 });
    if (url.pathname === '/api/trash' && method === 'GET') return Response.json(trash);
    const uploadMatch = /^\/api\/upload\/(.+)$/.exec(url.pathname);
    if (uploadMatch && method === 'POST') {
      const category = decodeURIComponent(uploadMatch[1]);
      const status = uploadStatus(category);
      if (status !== 200) return new Response(JSON.stringify({ detail: 'unknown category' }), { status, headers: { 'content-type': 'application/json' } });
      seq += 1;
      const objectId = `${category}-${seq}`;
      return Response.json({ object_id: objectId, url: `${baseUrl}/api/media/${objectId}` });
    }
    if (url.pathname.startsWith('/api/media/')) return new Response('x', { status: 206 });
    return new Response(null, { status: 404 });
  };
  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

async function uploadOwn(env, token, category, fileName = 'track.mp3', type = 'audio/mpeg') {
  const form = new FormData();
  form.append('category', category);
  form.append('file', new Blob(['audio bytes'], { type }), fileName);
  const response = await worker.fetch(new Request('https://test.local/api/admin/own-storage/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  }), env);
  return { response, data: await response.json() };
}

test('Own Storage health endpoint reports live service status and requires admin auth', async () => {
  const { env, token } = await setup([]);
  const mock = ownProviderMock();
  try {
    const health = await request(env, '/api/admin/own-storage/health', 'GET', undefined, token);
    assert.equal(health.response.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.reachable, true);
    assert.equal(health.data.status, 'online');
    assert.equal(health.data.storage, 'connected');
    assert.equal(health.data.baseUrl, 'https://tamil-storage.tamilai.stream');
    assert.ok(health.data.checkedAt);
    assert.equal(health.data.error, undefined);

    const anonymous = await request(env, '/api/admin/own-storage/health', 'GET');
    assert.equal(anonymous.response.status, 401);
  } finally {
    mock.restore();
  }
});

test('Own Storage health endpoint reports an unreachable service without failing', async () => {
  const { env, token } = await setup([]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network down'); };
  try {
    const health = await request(env, '/api/admin/own-storage/health', 'GET', undefined, token);
    assert.equal(health.response.status, 200);
    assert.equal(health.data.ok, false);
    assert.equal(health.data.reachable, false);
    assert.match(health.data.error, /reach/i);
    assert.equal(health.data.baseUrl, 'https://tamil-storage.tamilai.stream');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Own Storage dashboard reports provider, health, connection and counts with usage unavailable', async () => {
  const { bucket, env, token } = await setup([]);
  const mock = ownProviderMock({ trash: [{ object_id: 'trashed-1' }] });
  try {
    assert.equal((await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-dashboard-1234' }, token)).response.status, 200);

    const songUpload = await uploadOwn(env, token, 'song');
    assert.equal(songUpload.response.status, 200);
    assert.equal(songUpload.data.category, 'song');
    assert.equal(songUpload.data.uploadCategory, 'songs');
    const fmUpload = await uploadOwn(env, token, 'fm', 'station.mp3');
    assert.equal(fmUpload.response.status, 200);
    assert.equal(fmUpload.data.uploadCategory, 'fm');
    const thumbUpload = await uploadOwn(env, token, 'thumbnail', 'cover.jpg', 'image/jpeg');
    assert.equal(thumbUpload.response.status, 200);
    assert.equal(thumbUpload.data.uploadCategory, 'thumbnails');

    const dash = await request(env, '/api/admin/own-storage/dashboard', 'GET', undefined, token);
    assert.equal(dash.response.status, 200);
    assert.equal(dash.data.provider, 'r2');
    assert.equal(dash.data.baseUrl, 'https://tamil-storage.tamilai.stream');
    assert.equal(dash.data.health.ok, true);
    assert.equal(dash.data.health.status, 'online');
    assert.equal(dash.data.connection.configured, true);
    assert.equal(dash.data.connection.status, 'connected');
    assert.equal(dash.data.connection.keySource, 'stored');
    assert.equal(dash.data.connection.usable, true);
    assert.equal(dash.data.connection.last4, '1234');
    assert.ok(dash.data.connection.lastConnectedAt);
    assert.deepEqual(dash.data.counts, { total: 3, songs: 1, fm: 1, thumbnails: 1, trash: 1 });
    assert.equal(dash.data.trashError, '');
    assert.equal(dash.data.usage, null);
    assert.equal(dash.data.usageAvailable, false);
    assert.equal(dash.data.countsSource, 'builder-ledger');

    const anonymous = await request(env, '/api/admin/own-storage/dashboard', 'GET');
    assert.equal(anonymous.response.status, 401);

    const ledger = await readJson(bucket, 'builder-media-records.json');
    assert.equal(ledger.records.length, 3);
    assert.deepEqual(ledger.records.map(record => record.category).sort(), ['fm', 'song', 'thumbnail']);
    assert.deepEqual(ledger.records.map(record => record.storage_provider), ['own', 'own', 'own']);
    assert.equal(ledger.records.every(record => record.object_id && record.media_url && record.upload_status === 'complete'), true);
  } finally {
    mock.restore();
  }
});

test('Own Storage upload falls back to the legacy category when the API rejects the new one', async () => {
  const { env, token } = await setup([]);
  const mock = ownProviderMock({ uploadStatus: category => (category === 'songs' ? 400 : 200) });
  try {
    assert.equal((await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-fallback-key' }, token)).response.status, 200);

    const upload = await uploadOwn(env, token, 'song');
    assert.equal(upload.response.status, 200);
    assert.equal(upload.data.success, true);
    assert.equal(upload.data.category, 'song');
    assert.equal(upload.data.uploadCategory, 'audio');
    assert.equal(upload.data.storageProvider, 'own');
    assert.match(upload.data.url, /^https:\/\/tamil-storage\.tamilai\.stream\/api\/media\//);
    assert.ok(mock.calls.some(call => call.method === 'POST' && call.path === '/api/upload/songs'));
    assert.ok(mock.calls.some(call => call.method === 'POST' && call.path === '/api/upload/audio'));
    assert.equal(mock.calls.findIndex(call => call.path === '/api/upload/songs') < mock.calls.findIndex(call => call.path === '/api/upload/audio'), true);
    assert.ok(mock.calls.some(call => call.path.startsWith('/api/media/') && call.range === 'bytes=0-0'));

    const rejected = await uploadOwn(env, token, 'nonsense-category');
    assert.equal(rejected.response.status, 400);
    assert.match(rejected.data.error, /song, FM or thumbnail/i);
  } finally {
    mock.restore();
  }
});

test('Own Storage env config supplies the API key and overrides the base URL', async () => {
  const { env, token } = await setup([]);
  env.OWN_STORAGE_API_KEY = 'env-provisioned-key';
  env.OWN_STORAGE_BASE_URL = 'https://custom-storage.example.com/';
  const mock = ownProviderMock({ baseUrl: 'https://custom-storage.example.com' });
  try {
    const health = await request(env, '/api/admin/own-storage/health', 'GET', undefined, token);
    assert.equal(health.response.status, 200);
    assert.equal(health.data.baseUrl, 'https://custom-storage.example.com');
    assert.equal(health.data.ok, true);

    const dash = await request(env, '/api/admin/own-storage/dashboard', 'GET', undefined, token);
    assert.equal(dash.data.connection.keySource, 'env');
    assert.equal(dash.data.connection.usable, true);
    assert.equal(dash.data.connection.configured, false);
    assert.equal(dash.data.baseUrl, 'https://custom-storage.example.com');

    const upload = await uploadOwn(env, token, 'song');
    assert.equal(upload.response.status, 200);
    assert.equal(upload.data.category, 'song');
    assert.match(upload.data.url, /^https:\/\/custom-storage\.example\.com\/api\/media\//);
    assert.equal(mock.calls.some(call => call.host === 'https://custom-storage.example.com' && call.path === '/api/upload/songs'), true);
    assert.equal(mock.calls.every(call => call.host === 'https://custom-storage.example.com'), true);
    assert.equal(mock.calls.find(call => call.path === '/api/upload/songs').apiKey, 'env-provisioned-key');

    const status = await request(env, '/api/admin/own-storage/status', 'GET', undefined, token);
    assert.equal(status.data.status, 'disconnected');
    assert.equal(JSON.stringify(status.data).includes('env-provisioned-key'), false);
  } finally {
    mock.restore();
    delete env.OWN_STORAGE_API_KEY;
    delete env.OWN_STORAGE_BASE_URL;
  }
});

test('Own Storage category env overrides win over the built-in candidate list', async () => {
  const { env, token } = await setup([]);
  env.OWN_STORAGE_CATEGORY_SONGS = 'tamil-songs';
  const mock = ownProviderMock();
  try {
    assert.equal((await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-category-key' }, token)).response.status, 200);
    const upload = await uploadOwn(env, token, 'song');
    assert.equal(upload.response.status, 200);
    assert.equal(upload.data.category, 'song');
    assert.equal(upload.data.uploadCategory, 'tamil-songs');
    assert.equal(mock.calls.some(call => call.method === 'POST' && call.path === '/api/upload/tamil-songs'), true);
    assert.equal(mock.calls.some(call => call.path === '/api/upload/songs'), false);
  } finally {
    mock.restore();
    delete env.OWN_STORAGE_CATEGORY_SONGS;
  }
});

test('R2 uploads are recorded in the media ledger with the semantic category', async () => {
  const { bucket, env, token } = await setup([]);
  const form = new FormData();
  form.append('folder', 'audio');
  form.append('category', 'fm');
  form.append('file', new Blob(['audio bytes'], { type: 'audio/mpeg' }), 'station.mp3');
  const response = await worker.fetch(new Request('https://test.local/api/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  }), env);
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.success, true);
  assert.match(data.url, /^\/api\/media\/audio\//);
  assert.ok(await bucket.head(data.key));

  const ledger = await readJson(bucket, 'builder-media-records.json');
  assert.equal(ledger.records.length, 1);
  assert.equal(ledger.records[0].storage_provider, 'r2');
  assert.equal(ledger.records[0].category, 'fm');
  assert.equal(ledger.records[0].object_id, data.key);
  assert.equal(ledger.records[0].media_url, data.url);
  assert.equal(ledger.records[0].upload_status, 'complete');
  assert.equal(ledger.records[0].file_size, 11);
});

test('Own Storage outage errors explain the outage instead of blaming the API key', async () => {
  const { env, token } = await setup([]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html>error code: 1033</html>', { status: 530, headers: { 'content-type': 'text/html' } });
  try {
    const health = await request(env, '/api/admin/own-storage/health', 'GET', undefined, token);
    assert.equal(health.response.status, 200);
    assert.equal(health.data.ok, false);
    assert.equal(health.data.reachable, true);
    assert.match(health.data.error, /HTTP 530/);
    assert.match(health.data.error, /origin server/i);

    const connect = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-outage-key-99' }, token);
    assert.equal(connect.response.status, 502);
    assert.match(connect.data.error, /HTTP 530/);
    assert.match(connect.data.error, /service outage/i);
    assert.match(connect.data.error, /not an API key problem/i);
    assert.doesNotMatch(connect.data.error, /rejected the API key/i);

    const status = await request(env, '/api/admin/own-storage/status', 'GET', undefined, token);
    assert.equal(status.data.status, 'disconnected');
    assert.equal(status.data.configured, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Own Storage outage errors also cover generic 5xx and rate limiting', async () => {
  const { env, token } = await setup([]);
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('boom', { status: 503 });
    const unavailable = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-503-key' }, token);
    assert.equal(unavailable.response.status, 502);
    assert.match(unavailable.data.error, /HTTP 503/);
    assert.match(unavailable.data.error, /server problem, not an API key problem/i);

    globalThis.fetch = async () => new Response('slow down', { status: 429 });
    const limited = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-429-key' }, token);
    assert.match(limited.data.error, /rate-limited/i);
    assert.match(limited.data.error, /HTTP 429/);

    globalThis.fetch = async () => new Response('nope', { status: 401 });
    const rejected = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-storage-401-key' }, token);
    assert.equal(rejected.response.status, 401);
    assert.match(rejected.data.error, /rejected the API key/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
