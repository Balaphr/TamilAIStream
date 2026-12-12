// ============================================================================
// storage/folder.js — Own Storage folder adapter (same-host / local folder)
// Writes audio/<sha256>.wav, covers/<sha256>.png and library/library.json
// inside the connected folder. No Cloudflare R2, no extra provider.
// ============================================================================

import {
  writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, statSync
} from 'fs';
import { safeJoin } from '../security.js';
import { sha256Buffer } from '../util/helpers.js';

export function createFolderStorage({ folder, publicBaseUrl }) {
  const root = folder;
  const audioDir = root + '/audio';
  const coverDir = root + '/covers';
  const libraryFile = root + '/library/library.json';

  mkdirSync(root, { recursive: true });
  mkdirSync(audioDir, { recursive: true });
  mkdirSync(coverDir, { recursive: true });
  mkdirSync(root + '/library', { recursive: true });

  function objectPath(dir, hash, ext) {
    return safeJoin(dir, hash + '.' + ext);
  }

  function publicUrl(objectId, ext) {
    const base = (publicBaseUrl || '').replace(/\/$/, '');
    return base + '/api/media/' + objectId + '.' + ext;
  }

  return {
    mode: 'folder',
    root,

    uploadAudio(buffer, filename, hash) {
      const path = objectPath(audioDir, hash, 'wav');
      writeFileSync(path, buffer);
      return {
        objectId: hash,
        path,
        url: publicUrl(hash, 'wav'),
        size: buffer.length,
        contentType: 'audio/wav',
      };
    },

    uploadCover(buffer, filename, hash) {
      const path = objectPath(coverDir, hash, 'png');
      writeFileSync(path, buffer);
      return {
        objectId: hash,
        path,
        url: publicUrl(hash, 'png'),
        size: buffer.length,
        contentType: 'image/png',
      };
    },

    mediaUrl(objectId, ext) {
      return publicUrl(objectId, ext);
    },

    // ---- library (library.json) ----
    loadLibrary() {
      if (!existsSync(libraryFile)) return { version: 1, items: [] };
      try {
        const data = JSON.parse(readFileSync(libraryFile, 'utf8'));
        if (!data || !Array.isArray(data.items)) return { version: 1, items: [] };
        return data;
      } catch {
        return { version: 1, items: [] };
      }
    },

    saveLibrary(library) {
      mkdirSync(root + '/library', { recursive: true });
      writeFileSync(libraryFile, JSON.stringify(library, null, 2), 'utf8');
      return library;
    },

    fileExists(hash, ext) {
      try {
        return existsSync(objectPath(ext === 'png' ? coverDir : audioDir, hash, ext));
      } catch {
        return false;
      }
    },

    mediaFilePath(hash, ext) {
      return objectPath(ext === 'png' ? coverDir : audioDir, hash, ext);
    },

    readFile(hash, ext) {
      try {
        const path = objectPath(ext === 'png' ? coverDir : audioDir, hash, ext);
        if (!existsSync(path)) return null;
        return readFileSync(path);
      } catch {
        return null;
      }
    },
  };
}
