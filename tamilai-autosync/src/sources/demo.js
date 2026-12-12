// ============================================================================
// sources/demo.js — copyright-safe synthetic demo releases
// Generated at runtime: invented titles + sine-wave audio + generated cover art.
// Zero copyright exposure. Nothing is copied from any existing recording.
// ============================================================================

import { generateWav, generatePng, sha256Buffer } from '../util/index.js';
import { daysAgo, isoDate } from '../util/helpers.js';

// The demo catalogue: 8 tracks. 6 released within the last 30 days (in-window),
// 2 older than 30 days (out-of-window, skipped on first run).
const CATALOGUE = [
  { title: 'Neeyum Naanum', artist: 'Kavya Arun', movie: 'Vaanam Varudhi', director: 'S. Karthik', singer: 'Kavya Arun', sourceId: 'demo_neeyum_naanum_01', releasedDaysAgo: 5 },
  { title: 'Mannile Vaa', artist: 'Arun Prakash', movie: 'Thirai Mugam', director: 'Priya Raj', singer: 'Arun Prakash', sourceId: 'demo_mannile_vaa_02', releasedDaysAgo: 12 },
  { title: 'Kaatru Venum', artist: 'Sneha Mohan', movie: 'Nilaveli', director: 'R. Selva', singer: 'Sneha Mohan', sourceId: 'demo_kaatru_venum_03', releasedDaysAgo: 19 },
  { title: 'Azhagiya Malare', artist: 'Gokul Vasudev', movie: 'Kodai', director: 'Meena Prakash', singer: 'Gokul Vasudev', sourceId: 'demo_azhagiya_malare_04', releasedDaysAgo: 24 },
  { title: 'Uyirinile', artist: 'Lakshmi Narayan', movie: 'Mazhai Pidikkatha', director: 'Arun Karthik', singer: 'Lakshmi Narayan', sourceId: 'demo_uyirinile_05', releasedDaysAgo: 28 },
  { title: 'Thalai Ezhuthu', artist: 'Rohan Vikram', movie: 'Pudhu Vasantham', director: 'Sneha Raj', singer: 'Rohan Vikram', sourceId: 'demo_thalai_ezhuthu_06', releasedDaysAgo: 29 },
  { title: 'Isai Thuli', artist: 'Devika Menon', movie: 'Thendral', director: 'Vikram Suresh', singer: 'Devika Menon', sourceId: 'demo_isai_thuli_07', releasedDaysAgo: 41 },
  { title: 'Mazhai Pol', artist: 'Sanjay Kumar', movie: 'Vizhigal', director: 'Lakshmi Priya', singer: 'Sanjay Kumar', sourceId: 'demo_mazhai_pol_08', releasedDaysAgo: 52 },
];

export function demoReleaseCount() {
  return CATALOGUE.length;
}

export function inWindowCount(windowDays) {
  return CATALOGUE.filter(t => t.releasedDaysAgo <= windowDays).length;
}

export async function fetchDemoReleases() {
  const now = new Date();
  const releases = [];
  for (const track of CATALOGUE) {
    const releasedAt = new Date(now);
    releasedAt.setUTCDate(releasedAt.getUTCDate() - track.releasedDaysAgo);
    const audioBuffer = generateWav(track.sourceId.length + track.sourceId.charCodeAt(0));
    const coverBuffer = generatePng(track.sourceId.length);
    const audioHash = sha256Buffer(audioBuffer);
    const coverHash = sha256Buffer(coverBuffer);
    const duration = Math.floor(audioBuffer.length / (44100 * 2));
    releases.push({
      sourceId: track.sourceId,
      source: 'demo',
      title: track.title,
      artist: track.artist,
      movie: track.movie,
      musicDirector: track.director,
      singer: track.singer,
      language: 'Tamil',
      genre: 'Film Melody',
      year: new Date().getFullYear(),
      era: '2020s',
      duration: formatDuration(duration),
      releasedAt: releasedAt.toISOString(),
      audioBuffer,
      coverBuffer,
      audioHash,
      coverHash,
      audioSize: audioBuffer.length,
      coverSize: coverBuffer.length,
      rightsConfirmed: true, // synthetic original — no rights issue
    });
  }
  return releases;
}

function formatDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}
