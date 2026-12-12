// ============================================================================
// test/smoke.js — end-to-end smoke test (npm test)
// Runs in a temp workspace. Asserts:
//   setup bootstraps; first sync imports exactly 6 in-window demo songs and
//   skips the 2 out-of-window ones; second sync re-imports nothing (dedupe);
//   WAV/PNG media are structurally valid; HTTP API enforces auth (401 without
//   token), blocks path traversal (/api/media/..%2F..%2F.env), serves media
//   with CORS, and round-trips storage/connect.
// ============================================================================

import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { createServer as httpCreateServer } from 'http';

const ADMIN_TOKEN = 'smoke-test-token-0123456789abcdefghij';

(async () => {
  // Start from a clean state file (package data/ persists across runs).
  const pkgRoot = fileURLToPath(new URL('../', import.meta.url));
  rmSync(join(pkgRoot, 'data', 'state.json'), { recursive: false, force: true });

  const root = join(tmpdir(), 'tamilai-autosync-test-' + Date.now());
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });

  process.env.SOURCE_MODE = 'demo';
  process.env.STORAGE_MODE = 'folder';
  process.env.STORAGE_FOLDER = dataDir;
  process.env.PUBLIC_BASE_URL = 'http://localhost:1';
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;
  process.env.FIRST_RUN_WINDOW_DAYS = '30';
  process.env.AUTO_PUBLISH = 'false';
  process.env.SYNC_INTERVAL_MINUTES = '360';
  process.env.LOG_LEVEL = 'error';

  const { config, validateConfig } = await import('../src/config.js');
  const { setAdminToken } = await import('../src/security.js');
  const { createFolderStorage } = await import('../src/storage/folder.js');
  const { createLibrary } = await import('../src/builder/library.js');
  const { createSync } = await import('../src/pipeline/sync.js');

  const problems = validateConfig();
  if (problems.length) throw new Error('Config invalid: ' + problems.join('; '));
  setAdminToken(config.ADMIN_TOKEN);

  let failures = 0;
  function assert(cond, msg) {
    if (!cond) { failures += 1; console.error('FAIL:', msg); }
    else console.log('ok:', msg);
  }

  assert(config.ADMIN_TOKEN === ADMIN_TOKEN, 'ADMIN_TOKEN configured');
  assert(config.STORAGE_MODE === 'folder' && config.SOURCE_MODE === 'demo', 'demo + folder mode');

  const storage = createFolderStorage({ folder: dataDir, publicBaseUrl: config.PUBLIC_BASE_URL });
  const library = createLibrary({ mode: 'folder', folder: dataDir, publicBaseUrl: config.PUBLIC_BASE_URL });
  const sync = createSync({ storage, library });

  const run1 = await sync.run();
  assert(run1.new === 6, 'first sync imports exactly 6 new songs (got ' + run1.new + ')');
  assert(run1.skipped.filter(s => s.reason === 'out-of-window').length === 2, 'first sync skips 2 out-of-window songs');
  assert(run1.inWindow === 6, '6 in-window releases');

  const run2 = await sync.run();
  assert(run2.new === 0, 'second sync imports 0 new (incremental + dedupe holds)');

  const songs = await library.listSongs();
  assert(songs.length === 6, 'library has 6 songs');
  let wavOk = 0, pngOk = 0;
  for (const song of songs) {
    if (song.audio && song.audio.objectId) {
      const buf = storage.readFile(song.audio.objectId, 'wav');
      const { isValidWav } = await import('../src/util/wav.js');
      if (buf && isValidWav(buf)) wavOk += 1;
    }
    if (song.thumbnail && song.thumbnail.objectId) {
      const buf = storage.readFile(song.thumbnail.objectId, 'png');
      const { isValidPng } = await import('../src/util/png.js');
      if (buf && isValidPng(buf)) pngOk += 1;
    }
  }
  assert(wavOk === 6, '6 valid WAV files');
  assert(pngOk === 6, '6 valid PNG files');
  // HTTP API: auth, path traversal, CORS, storage/connect round-trip
  const { createScheduler } = await import('../src/scheduler.js');
  const { createServer } = await import('../src/server.js');
  const scheduler = createScheduler(sync);
  const handler = createServer(sync, scheduler, storage, library);
  const server = httpCreateServer(handler);
  await new Promise(res => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  const fetchAuth = async (path, init = {}) => {
    const headers = { ...(init.headers || {}) };
    if (init.token) headers['Authorization'] = 'Bearer ' + init.token;
    return fetch(base + path, { ...init, headers, redirect: 'manual' });
  };

  const statusNoToken = await fetch(base + '/api/status', { headers: {}, redirect: 'manual' });
  assert(statusNoToken.status === 401, '/api/status without token -> 401 (got ' + statusNoToken.status + ')');

  const statusOk = await fetchAuth('/api/status', { token: ADMIN_TOKEN });
  assert(statusOk.status === 200, '/api/status with token -> 200 (got ' + statusOk.status + ')');

  const traversal = await fetch(base + '/api/media/%2E%2E%2F%2E%2E%2F.env', { redirect: 'manual' });
  assert(traversal.status === 400 || traversal.status === 404, '/api/media path traversal blocked (got ' + traversal.status + ')');

  const song = songs[0];
  const hash = song.audio.objectId;
  const mediaRes = await fetch(base + '/api/media/' + hash + '.wav', { redirect: 'manual' });
  assert(mediaRes.status === 200, 'media served with 200 (got ' + mediaRes.status + ')');
  assert(String(mediaRes.headers.get('access-control-allow-origin')) === '*', 'media served with CORS Access-Control-Allow-Origin: *');

  const connectRes = await fetchAuth('/api/storage/connect', {
    token: ADMIN_TOKEN, method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'folder', folder: dataDir, publicBaseUrl: config.PUBLIC_BASE_URL }),
  });
  assert(connectRes.status === 200, 'storage/connect round-trip -> 200 (got ' + connectRes.status + ')');

  const releases = await library.getNewReleases();
  assert(releases.length === 0, 'New Releases empty before publishing (got ' + releases.length + ')');

  const first = songs[0];
  const published = await library.publishSong(first.sourceId);
  assert(published.status === 'published', 'published song status = published');
  const after = await library.getNewReleases();
  assert(after.length === 1, 'one song in New Releases after publishing one (got ' + after.length + ')');
  const others = await library.listSongs();
  const stillDrafts = others.filter(s => s.sourceId !== first.sourceId && s.status === 'draft').length;
  assert(stillDrafts === 5, 'other 5 songs remain drafts (got ' + stillDrafts + ')');

  server.close();
  rmSync(root, { recursive: true, force: true });

  console.log('');
  if (failures === 0) {
    console.log('SMOKE TEST PASSED');
    process.exit(0);
  }
  console.error('SMOKE TEST FAILED (' + failures + ' assertion(s))');
  process.exit(1);
})();

