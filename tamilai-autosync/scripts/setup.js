// ============================================================================
// scripts/setup.js — one-time bootstrap (npm run setup)
// Generates .env with a strong ADMIN_TOKEN and creates the data/ folder.
// ============================================================================

import { writeFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { randomBytes } from 'crypto';
import { fileURLToPath } from 'url';

const PKG_ROOT = new URL('../', import.meta.url); // file://.../tamilai-autosync/

function resolvePath(relative) {
  return fileURLToPath(new URL(relative, PKG_ROOT));
}

function generateToken() {
  // 32 random bytes -> 43-char base64url token (well over 24 chars).
  return randomBytes(32).toString('base64url');
}

function main() {
  const envPath = resolvePath('.env');
  const examplePath = resolvePath('.env.example');

  if (existsSync(envPath)) {
    console.log('.env already exists — skipping token generation.');
  } else {
    if (!existsSync(examplePath)) {
      console.error('.env.example not found.');
      process.exit(1);
    }
    let example = readFileSync(examplePath, 'utf8');
    const token = generateToken();
    example = example.replace(/^ADMIN_TOKEN=.*$/m, 'ADMIN_TOKEN=' + token);
    writeFileSync(envPath, example, 'utf8');
    // .env is created by setup; keep it out of git (.gitignore covers it).
    console.log('.env generated with a strong ADMIN_TOKEN (0600 recommended).');
  }

  // Create runtime folders.
  for (const dir of ['data', 'storage']) {
    if (!existsSync(resolvePath(dir))) {
      mkdirSync(resolvePath(dir), { recursive: true });
      console.log('Created', dir + '/');
    }
  }

  console.log('');
  console.log('Setup complete.');
  console.log('  - Edit .env if needed (STORAGE_MODE, SOURCE_MODE, etc.).');
  console.log('  - Connect your Own Storage: POST /api/storage/connect  (folder or api).');
  console.log('  - Test import: npm run sync        (demo mode -> 6 drafts, 2 old skipped)');
  console.log('  - Start scheduler: npm run automation   (syncs every 6 h)');
}

main();
