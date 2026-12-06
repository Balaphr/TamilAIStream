import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const adapterSource = await readFile(new URL('../public/attached-site-data.js', import.meta.url), 'utf8');

function buildSite(settings = {}) {
  const window = {
    DataStore: {
      getSiteSettings: () => settings,
      getSongs: () => [],
      getStations: () => [],
      getMoviesCollections: () => [],
      getUpcomingReleases: () => [],
      getFeatured: () => []
    }
  };
  vm.runInNewContext(adapterSource, { window, console });
  return JSON.parse(JSON.stringify(window.AttachedSiteData.buildSite()));
}

test('site adapter provides all subscription plans with defaults', () => {
  const { plans } = buildSite();

  assert.deepEqual(plans.map(plan => plan.id), ['99', '199', '499']);
  assert.deepEqual(plans.map(plan => plan.price), [99, 199, 499]);
  assert.equal(plans[2].title, 'Pro');
  assert.ok(plans[2].features.includes('Song lyrics & full player'));
});

test('site adapter reflects Builder plan settings', () => {
  const { plans } = buildSite({
    plan499Title: 'Premium',
    plan499Price: 599,
    plan499Tagline: 'Custom plan',
    plan499Features: 'Unlimited access\nNo ads'
  });

  assert.deepEqual(
    { title: plans[2].title, price: plans[2].price, tagline: plans[2].tagline, features: plans[2].features },
    { title: 'Premium', price: 599, tagline: 'Custom plan', features: ['Unlimited access', 'No ads'] }
  );
});
