// ============================================================================
// scripts/sync-once.js — one-shot sync (npm run sync)
// Runs a single import cycle end-to-end and prints a summary.
// ============================================================================

import { createFolderStorage } from '../src/storage/folder.js';
import { createLibrary } from '../src/builder/library.js';
import { createSync } from '../src/pipeline/sync.js';
import { config } from '../src/config.js';
import { setAdminToken } from '../src/security.js';

async function main() {
  const problems = (await import('../src/config.js')).validateConfig();
  if (problems.length) {
    for (const p of problems) console.error('Config:', p);
    console.error('Run `npm run setup` first.');
    process.exit(1);
  }
  setAdminToken(config.ADMIN_TOKEN);

  const storage = createFolderStorage({ folder: config.STORAGE_FOLDER, publicBaseUrl: config.PUBLIC_BASE_URL });
  const library = createLibrary({ mode: config.STORAGE_MODE, folder: config.STORAGE_FOLDER, publicBaseUrl: config.PUBLIC_BASE_URL });
  const sync = createSync({ storage, library });

  const result = await sync.run();
  console.log('');
  console.log('=== Sync summary ===');
  console.log('Fetched :', result.fetched);
  console.log('In-window:', result.inWindow);
  console.log('New     :', result.new);
  console.log('Skipped :', result.skipped.length);
  for (const s of result.skipped) console.log('  -', s.reason.padEnd(20), s.sourceId, '|', s.title);
  console.log('Imported:');
  for (const s of result.imported) console.log('  -', s.sourceId.padEnd(28), '|', s.title, '|', s.status);
  console.log('====================');
  process.exit(result.new >= 0 ? 0 : 1);
}

main().catch(error => {
  console.error('Sync failed:', error.message);
  process.exit(1);
});
