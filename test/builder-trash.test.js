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
