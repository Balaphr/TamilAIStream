// ============================================================================
// src/index.js — service entry: HTTP server + scheduler
// ============================================================================

import { createServer as httpCreateServer } from 'http';
import { config } from './config.js';
import { setAdminToken } from './security.js';
import { createFolderStorage } from './storage/folder.js';
import { createApiStorage } from './storage/api.js';
import { createLibrary } from './builder/library.js';
import { createSync } from './pipeline/sync.js';
import { createScheduler } from './scheduler.js';
import { createServer } from './server.js';
import { validateConfig } from './config.js';

async function main() {
  // Validate + bootstrap config.
  const problems = validateConfig();
  if (problems.length) {
    console.error('[autosync] Configuration problems:');
    for (const p of problems) console.error(' -', p);
    console.error('[autosync] Run `npm run setup` to generate .env and folders.');
    process.exit(1);
  }

  setAdminToken(config.ADMIN_TOKEN);

  let storage;
  if (config.STORAGE_MODE === 'api') {
    storage = createApiStorage({
      mediaApiUrl: config.MEDIA_API_URL,
      mediaApiToken: config.MEDIA_API_TOKEN,
      publicBaseUrl: config.PUBLIC_BASE_URL,
    });
  } else {
    storage = createFolderStorage({ folder: config.STORAGE_FOLDER, publicBaseUrl: config.PUBLIC_BASE_URL });
  }

  const library = createLibrary({
    mode: config.STORAGE_MODE,
    folder: config.STORAGE_FOLDER,
    builderApiUrl: config.BUILDER_API_URL,
    builderApiToken: config.BUILDER_API_TOKEN,
    publicBaseUrl: config.PUBLIC_BASE_URL,
  });

  const sync = createSync({ storage, library });
  const scheduler = createScheduler(sync);
  const handler = createServer(sync, scheduler, storage, library);

  const server = httpCreateServer(handler);
  const PORT = config.PORT;
  const HOST = '0.0.0.0';

  server.listen(PORT, HOST, () => {
    console.log(`[autosync] listening on http://${HOST}:${PORT}`);
    console.log(`[autosync] sourceMode=${config.SOURCE_MODE} storageMode=${config.STORAGE_MODE} autoPublish=${config.AUTO_PUBLISH}`);
    console.log(`[autosync] health: GET /health   control: POST /api/automation/start  (Authorization: Bearer <ADMIN_TOKEN>)`);
  });

  const autostart = process.argv.includes('--autostart') || process.argv.includes('--auto-start');
  if (autostart) {
    scheduler.start();
    console.log('[autosync] scheduler autostarted (interval:', config.SYNC_INTERVAL_MINUTES, 'min).');
  }

  // Graceful stop.
  process.on('SIGTERM', () => { scheduler.stop(); server.close(); });
  process.on('SIGINT', () => { scheduler.stop(); server.close(); });
}

main().catch(error => {
  console.error('[autosync] fatal:', error.message);
  process.exit(1);
});
