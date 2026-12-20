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

const OWN_BASE = 'https://tamil-storage.tamilai.stream';

function r2Song(id, name) {
  return {
    id,
    name,
    title: name,
    category: 'Tamil Songs',
    mediaType: 'song',
    streamUrl: `/api/media/audio/${id}.mp3`,
    audioUrl: `/api/media/audio/${id}.mp3`,
    coverUrl: `/api/media/albums/${id}.jpg`,
    thumbnail: `/api/media/albums/${id}.jpg`,
    enabled: true,
    featured: false,
    featuredRank: 1,
  };
}

async function setup(items) {
  const bucket = new MemoryBucket();
  for (const item of items) {
    for (const key of [item.audioUrl, item.coverUrl].filter(Boolean)) {
      await bucket.put(decodeURIComponent(key.slice('/api/media/'.length)), 'media');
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
  return { bucket, env, token: login.data.csrf };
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

function ownRecord(objectId, filename, category, extra = {}) {
  return {
    id: objectId,
    filename,
    category,
    storage_provider: 'own',
    object_id: objectId,
    media_url: `${OWN_BASE}/api/media/${objectId}`,
    file_type: filename.toLowerCase().endsWith('.mp3') ? 'audio/mpeg' : 'image/jpeg',
    file_size: 1024,
    upload_status: 'complete',
    created_at: '2026-01-02T03:04:05.000Z',
    ...extra,
  };
}

async function seedLedger(bucket, records) {
  await bucket.put('builder-media-records.json', JSON.stringify({ version: 1, records }));
}

/* Mocks the Own Storage service. Listing paths answer only when `files` is
   given; everything else 404s so the scanner falls back to the Builder ledger. */
function ownSyncMock({ files = null, gone = new Set() } = {}) {
  const listPaths = ['/api/files', '/api/media/list', '/api/list'];
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method || 'GET';
    const headers = new Headers(init.headers || {});
    calls.push({ method, path: url.pathname, range: headers.get('range'), apiKey: headers.get('x-api-key') });
    if (url.pathname === '/api/verify') return new Response(null, { status: 200 });
    if (url.pathname === '/api/trash' && method === 'GET') return Response.json([]);
    if (listPaths.includes(url.pathname)) {
      return files ? Response.json(files) : new Response(null, { status: 404 });
    }
    if (url.pathname.startsWith('/api/media/')) {
      const objectId = decodeURIComponent(url.pathname.slice('/api/media/'.length));
      return new Response('x', { status: gone.has(objectId) ? 404 : 206 });
    }
    return new Response(null, { status: 404 });
  };
  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

async function connectOwn(env, token) {
  const connected = await request(env, '/api/admin/own-storage/connect', 'POST', { apiKey: 'own-sync-test-key-1234' }, token);
  assert.equal(connected.response.status, 200);
}

/* Mocks the Own Storage upload + playback routes and records what the service
   was actually told, so a test can assert the filename that left this Builder. */
function ownUploadMock({ sequence = [] } = {}) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  let counter = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method || 'GET';
    const headers = new Headers(init.headers || {});
    let sentName = '';
    if (init.body && typeof init.body.get === 'function') {
      const sent = init.body.get('file');
      if (sent && typeof sent.name === 'string') sentName = sent.name;
    }
    calls.push({ method, path: url.pathname, apiKey: headers.get('x-api-key'), sentName });
    if (url.pathname === '/api/verify') return new Response(null, { status: 200 });
    if (url.pathname.startsWith('/api/upload/')) {
      const objectId = sequence[counter++] || `up-${counter}`;
      return Response.json({ object_id: objectId, url: `${OWN_BASE}/api/media/${objectId}`, name: sentName });
    }
    if (url.pathname.startsWith('/api/media/')) return new Response('x', { status: 206 });
    if (url.pathname === '/api/trash' && method === 'GET') return Response.json([]);
    return new Response(null, { status: 404 });
  };
  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

async function uploadOwnFile(env, token, { filename, category = 'song', declared = filename } = {}) {
  const body = new FormData();
  if (category) body.append('category', category);
  if (declared !== undefined) body.append('filename', declared);
  body.append('file', new File([new Uint8Array([1, 2, 3, 4])], filename, { type: 'audio/mpeg' }));
  const response = await worker.fetch(new Request('https://test.local/api/admin/own-storage/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body,
  }), env);
  return { response, data: await response.json() };
}

test('Own Storage Sync imports ledger songs with the original folder, movie and cover', async () => {
  const r2Item = r2Song('song-r2', 'R2 Song');
  const { bucket, env, token } = await setup([r2Item]);
  await seedLedger(bucket, [
    ownRecord('audio-1', 'Ponniyin Selvan/Thalaattu.mp3', 'song'),
    ownRecord('cover-1', 'Thalaattu.jpg', 'thumbnail'),
    ownRecord('audio-2', 'Kadal/Oru Thalai Ragam.mp3', 'song'),
    { ...ownRecord('r2-audio', 'ignored.mp3', 'song'), storage_provider: 'r2', media_url: '/api/media/audio/ignored.mp3' },
  ]);
  const mock = ownSyncMock();
  try {
    await connectOwn(env, token);
    const sync = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(sync.response.status, 200);
    assert.equal(sync.data.source, 'ledger');    assert.equal(sync.data.scanned, 3);
    assert.equal(sync.data.added, 2);
    assert.equal(sync.data.verified, 2);
    assert.equal(sync.data.ownStorageItems, 2);
    assert.equal(sync.data.truncated, false);
    assert.match(sync.data.warnings.join(' '), /active-file listing/);

    const ids = sync.data.draft.items.map(item => item.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.includes('song-r2'), true);
    assert.equal(sync.data.draft.items.length, 3);

    // The existing Cloudflare R2 item is untouched.
    const r2 = sync.data.draft.items.find(item => item.id === 'song-r2');
    assert.equal(r2.streamUrl, '/api/media/audio/song-r2.mp3');
    assert.equal(r2.coverUrl, '/api/media/albums/song-r2.jpg');
    assert.equal(Boolean(r2.audioStorageProvider), false);
    assert.equal(await bucket.head('audio/song-r2.mp3') !== null, true);

    const first = sync.data.draft.items.find(item => item.audioObjectId === 'audio-1');
    assert.equal(first.name, 'Thalaattu');
    assert.equal(first.movie, 'Ponniyin Selvan');
    assert.equal(first.category, 'Ponniyin Selvan');
    assert.equal(first.storagePath, 'Ponniyin Selvan');
    assert.equal(first.libraryCategory, 'movie');
    assert.equal(first.parentMovieId, 'own-ponniyin-selvan');
    assert.equal(first.publishDestination, 'movie:own-ponniyin-selvan');
    assert.equal(first.streamUrl, `${OWN_BASE}/api/media/audio-1`);
    assert.equal(first.audioStorageProvider, 'own');
    assert.equal(first.storageProvider, 'own');
    assert.equal(first.coverUrl, `${OWN_BASE}/api/media/cover-1`);
    assert.equal(first.coverStorageProvider, 'own');
    assert.equal(first.coverObjectId, 'cover-1');
    assert.equal(first.ownStorageFile.name, 'Ponniyin Selvan/Thalaattu.mp3');
    assert.equal(first.ownStorageFile.path, 'Ponniyin Selvan');
    assert.equal(first.ownStorageFile.size, 1024);
    assert.equal(first.ownStorageFile.createdAt, '2026-01-02T03:04:05.000Z');

    const second = sync.data.draft.items.find(item => item.audioObjectId === 'audio-2');
    assert.equal(second.name, 'Oru Thalai Ragam');
    assert.equal(second.movie, 'Kadal');
    assert.equal(second.parentMovieId, 'own-kadal');
    assert.equal(second.coverUrl, '');

    assert.deepEqual(sync.data.draft.movies.map(movie => [movie.id, movie.title]), [
      ['own-ponniyin-selvan', 'Ponniyin Selvan'],
      ['own-kadal', 'Kadal'],
    ]);

    // The draft is updated only; the published manifest and R2 keys stay put.
    assert.equal((await readJson(bucket, 'content-manifest.json')).data.songs.length, 1);
    assert.equal(mock.calls.some(call => call.method === 'DELETE'), false);
    assert.ok(mock.calls.some(call => call.path === '/api/media/audio-1' && call.range === 'bytes=0-0'));
    // Only read-only Own Storage calls: no upload, delete or trash action.
    assert.equal(mock.calls.some(call => (call.path.startsWith('/api/files') || call.path.startsWith('/api/media/')) && call.method !== 'GET'), false);
    assert.ok(mock.calls.some(call => call.path === '/api/files'));
    const saved = await readJson(bucket, 'builder-draft.json');
    assert.equal(saved.draft.items.length, 3);
  } finally {
    mock.restore();
  }
});

test('Re-running Own Storage Sync never duplicates a song, movie or cover', async () => {
  const { bucket, env, token } = await setup([]);
  await seedLedger(bucket, [
    ownRecord('audio-1', 'Ponniyin Selvan/Thalaattu.mp3', 'song'),
    ownRecord('cover-1', 'Thalaattu.jpg', 'thumbnail'),
    ownRecord('audio-2', 'Kadal/Oru Thalai Ragam.mp3', 'song'),
  ]);
  const mock = ownSyncMock();
  try {
    await connectOwn(env, token);
    const first = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(first.data.added, 2);
    assert.equal(first.data.draft.items.length, 2);

    const second = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(second.response.status, 200);
    assert.equal(second.data.added, 0);
    assert.equal(second.data.verified, 0);
    assert.equal(second.data.total, 2);
    assert.equal(second.data.ownStorageItems, 2);
    assert.equal(second.data.draft.items.length, 2);
    assert.equal(second.data.draft.movies.length, 2);
    assert.equal(second.data.draft.revision, first.data.draft.revision);

    const third = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(third.data.added, 0);
    assert.equal(third.data.draft.items.length, 2);
    assert.equal((await readJson(bucket, 'builder-draft.json')).draft.items.length, 2);
  } finally {
    mock.restore();
  }
});

test('Own Storage Sync skips files already purged or sitting in Own Storage Trash', async () => {
  const { bucket, env, token } = await setup([]);
  await seedLedger(bucket, [
    ownRecord('audio-1', 'Folder One/Deleted Song.mp3', 'song'),
    ownRecord('audio-2', 'Folder Two/Trashed Song.mp3', 'song'),
  ]);
  await bucket.put('builder-trash.json', JSON.stringify({
    version: 1,
    items: [{
      id: 'trash-entry',
      item: { id: 'deleted-song' },
      files: [{ provider: 'own', objectId: 'audio-2', role: 'audio' }],
    }],
    purgedIds: [],
    purgedKeys: [],
    purgedOwnIds: ['audio-1'],
  }));
  const mock = ownSyncMock();
  try {
    await connectOwn(env, token);
    const sync = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(sync.response.status, 200);
    assert.equal(sync.data.scanned, 2);
    assert.equal(sync.data.added, 0);
    assert.equal(sync.data.ownStorageItems, 0);
    assert.deepEqual(sync.data.draft.items, []);
    assert.equal(sync.data.draft.movies.length, 0);
  } finally {
    mock.restore();
  }
});

test('Own Storage Sync requires an admin session and a connected API key', async () => {
  const { env, token } = await setup([]);
  const anonymous = await request(env, '/api/admin/own-storage/sync', 'POST', {});
  assert.equal(anonymous.response.status, 401);

  const mock = ownSyncMock();
  try {
    const disconnected = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(disconnected.response.status, 500);
    assert.match(disconnected.data.error, /not connected/i);
    assert.equal(mock.calls.length, 0);

    await connectOwn(env, token);
    const connected = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(connected.response.status, 200);
  } finally {
    mock.restore();
  }
});

test('Own Storage Sync prefers an active-file listing and keeps its paths and names', async () => {
  const { bucket, env, token } = await setup([]);
  await seedLedger(bucket, [ownRecord('ledger-only', 'Ledger Song.mp3', 'song')]);
  const mock = ownSyncMock({
    files: {
      items: [
        {
          object_id: 'api-1',
          name: 'Movie A/Song One.mp3',
          category: 'audio',
          url: `${OWN_BASE}/api/media/api-1`,
          size: 4096,
          content_type: 'audio/mpeg',
          created_at: '2026-02-03T04:05:06.000Z',
        },
        { object_id: 'api-cover', name: 'Song One.png', category: 'thumbnails' },
        { object_id: 'api-2', key: 'Album B/Track Two.mp3', category: 'songs' },
        { object_id: 'api-3', name: 'notes.txt', category: 'documents' },
      ],
    },
  });
  try {
    await connectOwn(env, token);
    const sync = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(sync.response.status, 200);
    assert.equal(sync.data.source, 'api');
    assert.equal(sync.data.scanned, 5);
    assert.equal(sync.data.warnings.join(' '), '');

    // Each listing entry becomes one item with its original path kept.
    const first = sync.data.draft.items.find(item => item.audioObjectId === 'api-1');
    assert.ok(first);
    assert.equal(first.name, 'Song One');
    assert.equal(first.category, 'Movie A');
    assert.equal(first.storagePath, 'Movie A');
    assert.equal(first.movie, 'Movie A');
    assert.equal(first.ownStorageFile.size, 4096);
    assert.equal(first.coverUrl, `${OWN_BASE}/api/media/api-cover`);
    assert.equal(first.coverObjectId, 'api-cover');

    const second = sync.data.draft.items.find(item => item.audioObjectId === 'api-2');
    assert.ok(second);
    assert.equal(second.name, 'Track Two');
    assert.equal(second.category, 'Album B');
    assert.equal(second.storagePath, 'Album B');

    // The ledger entry is merged with the listing instead of being dropped.
    const ledgerItem = sync.data.draft.items.find(item => item.audioObjectId === 'ledger-only');
    assert.ok(ledgerItem);
    assert.equal(ledgerItem.name, 'Ledger Song');
    assert.equal(ledgerItem.coverUrl, '');
    assert.equal(sync.data.draft.items.some(item => item.audioObjectId === 'api-3'), false);
    assert.equal(sync.data.added, 3);
    assert.equal(sync.data.verified, 3);
  } finally {
    mock.restore();
  }
});

test('Own Storage Sync leaves files that no longer play out of the library', async () => {
  const { bucket, env, token } = await setup([]);
  await seedLedger(bucket, [
    ownRecord('audio-live', 'Folder/Still There.mp3', 'song'),
    ownRecord('audio-gone', 'Folder/Gone Forever.mp3', 'song'),
  ]);
  const mock = ownSyncMock({ gone: new Set(['audio-gone']) });
  try {
    await connectOwn(env, token);
    const sync = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(sync.response.status, 200);
    assert.equal(sync.data.scanned, 2);
    assert.equal(sync.data.added, 1);
    assert.equal(sync.data.verified, 1);
    assert.equal(sync.data.truncated, false);
    assert.equal(sync.data.ownStorageItems, 1);
    assert.equal(sync.data.draft.items[0].audioObjectId, 'audio-live');
  } finally {
    mock.restore();
  }
});

test('Own Storage upload keeps the original song filename in the database and the API', async () => {
  const { bucket, env, token } = await setup([]);
  const mock = ownUploadMock({ sequence: ['up-1', 'up-2'] });
  try {
    await connectOwn(env, token);
    const first = await uploadOwnFile(env, token, { filename: 'Ponniyin Selvan - Thalaattu.mp3' });
    assert.equal(first.response.status, 200);
    assert.equal(first.data.success, true);
    assert.equal(first.data.filename, 'Ponniyin Selvan - Thalaattu.mp3');
    assert.equal(first.data.objectId, 'up-1');
    assert.equal(first.data.url, `${OWN_BASE}/api/media/up-1`);

    const second = await uploadOwnFile(env, token, { filename: 'Kadal - Oru Thalai Ragam.mp3' });
    assert.equal(second.response.status, 200);
    assert.equal(second.data.filename, 'Kadal - Oru Thalai Ragam.mp3');
    assert.equal(second.data.objectId, 'up-2');

    // The Own Storage service itself received the real filename too.
    const uploads = mock.calls.filter(call => call.path.startsWith('/api/upload/'));
    assert.deepEqual(uploads.map(call => call.sentName), [
      'Ponniyin Selvan - Thalaattu.mp3',
      'Kadal - Oru Thalai Ragam.mp3',
    ]);

    const ledger = await readJson(bucket, 'builder-media-records.json');
    assert.deepEqual(ledger.records.map(record => [record.object_id, record.filename]), [
      ['up-1', 'Ponniyin Selvan - Thalaattu.mp3'],
      ['up-2', 'Kadal - Oru Thalai Ragam.mp3'],
    ]);
    assert.equal(ledger.records.every(record => record.storage_provider === 'own'), true);

    // Cloudflare R2 keys were never created by an Own Storage upload.
    assert.equal([...bucket.objects.keys()].some(key => /^(audio|albums|songs|fm)\//.test(key)), false);
    assert.equal((await readJson(bucket, 'content-manifest.json')).data.songs.length, 0);
  } finally {
    mock.restore();
  }
});

test('Own Storage upload still records the song name when the multipart name is not the song', async () => {
  const { bucket, env, token } = await setup([]);
  const mock = ownUploadMock({ sequence: ['up-lost-name'] });
  try {
    await connectOwn(env, token);
    // The part filename a proxy or browser hands over ("blob") is not a song
    // name; the explicit filename field the Builder sends is what must win.
    const sent = await uploadOwnFile(env, token, { filename: 'blob', declared: 'Get Life Thaai.mp3' });
    assert.equal(sent.response.status, 200);
    assert.equal(sent.data.filename, 'Get Life Thaai.mp3');
    assert.equal(sent.data.objectId, 'up-lost-name');

    const ledger = await readJson(bucket, 'builder-media-records.json');
    assert.equal(ledger.records[0].filename, 'Get Life Thaai.mp3');
    assert.equal(mock.calls.filter(call => call.path.startsWith('/api/upload/'))[0].sentName, 'Get Life Thaai.mp3');
  } finally {
    mock.restore();
  }
});

test('Own Storage Sync never turns a generated object name into a song title', async () => {
  const { bucket, env, token } = await setup([]);
  await seedLedger(bucket, [ownRecord('gen-1', 'Ponniyin Selvan/Thalaattu.mp3', 'song')]);
  const mock = ownSyncMock({
    files: {
      items: [
        {
          object_id: 'gen-1',
          name: 'gen-1',
          category: 'audio',
          url: `${OWN_BASE}/api/media/gen-1`,
          content_type: 'audio/mpeg',
          size: 2048,
          created_at: '2026-03-04T05:06:07.000Z',
        },
        { object_id: 'gen-2', name: '1712345678901', category: 'audio', content_type: 'audio/mpeg' },
      ],
    },
  });
  try {
    await connectOwn(env, token);
    const sync = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(sync.response.status, 200);

    // The listing only echoes the object ID, so the ledger's uploaded filename wins.
    const first = sync.data.draft.items.find(item => item.audioObjectId === 'gen-1');
    assert.ok(first);
    assert.equal(first.name, 'Thalaattu');
    assert.equal(first.name.includes('gen-1'), false);
    assert.equal(first.category, 'Ponniyin Selvan');
    assert.equal(first.ownStorageFile.name, 'Ponniyin Selvan/Thalaattu.mp3');

    // Nothing recoverable: a neutral label, never the ID or the timestamp.
    const second = sync.data.draft.items.find(item => item.audioObjectId === 'gen-2');
    assert.ok(second);
    assert.equal(second.name, 'Own Storage song');
    assert.equal(second.name.includes('1712345678901'), false);
    assert.equal(second.name.includes('gen-2'), false);
  } finally {
    mock.restore();
  }
});

test('Own Storage Sync repairs song titles that became IDs or timestamps', async () => {
  const { bucket, env, token } = await setup([r2Song('song-r2', 'R2 Song')]);
  await seedLedger(bucket, [
    ownRecord('audio-broken', 'Kadal/Oru Thalai Ragam.mp3', 'song'),
    ownRecord('audio-ledger-broken', 'audio-ledger-broken.mp3', 'song'),
  ]);
  const saved = await readJson(bucket, 'builder-draft.json');
  saved.draft.items.push(
    {
      id: 'own-broken',
      name: '1712345678901',
      title: '1712345678901',
      mediaType: 'song',
      enabled: true,
      category: 'Tamil',
      coverUrl: '',
      streamUrl: `${OWN_BASE}/api/media/audio-broken`,
      audioStorageProvider: 'own',
      audioObjectId: 'audio-broken',
    },
    {
      id: 'own-good-name',
      name: 'Saamy',
      mediaType: 'song',
      enabled: true,
      category: 'Tamil',
      coverUrl: '',
      streamUrl: `${OWN_BASE}/api/media/audio-ledger-broken`,
      audioStorageProvider: 'own',
      audioObjectId: 'audio-ledger-broken',
    },
  );
  await bucket.put('builder-draft.json', JSON.stringify(saved));
  const mock = ownSyncMock();
  try {
    await connectOwn(env, token);
    const sync = await request(env, '/api/admin/own-storage/sync', 'POST', {}, token);
    assert.equal(sync.response.status, 200);
    assert.equal(sync.data.repaired, 1);

    const broken = sync.data.draft.items.find(item => item.id === 'own-broken');
    assert.equal(broken.name, 'Oru Thalai Ragam');
    assert.equal(broken.title, 'Oru Thalai Ragam');
    assert.equal(broken.audioObjectId, 'audio-broken');
    assert.equal(broken.streamUrl, `${OWN_BASE}/api/media/audio-broken`);

    const healthy = sync.data.draft.items.find(item => item.id === 'own-good-name');
    assert.equal(healthy.name, 'Saamy');

    // The ledger recovers its original filename from the draft, so the next
    // sync imports a readable title as well. No stored object is renamed.
    const ledger = await readJson(bucket, 'builder-media-records.json');
    const recovered = ledger.records.find(record => record.object_id === 'audio-ledger-broken');
    assert.equal(recovered.filename, 'Saamy.mp3');
    const untouched = ledger.records.find(record => record.object_id === 'audio-broken');
    assert.equal(untouched.filename, 'Kadal/Oru Thalai Ragam.mp3');

    // Cloudflare R2 and the published site are untouched, and the repair only
    // writes this Builder's own documents — never the storage service.
    const r2 = sync.data.draft.items.find(item => item.id === 'song-r2');
    assert.equal(r2.streamUrl, '/api/media/audio/song-r2.mp3');
    assert.equal(await bucket.head('audio/song-r2.mp3') !== null, true);
    assert.equal((await readJson(bucket, 'content-manifest.json')).data.songs.length, 1);
    assert.equal(mock.calls.some(call => call.method !== 'GET' &&
      (call.path.startsWith('/api/files') || call.path.startsWith('/api/media/') || call.path.startsWith('/api/trash'))), false);
  } finally {
    mock.restore();
  }
});
