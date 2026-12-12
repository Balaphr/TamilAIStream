// ============================================================================
// pipeline/sync.js — fetch → filter → dedupe → store → publish
// Adapters (storage + library) are swapped by mode; the pipeline is unchanged.
// ============================================================================

import { createFolderStorage, createApiStorage } from '../storage/index.js';
import { createLibrary } from '../builder/library.js';
import { computeFingerprint } from '../util/fingerprint.js';
import { readJson, writeJson, ensureDir } from '../store.js';
import { config } from '../config.js';

const STATE_FILE = 'data/state.json';
const order = { error: 0, warn: 1, info: 2, debug: 3 };
const log = (level, ...args) => {
  if (order[level] <= (order[config.LOG_LEVEL || 'info'] || 2)) console.log(`[autosync][${level}]`, ...args);
};

export function createSync(deps = {}) {
  const storage = deps.storage || createStorageFromConfig();
  const library = deps.library || createLibraryFromConfig();

  function createStorageFromConfig() {
    if (config.STORAGE_MODE === 'api') {
      return createApiStorage({
        mediaApiUrl: config.MEDIA_API_URL,
        mediaApiToken: config.MEDIA_API_TOKEN,
        publicBaseUrl: config.PUBLIC_BASE_URL,
      });
    }
    return createFolderStorage({ folder: config.STORAGE_FOLDER, publicBaseUrl: config.PUBLIC_BASE_URL });
  }

  function createLibraryFromConfig() {
    return createLibrary({
      mode: config.STORAGE_MODE,
      folder: config.STORAGE_FOLDER,
      builderApiUrl: config.BUILDER_API_URL,
      builderApiToken: config.BUILDER_API_TOKEN,
      publicBaseUrl: config.PUBLIC_BASE_URL,
    });
  }

  async function readState() { return readJson(STATE_FILE, { version: 1, lastRunAt: null, imported: [] }); }
  async function writeState(state) { return writeJson(STATE_FILE, state); }

  function fingerprintFor(release) {
    return computeFingerprint({ title: release.title, movie: release.movie, artist: release.artist, singer: release.singer });
  }

  function inWindow(release, state) {
    const released = new Date(release.releasedAt);
    if (isNaN(released.getTime())) return false;
    if (!state.lastRunAt) {
      const cutoff = new Date(); cutoff.setUTCDate(cutoff.getUTCDate() - config.FIRST_RUN_WINDOW_DAYS);
      return released >= cutoff;
    }
    return released > new Date(state.lastRunAt);
  }

  async function fetchReleases() {
    if (config.SOURCE_MODE === 'feed') {
      const { fetchFeedReleases } = await import('../sources/feed.js');
      return fetchFeedReleases();
    }
    const { fetchDemoReleases } = await import('../sources/demo.js');
    return fetchDemoReleases();
  }

  async function importRelease(release) {
    const fingerprint = computeFingerprint(release);
    const audio = await storage.uploadAudio(release.audioBuffer, release.sourceId + '.wav', release.audioHash);
    const cover = await storage.uploadCover(release.coverBuffer, release.sourceId + '.png', release.coverHash);
    const song = {
      sourceId: release.sourceId, source: release.source, title: release.title,
      artist: release.artist, movie: release.movie, musicDirector: release.musicDirector,
      singer: release.singer, language: release.language, genre: release.genre,
      year: release.year, era: release.era, duration: release.duration,
      lyrics: release.lyrics || '', releasedAt: release.releasedAt, fingerprint,
    };
    const entry = await library.addDraft(song, { audio, cover });
    let published = null;
    if (config.AUTO_PUBLISH) { published = await library.publishSong(entry.sourceId); log('info', 'Auto-published', entry.sourceId); }
    return { entry, audio, cover, published };
  }

  async function run() {
    const state = await readState();
    log('info', 'Sync started. Source:', config.SOURCE_MODE, 'Storage:', config.STORAGE_MODE);
    const releases = await fetchReleases();
    log('info', 'Fetched', releases.length, 'releases.');

    const importedIds = new Set(state.imported.map(i => i.sourceId));
    const importedFps = new Set(state.imported.map(i => i.fingerprint));
    const results = { fetched: releases.length, inWindow: 0, new: 0, skipped: [], imported: [] };

    for (const release of releases) {
      if (!inWindow(release, state)) { results.skipped.push({ sourceId: release.sourceId, title: release.title, reason: 'out-of-window' }); continue; }
      results.inWindow += 1;
      if (importedIds.has(release.sourceId)) { results.skipped.push({ sourceId: release.sourceId, title: release.title, reason: 'duplicate-sourceId' }); continue; }
      const fp = fingerprintFor(release);
      if (importedFps.has(fp)) { results.skipped.push({ sourceId: release.sourceId, title: release.title, reason: 'duplicate-fingerprint' }); continue; }
      try {
        const result = await importRelease(release);
        state.imported.push({ sourceId: release.sourceId, fingerprint: fp, songId: result.entry.id, importedAt: new Date().toISOString() });
        importedIds.add(release.sourceId); importedFps.add(fp);
        results.new += 1;
        results.imported.push({ sourceId: result.entry.sourceId, title: result.entry.title, status: result.entry.status });
        log('info', 'Imported', result.entry.sourceId, '->', result.entry.status);
      } catch (error) {
        log('error', 'Failed', release.sourceId, error.message);
        results.skipped.push({ sourceId: release.sourceId, title: release.title, reason: 'import-error: ' + error.message });
      }
    }

    state.lastRunAt = new Date().toISOString();
    await writeState(state);
    log('info', 'Sync complete. New:', results.new, 'Skipped:', results.skipped.length);
    return { ...results, state };
  }

  return { run, readState, importRelease };
}
