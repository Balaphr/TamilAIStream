import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const siteSource = await readFile(new URL('../public/assets/site.js', import.meta.url), 'utf8');
const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const siteCss = await readFile(new URL('../public/assets/site.css', import.meta.url), 'utf8');

test('the refresh notification is removed but background refresh still re-renders', () => {
  assert.equal(siteSource.includes('The music collection has been updated'), false);
  assert.match(siteSource, /window\.addEventListener\('tamilAIStream-content-synced',\(\)=>fetchSite\(true\)\)/);
  // A failed background refresh must still avoid wiping the rendered page.
  assert.match(siteSource, /if\(!isUpdate\)\$\('#sections'\)\.innerHTML=/);
});

test('fullscreen play/pause resumes instead of restarting the track', () => {
  // togglePlay must never tear the source down — that is what restarted from 0:00.
  const toggle = siteSource.match(/function togglePlay\(\)\{[\s\S]*?\n\}/);
  assert.ok(toggle, 'togglePlay() should exist');
  assert.match(toggle[0], /audio\.play\(\)/);
  assert.equal(/removeAttribute\('src'\)/.test(toggle[0]), false);
  assert.match(toggle[0], /audio\.pause\(\)/);
  assert.match(toggle[0], /guestGateLocked/);

  // Every play/pause trigger routes through togglePlay.
  assert.match(siteSource, /\$\('#fs-play'\)\?\.addEventListener\('click',togglePlay\)/);
  assert.match(siteSource, /\$\('#player-play'\)\.addEventListener\('click',togglePlay\)/);
  assert.match(siteSource, /e\.preventDefault\(\);togglePlay\(\)/);
  assert.match(siteSource, /play:\(\)=>current\(\)&&togglePlay\(\)/);
  assert.equal(/\$\('#fs-play'\)\?\.addEventListener\('click',\(\)=>\{if\(current\(\)\)playItem/.test(siteSource), false);
  // Library cards and the assistant share the same pause/resume toggle bug.
  assert.match(siteSource, /if\(id===state\.currentId&&current\(\)\)togglePlay\(\);else playItem\(id\)/);
  assert.match(siteSource, /if\(audio\.paused\|\|audio\.ended\)togglePlay\(\)/);
});

test('fullscreen progress tracks playback and seeking is not fought by timeupdate', () => {
  assert.match(siteSource, /audio\.addEventListener\('timeupdate',[\s\S]*?syncFsProgress\(\)\}/);
  assert.match(siteSource, /function syncFsProgress\(\)/);
  assert.match(siteSource, /if\(!fsSeeking\)seek\.value=/);
  assert.match(siteSource, /fsSeekEl\.addEventListener\('input'/);
  // The seek handle must be updated while the dialog is open, not only on state changes.
  const syncFs = siteSource.match(/function syncFs\(\)\{[\s\S]*?\n\}/);
  assert.ok(syncFs);
  assert.match(syncFs[0], /syncFsProgress\(\)/);
});

test('the account icon opens a menu instead of jumping straight to billing', () => {
  assert.match(siteSource, /\$\('#account-open'\)\?\.addEventListener\('click',e=>\{\s*e\.stopPropagation\(\);/);
  assert.equal(/access\.loggedIn\?openPlans\(\):openLogin\(\)/.test(siteSource), false);
  assert.match(siteSource, /if\(action==='billing'\)\{openSettings\('plan'\);return\}/);
  assert.match(siteSource, /if\(action==='logout'\)\{signOut\(\);return\}/);
  // Billing only opens when explicitly selected.
  assert.match(siteSource, /\$\('#fs-open-plans'\)\?\.addEventListener\('click',openPlans\)/);

  for (const label of ['Profile', 'Account Settings', 'Subscription &amp; Billing', 'Logout']) {
    assert.ok(indexHtml.includes(`>${label}</button>`), `menu should offer ${label}`);
  }
  assert.match(indexHtml, /id="account-menu"[^>]*role="menu"/);
  assert.match(indexHtml, /class="account-anchor"/);
  assert.match(indexHtml, /aria-controls="account-menu"/);
  assert.match(siteCss, /\.account-menu\[hidden\]\{display:none\}/);
  assert.match(siteCss, /\.account-anchor\{position:relative/);
});

test('billing menu item respects the existing plans permission', () => {
  assert.match(siteSource, /\['plans','#account-billing'\]/);
});
