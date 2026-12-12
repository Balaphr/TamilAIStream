// ============================================================================
// storage/api.js — Own Storage / Builder API adapter (remote host)
// Uploads media via the Builder's Own Storage upload route:
//   POST {MEDIA_API_URL}/own-storage/upload  (multipart: file + category)
// Adapted to the Builder's real routes (see src/index.js of the Builder):
//   POST /api/admin/own-storage/upload  -> returns { url, objectId, ... }
// No new storage provider; the Builder's Own Storage is the single source of truth.
// ============================================================================

import { safeJoin } from '../security.js';

export function createApiStorage({ mediaApiUrl, mediaApiToken, publicBaseUrl }) {
  const base = (mediaApiUrl || '').replace(/\/$/, '');

  function headers() {
    const h = {};
    if (mediaApiToken) h['x-api-key'] = mediaApiToken;
    h['Accept'] = 'application/json';
    return h;
  }

  async function upload(kind, buffer, filename, hash) {
    // category mapping: song/audio for audio, thumbnail/images for covers.
    const category = kind === 'audio' ? 'song' : 'thumbnail';
    const form = new FormData();
    form.append('file', new Blob([buffer]), filename || hash + '.' + kind);
    form.append('category', category);

    let response;
    try {
      response = await fetch(base + '/own-storage/upload', {
        method: 'POST',
        headers: headers(),
        body: form,
        redirect: 'manual',
      });
    } catch (error) {
      throw new Error('Could not reach Builder Own Storage upload: ' + error.message);
    }

    if (!response.ok) {
      let detail = '';
      try { detail = (await response.json()).error || ''; } catch { detail = response.statusText; }
      throw new Error('Builder Own Storage upload failed (HTTP ' + response.status + '): ' + detail);
    }

    let data;
    try { data = await response.json(); } catch {
      throw new Error('Builder Own Storage upload returned an unreadable response.');
    }
    if (!data || !data.success) {
      throw new Error('Builder Own Storage upload was not successful.');
    }

    return {
      objectId: String(data.objectId || hash),
      url: String(data.url || ''),
      size: buffer.length,
      contentType: kind === 'audio' ? 'audio/wav' : 'image/png',
      category,
    };
  }

  function mediaUrl(objectId, ext) {
    const baseUrl = (publicBaseUrl || base).replace(/\/$/, '');
    return baseUrl + '/api/media/' + objectId + '.' + ext;
  }

  return {
    mode: 'api',
    uploadAudio: upload.bind(null, 'audio'),
    uploadCover: upload.bind(null, 'cover'),
    mediaUrl,
  };
}
