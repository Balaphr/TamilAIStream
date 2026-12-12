// ============================================================================
// server.js — HTTP control API + media route
// All /api/* routes require Authorization: Bearer <ADMIN_TOKEN>. /health is open.
// ============================================================================

import { existsSync, statSync, createReadStream } from 'fs';
import { config } from './config.js';
import {
  verifyAdminToken, rateLimit, safeJoin,
} from './security.js';
import { createScheduler } from './scheduler.js';
import { createFolderStorage, createApiStorage } from './storage/index.js';
import { createLibrary } from './builder/library.js';

function json(status, body, extraHeaders = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    statusCode: status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', ...extraHeaders },
    body: payload,
  };
}

function parseToken(req) {
  const auth = req.headers['authorization'] || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

// Read a Node IncomingMessage body with a 256 KB cap.
function readReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 256 * 1024) {
        req.destroy();
        reject(new Error('Request body too large (max 256 KB).'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function authedHandler(handler) {
  return async (req, res) => {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
    const rl = rateLimit(ip);
    if (!rl.allowed) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(rl.retryAfter) });
      res.end(JSON.stringify({ error: 'Too many requests. Retry after ' + rl.retryAfter + 's.' }));
      return;
    }
    if (!verifyAdminToken(parseToken(req))) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Admin authentication required' }));
      return;
    }
    await handler(req, res);
  };
}

export function createServer(sync, scheduler, storage, library) {
  return async (req, res) => {
    const url = new URL(req.url || '', 'http://localhost');
    const path = url.pathname;
    const method = req.method;
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';

    // ---- rate limit every route ----
    const rl = rateLimit(ip);
    if (!rl.allowed) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(rl.retryAfter) });
      res.end(JSON.stringify({ error: 'Too many requests. Retry after ' + rl.retryAfter + 's.' }));
      return;
    }

    // ---- CORS preflight ----
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    // ---- /health (open) ----
    if (path === '/health' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'tamilai-autosync' }));
      return;
    }

    // ---- /api/media/:hash.:ext (media serving, folder mode; CORS) ----
    const mediaMatch = path.match(/^\/api\/media\/([^\/]+)\.([a-zA-Z0-9]+)$/);
    if (mediaMatch && method === 'GET') {
      let [, objectId, ext] = mediaMatch;
      try {
        objectId = decodeURIComponent(objectId);
        ext = decodeURIComponent(ext);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid media id.' }));
        return;
      }
      if (
        !objectId ||
        objectId.includes('/') ||
        objectId.includes('\\') ||
        objectId.includes('\0') ||
        !/^[a-zA-Z0-9]+$/.test(ext)
      ) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid media id.' }));
        return;
      }
      try { safeJoin('', objectId); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid media id.' }));
        return;
      }
      let file = null;
      try {
        file = storage.mediaFilePath ? storage.mediaFilePath(objectId, ext) : null;
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid media id.' }));
        return;
      }
      if (file && existsSync(file)) {
        const stat = statSync(file);
        const type = ext === 'wav' ? 'audio/wav' : ext === 'png' ? 'image/png' : 'application/octet-stream';
        const stream = createReadStream(file);
        res.writeHead(200, {
          'Content-Type': type, 'Content-Length': stat.size,
          'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=31536000, immutable',
        });
        stream.pipe(res);
        stream.on('error', () => { if (!res.writableEnded) { res.writeHead(500); res.end(); } });
        return;
      }
      const mediaUrl = storage.mediaUrl ? storage.mediaUrl(objectId, ext) : null;
      if (mediaUrl) {
        res.writeHead(302, { 'Location': mediaUrl, 'Access-Control-Allow-Origin': '*' });
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Media not found.' }));
      return;
    }

    // ---- require auth for everything under /api ----
    if (!path.startsWith('/api')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found.' }));
      return;
    }

    const handler = authedHandler(async (req, res) => {
      const u = new URL(req.url || '', 'http://localhost');
      const p = u.pathname;
      const m = req.method;
      // GET /api/status
      if (p === '/api/status' && m === 'GET') {
        const st = scheduler.status();
        let storageCfg = { mode: config.STORAGE_MODE };
        if (config.STORAGE_MODE === 'folder') storageCfg.folder = config.STORAGE_FOLDER;
        else {
          storageCfg.mediaApiUrl = config.MEDIA_API_URL;
          storageCfg.mediaApiToken = config.MEDIA_API_TOKEN ? '***masked***' : '';
          storageCfg.builderApiUrl = config.BUILDER_API_URL;
          storageCfg.builderApiToken = config.BUILDER_API_TOKEN ? '***masked***' : '';
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true, sourceMode: config.SOURCE_MODE, autoPublish: config.AUTO_PUBLISH,
          firstRunWindowDays: config.FIRST_RUN_WINDOW_DAYS, syncIntervalMinutes: config.SYNC_INTERVAL_MINUTES,
          rightsConfirmed: config.RIGHTS_CONFIRMED, storage: storageCfg, scheduler: st,
        }));
        return;
      }

      // POST /api/automation/start
      if (p === '/api/automation/start' && m === 'POST') {
        const started = scheduler.start();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...started }));
        return;
      }

      // POST /api/automation/stop
      if (p === '/api/automation/stop' && m === 'POST') {
        const stopped = scheduler.stop();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...stopped }));
        return;
      }

      // POST /api/sync
      if (p === '/api/sync' && m === 'POST') {
        const result = await scheduler.runNow();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...result }));
        return;
      }

      // GET /api/songs
      if (p === '/api/songs' && m === 'GET') {
        const songs = await library.listSongs();
        const releases = await library.getNewReleases();
        const withStatus = songs.map(s => ({
          ...s,
          online: s.status === 'published' && s.enabled !== false,
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, songs: withStatus, newReleases: releases, count: songs.length }));
        return;
      }

      // POST /api/songs/publish-selected  { ids: [...] } — publish only these.
      if (p === '/api/songs/publish-selected' && m === 'POST') {
        let body = {};
        try { body = JSON.parse((await readReqBody(req)).toString('utf8')); } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON body.' }));
          return;
        }
        const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean).map(String) : [];
        if (!ids.length) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'ids[] is required.' }));
          return;
        }
        if (ids.length > 200) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'At most 200 songs per request.' }));
          return;
        }
        const published = [], failed = [];
        for (const id of ids) {
          try {
            const entry = await library.publishSong(id);
            published.push(entry.sourceId);
          } catch (error) {
            failed.push({ id, error: error.message });
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, published, failed }));
        return;
      }

      // POST /api/songs/:id/publish | /unpublish
      const songAction = p.match(/^\/api\/songs\/([^/]+)\/(publish|unpublish)$/);
      if (songAction && m === 'POST') {
        const songId = decodeURIComponent(songAction[1]);
        const action = songAction[2];
        try {
          const entry = action === 'publish'
            ? await library.publishSong(songId)
            : await library.unpublishSong(songId);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, song: { ...entry, online: entry.status === 'published' && entry.enabled !== false } }));
        } catch (error) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: error.message }));
        }
        return;
      }

      // POST /api/storage/connect
      if (p === '/api/storage/connect' && m === 'POST') {
        let body = {};
        try { body = JSON.parse((await readReqBody(req)).toString('utf8')); } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON body.' }));
          return;
        }
        const { mode, folder, publicBaseUrl, mediaApiUrl, mediaApiToken, builderApiUrl, builderApiToken } = body;
        if (!mode || !['folder', 'api'].includes(mode)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'mode must be "folder" or "api".' }));
          return;
        }
        if (mode === 'folder' && !folder) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'folder is required for folder mode.' }));
          return;
        }
        if (mode === 'folder') {
          Object.assign(storage, createFolderStorage({ folder, publicBaseUrl: publicBaseUrl || config.PUBLIC_BASE_URL }));
          Object.assign(library, createLibrary({ mode: 'folder', folder, publicBaseUrl: publicBaseUrl || config.PUBLIC_BASE_URL }));
        } else {
          Object.assign(storage, createApiStorage({ mediaApiUrl, mediaApiToken, publicBaseUrl: publicBaseUrl || config.PUBLIC_BASE_URL }));
          Object.assign(library, createLibrary({ mode: 'api', builderApiUrl, builderApiToken, publicBaseUrl: publicBaseUrl || config.PUBLIC_BASE_URL }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mode, configured: true }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'API route not found.' }));
    });

    await handler(req, res);
  };
}

