import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const adapterSource = await readFile(new URL('../public/attached-site-data.js', import.meta.url), 'utf8');

function buildSite({ songs = [], stations = [], settings = {} } = {}) {
  const window = {
    DataStore: {
      getSiteSettings: () => settings,
      getSongs: () => songs,
      getStations: () => stations,
      getMoviesCollections: () => [],
      getUpcomingReleases: () => [],
      getFeatured: () => []
    }
  };
  vm.runInNewContext(adapterSource, { window, console });
  return JSON.parse(JSON.stringify(window.AttachedSiteData.buildSite()));
}

test('a published song hands its lyrics to the website', () => {
  const lyrics = '[00:12.50]Oru thaali\n[00:18]Rendu thaali';
  const site = buildSite({
    songs: [{
      id: 'song-aachi',
      name: 'Aachi Aachi',
      category: 'Tamil',
      streamUrl: 'https://cdn.example.com/aachi.mp3',
      enabled: true,
      lyrics
    }]
  });

  const item = site.items.find(entry => entry.id === 'song-aachi');
  assert.ok(item, 'the song reaches the site library');
  assert.equal(item.lyrics, lyrics);
});

test('a song without lyrics still exposes an empty string', () => {
  const site = buildSite({
    songs: [{
      id: 'song-plain',
      name: 'Plain song',
      category: 'Tamil',
      streamUrl: 'https://cdn.example.com/plain.mp3',
      enabled: true
    }]
  });

  const item = site.items.find(entry => entry.id === 'song-plain');
  assert.ok(item);
  assert.equal(item.lyrics, '');
});

test('non-string lyrics values are normalised instead of leaking through', () => {
  const site = buildSite({
    songs: [{
      id: 'song-odd',
      name: 'Odd song',
      category: 'Tamil',
      streamUrl: 'https://cdn.example.com/odd.mp3',
      enabled: true,
      lyrics: ['line one', 'line two']
    }]
  });

  const item = site.items.find(entry => entry.id === 'song-odd');
  assert.equal(item.lyrics, 'line one\nline two');
});
