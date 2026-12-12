// ============================================================================
// sources/feed.js — authorized-feed adapter (rights-gated)
// Refuses to run without RIGHTS_CONFIRMED=true — live imports cannot start
// by accident. Feed format: an array of release objects (see README).
// ============================================================================

import { config } from '../config.js';

const REQUIRED_FIELDS = [
  'sourceId', 'title', 'artist', 'movie', 'musicDirector', 'singer',
  'language', 'genre', 'year', 'era', 'duration', 'releasedAt',
];

export async function fetchFeedReleases() {
  if (config.SOURCE_MODE !== 'feed') {
    return [];
  }
  if (!config.RIGHTS_CONFIRMED) {
    throw new Error(
      'RIGHTS_CONFIRMED=true is required to run a licensed feed. ' +
      'Set it only when you hold the rights / written permission for the recordings.'
    );
  }
  if (!config.FEED_URL) {
    throw new Error('FEED_URL is required when SOURCE_MODE=feed.');
  }

  const headers = { 'Accept': 'application/json' };
  if (config.FEED_KEY) headers['Authorization'] = 'Bearer ' + config.FEED_KEY;

  let response;
  try {
    response = await fetch(config.FEED_URL, { headers, redirect: 'manual' });
  } catch (error) {
    throw new Error('Could not reach the licensed feed: ' + error.message);
  }
  if (!response.ok) {
    throw new Error('Licensed feed returned HTTP ' + response.status);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error('Licensed feed returned invalid JSON.');
  }

  const items = Array.isArray(body) ? body : (body.releases || body.items || []);
  const releases = [];
  for (const raw of items) {
    const missing = REQUIRED_FIELDS.filter(f => raw[f] == null || raw[f] === '');
    if (missing.length) {
      throw new Error('Feed release missing required field(s): ' + missing.join(', '));
    }
    releases.push({
      source: 'feed',
      sourceId: String(raw.sourceId),
      title: String(raw.title),
      artist: String(raw.artist),
      movie: String(raw.movie),
      musicDirector: String(raw.musicDirector),
      singer: String(raw.singer),
      language: String(raw.language),
      genre: String(raw.genre),
      year: Number(raw.year),
      era: String(raw.era),
      duration: String(raw.duration),
      releasedAt: String(raw.releasedAt),
      audioUrl: raw.audioUrl || null,
      coverUrl: raw.coverUrl || null,
      lyrics: String(raw.lyrics || ''),
      rightsConfirmed: true,
    });
  }
  return releases;
}
