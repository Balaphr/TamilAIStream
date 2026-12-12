// ============================================================================
// util/fingerprint.js — content fingerprint for duplicate detection
// Fingerprint = SHA-256 of normalised (title + movie + artist + singer).
// ============================================================================

import { sha256String } from './helpers.js';

export function computeFingerprint(song) {
  const parts = [
    String(song.title || ''),
    String(song.movie || ''),
    String(song.artist || ''),
    String(song.singer || ''),
  ].map(s => s.toLowerCase().trim()).join(' | ');
  return sha256String(parts);
}
