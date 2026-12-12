// ============================================================================
// builder/library.js — library entries (draft → publish)
// Folder mode (default): maintains library/library.json inside the connected
// Own Storage folder. Each song keeps an independent status, so publishing one
// song never touches the Builder's draft and never publishes all drafts.
//
// API mode: delegates to the Builder's real routes
//   PUT   {BUILDER_API_URL}/draft    (replace whole draft)
//   POST  {BUILDER_API_URL}/publish  (publish whole draft)
// NOTE: the Builder's /publish is all-or-nothing over the draft. To honour the
// "publish only the songs this service created — never all drafts" guarantee,
// folder mode is recommended. API mode single-song publish is best-effort.
// ============================================================================

// Builder song schema (maps to mapManifestItemToBuilder in the Builder Worker):
// title/name, artist, movie, director(musicDirector), singer, language,
// genre/category, year, decade(era), duration, streamUrl(audio),
// coverUrl(thumbnail), lyrics, enabled(visibility), sectionId(homepage section),
// featuredRank(feature order), sourceId, plus status / createdAt / publishedAt.

import { promises as fs } from 'fs';

const AUTOSYNC_SOURCE = 'autosync';
const NEW_RELEASES_SECTION = 'new-releases';

export function createLibrary({ mode, folder, builderApiUrl, builderApiToken, publicBaseUrl }) {
  if (mode === 'api') return createApiLibrary({ builderApiUrl, builderApiToken, publicBaseUrl });
  return createFolderLibrary({ folder, publicBaseUrl });
}

// ---------------------------------------------------------------------------
// Folder mode — independent library.json (single-song publish is safe)
// ---------------------------------------------------------------------------
function createFolderLibrary({ folder, publicBaseUrl }) {
  const libraryFile = folder + '/library/library.json';

  async function load() {
    try {
      const text = await fs.readFile(libraryFile, 'utf8');
      const data = JSON.parse(text);
      if (!data || !Array.isArray(data.items)) return { version: 1, items: [] };
      return data;
    } catch {
      return { version: 1, items: [] };
    }
  }

  async function save(library) {
    await fs.mkdir(folder + '/library', { recursive: true });
    await fs.writeFile(libraryFile, JSON.stringify(library, null, 2), 'utf8');
    return library;
  }

  return {
    mode: 'folder',
    async loadLibrary() { return load(); },
    async saveLibrary(library) { return save(library); },

    async addDraft(song, media) {
      const library = await load();
      const songId = song.sourceId || song.id;
      const existing = library.items.find(i => (i.sourceId || i.id) === songId && i.source === AUTOSYNC_SOURCE);
      if (existing) return existing;
      const entry = {
        id: song.sourceId || song.id,
        title: song.title,
        artist: song.artist,
        movie: song.movie,
        musicDirector: song.musicDirector,
        singer: song.singer,
        language: song.language,
        genre: song.genre,
        year: song.year,
        era: song.era,
        duration: song.duration,
        audio: media.audio ? { url: media.audio.url, objectId: media.audio.objectId, size: media.audio.size, contentType: media.audio.contentType } : null,
        thumbnail: media.cover ? { url: media.cover.url, objectId: media.cover.objectId, size: media.cover.size, contentType: media.cover.contentType } : null,
        lyrics: song.lyrics || '',
        visibility: 'hidden',
        section: NEW_RELEASES_SECTION,
        featureOrder: 0,
        sourceId: song.sourceId,
        source: AUTOSYNC_SOURCE,
        fingerprint: song.fingerprint,
        status: 'draft',
        createdAt: song.createdAt || new Date().toISOString(),
        publishedAt: null,
      };
      library.items.push(entry);
      await save(library);
      return entry;
    },

    async publishSong(songId) {
      const library = await load();
      const matches = library.items.filter(i => i.sourceId === songId || i.id === songId);
      const entry = matches[0];
      if (!entry) throw new Error('Song not found in library.');
      if (entry.source !== AUTOSYNC_SOURCE) {
        throw new Error('Refusing to publish a song not created by this service.');
      }
      const publishedAt = new Date().toISOString();
      for (const match of matches.filter(i => i.source === AUTOSYNC_SOURCE)) {
        match.status = 'published';
        match.visibility = 'visible';
        match.enabled = true;
        match.publishedAt = publishedAt;
        match.section = match.section || NEW_RELEASES_SECTION;
      }
      await save(library);
      return entry;
    },

    async unpublishSong(songId) {
      const library = await load();
      const matches = library.items.filter(i => i.sourceId === songId || i.id === songId);
      const entry = matches[0];
      if (!entry) throw new Error('Song not found in library.');
      if (entry.source !== AUTOSYNC_SOURCE) {
        throw new Error('Refusing to unpublish a song not created by this service.');
      }
      for (const match of matches.filter(i => i.source === AUTOSYNC_SOURCE)) {
        match.status = 'draft';
        match.visibility = 'hidden';
        match.enabled = false;
        match.publishedAt = null;
      }
      await save(library);
      return entry;
    },

    async listSongs() { return (await load()).items.filter(i => i.source === AUTOSYNC_SOURCE); },
    async allSongs() { return (await load()).items; },

    async getNewReleases() {
      const items = await this.listSongs();
      return items
        .filter(i => i.status === 'published' && i.enabled !== false)
        .sort((a, b) => new Date(b.publishedAt || b.createdAt) - new Date(a.publishedAt || a.createdAt));
    },

    async isOwned(songId) {
      const library = await load();
      return Boolean(library.items.find(i => (i.sourceId === songId || i.id === songId) && i.source === AUTOSYNC_SOURCE));
    },

    mediaUrl(objectId, ext) {
      const base = (publicBaseUrl || '').replace(/\/$/, '');
      return base + '/api/media/' + objectId + '.' + ext;
    },
  };
}

// ---------------------------------------------------------------------------
// API mode — Builder routes (draft replace + whole-draft publish)
// ---------------------------------------------------------------------------
function createApiLibrary({ builderApiUrl, builderApiToken, publicBaseUrl }) {
  const base = (builderApiUrl || '').replace(/\/$/, '');

  async function request(path, init = {}) {
    const headers = { 'Accept': 'application/json', ...init.headers };
    if (builderApiToken) headers['Authorization'] = 'Bearer ' + builderApiToken;
    const res = await fetch(base + path, { ...init, headers, redirect: 'manual' });
    let data;
    try { data = await res.json(); } catch { data = {}; }
    if (!res.ok) throw new Error('Builder API ' + path + ' failed (HTTP ' + res.status + '): ' + (data.error || res.statusText));
    return data;
  }

  async function readDraft() {
    const data = await request('/draft', { method: 'GET' });
    return data && data.draft ? data.draft : { items: [], settings: {}, revision: 0 };
  }

  async function writeDraft(draft) {
    return request('/draft', { method: 'PUT', body: JSON.stringify(draft) });
  }

  return {
    mode: 'api',
    async loadLibrary() {
      const draft = await readDraft();
      return { version: 1, items: Array.isArray(draft.items) ? draft.items : [], revision: draft.revision };
    },
    async saveLibrary(library) {
      const draft = await readDraft();
      const ownedIds = new Set(library.items.map(i => i.sourceId));
      const existing = Array.isArray(draft.items) ? draft.items : [];
      const others = existing.filter(i => !(i.source === AUTOSYNC_SOURCE || ownedIds.has(i.sourceId)));
      const merged = [...others, ...library.items];
      await writeDraft({ ...draft, settings: draft.settings || {}, items: merged });
      return library;
    },

    async addDraft(song, media) {
      const library = await this.loadLibrary();
      const entry = {
        id: song.sourceId || song.id,
        title: song.title,
        artist: song.artist,
        movie: song.movie,
        musicDirector: song.musicDirector,
        singer: song.singer,
        language: song.language,
        genre: song.genre,
        year: song.year,
        era: song.era,
        duration: song.duration,
        audio: media.audio ? { url: media.audio.url, objectId: media.audio.objectId, size: media.audio.size, contentType: media.audio.contentType } : null,
        thumbnail: media.cover ? { url: media.cover.url, objectId: media.cover.objectId, size: media.cover.size, contentType: media.cover.contentType } : null,
        lyrics: song.lyrics || '',
        visibility: 'hidden',
        section: NEW_RELEASES_SECTION,
        featureOrder: 0,
        sourceId: song.sourceId,
        source: AUTOSYNC_SOURCE,
        fingerprint: song.fingerprint,
        status: 'draft',
        createdAt: song.createdAt || new Date().toISOString(),
        publishedAt: null,
      };
      library.items.push(entry);
      await this.saveLibrary(library);
      return entry;
    },

    async publishSong(songId) {
      // The Builder publishes the whole draft. We only mark this service's own
      // songs; the admin triggers /publish separately. Folder mode gives a true
      // per-song publish that never touches unrelated drafts.
      const library = await this.loadLibrary();
      const entry = library.items.find(i => (i.sourceId === songId || i.id === songId) && i.source === AUTOSYNC_SOURCE);
      if (!entry) throw new Error('Song not found or not owned by this service.');
      entry.status = 'published';
      entry.visibility = 'visible';
      entry.enabled = true;
      entry.publishedAt = new Date().toISOString();
      await this.saveLibrary(library);
      return entry;
    },

    async unpublishSong(songId) {
      const library = await this.loadLibrary();
      const entry = library.items.find(i => (i.sourceId === songId || i.id === songId) && i.source === AUTOSYNC_SOURCE);
      if (!entry) throw new Error('Song not found or not owned by this service.');
      entry.status = 'draft';
      entry.visibility = 'hidden';
      entry.enabled = false;
      entry.publishedAt = null;
      await this.saveLibrary(library);
      return entry;
    },

    async listSongs() {
      const library = await this.loadLibrary();
      return library.items.filter(i => i.source === AUTOSYNC_SOURCE);
    },
    async allSongs() {
      const library = await this.loadLibrary();
      return library.items;
    },
    async getNewReleases() {
      const items = await this.listSongs();
      return items.filter(i => i.status === 'published' && i.enabled !== false)
        .sort((a, b) => new Date(b.publishedAt || b.createdAt) - new Date(a.publishedAt || a.createdAt));
    },
    async isOwned(songId) {
      const library = await this.loadLibrary();
      return Boolean(library.items.find(i => (i.sourceId === songId || i.id === songId) && i.source === AUTOSYNC_SOURCE));
    },
    mediaUrl(objectId, ext) {
      const baseUrl = (publicBaseUrl || base).replace(/\/$/, '');
      return baseUrl + '/api/media/' + objectId + '.' + ext;
    },
  };
}

