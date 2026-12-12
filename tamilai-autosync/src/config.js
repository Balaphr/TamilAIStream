// ============================================================================
// config.js — .env + runtime config with validation
// Zero third-party dependencies. .env is parsed manually (no dotenv package).
// ============================================================================

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { isAbsolute, resolve } from 'path';

const PKG_ROOT = new URL('../', import.meta.url); // file://.../tamilai-autosync/
const PKG_ROOT_PATH = fileURLToPath(PKG_ROOT);

function envFilePath() {
  // Resolve .env relative to the package root regardless of caller cwd.
  return fileURLToPath(new URL('.env', PKG_ROOT));
}

function loadDotEnv() {
  const vars = {};
  try {
    const text = readFileSync(envFilePath(), 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      // Strip surrounding quotes.
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      vars[key] = value;
    }
  } catch (e) {
    // No .env yet — that's fine; process.env / defaults apply.
  }
  return vars;
}

const DOTENV = loadDotEnv();

function env(key, def) {
  if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key];
  if (DOTENV[key] !== undefined && DOTENV[key] !== '') return DOTENV[key];
  return def;
}

function envBool(key, def) {
  const v = env(key, def);
  return String(v).toLowerCase() === 'true' ||
    String(v).toLowerCase() === '1' ||
    String(v).toLowerCase() === 'yes';
}

function envInt(key, def) {
  const n = Number.parseInt(env(key, def), 10);
  return Number.isFinite(n) ? n : def;
}

function resolveStorageFolder(folder) {
  if (!folder) return folder;
  // Make the default "./data" independent of the caller's cwd. Absolute paths
  // are preserved so an owner can point folder mode at the Builder's data
  // directory when autosync runs on the same host/filesystem.
  return isAbsolute(folder) ? folder : resolve(PKG_ROOT_PATH, folder);
}

// ---------------------------------------------------------------------------
// Runtime configuration
// ---------------------------------------------------------------------------
export const config = {
  PORT: envInt('PORT', 8787),
  PUBLIC_BASE_URL: env('PUBLIC_BASE_URL', 'http://localhost:8787'),
  ADMIN_TOKEN: env('ADMIN_TOKEN', ''),
  FIRST_RUN_WINDOW_DAYS: envInt('FIRST_RUN_WINDOW_DAYS', 30),
  SYNC_INTERVAL_MINUTES: envInt('SYNC_INTERVAL_MINUTES', 360),
  AUTO_PUBLISH: envBool('AUTO_PUBLISH', false),
  SOURCE_MODE: env('SOURCE_MODE', 'demo'),
  FEED_URL: env('FEED_URL', ''),
  FEED_KEY: env('FEED_KEY', ''),
  RIGHTS_CONFIRMED: envBool('RIGHTS_CONFIRMED', false),
  STORAGE_MODE: env('STORAGE_MODE', 'folder'),
  STORAGE_FOLDER: resolveStorageFolder(env('STORAGE_FOLDER', './data')),
  MEDIA_PUBLIC: env('MEDIA_PUBLIC', 'http://localhost:8787'),
  MEDIA_API_URL: env('MEDIA_API_URL', ''),
  MEDIA_API_TOKEN: env('MEDIA_API_TOKEN', ''),
  BUILDER_API_URL: env('BUILDER_API_URL', ''),
  BUILDER_API_TOKEN: env('BUILDER_API_TOKEN', ''),
  LOG_LEVEL: env('LOG_LEVEL', 'info'),
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
export function validateConfig() {
  const problems = [];

  if (!config.ADMIN_TOKEN || config.ADMIN_TOKEN.length < 24) {
    problems.push('ADMIN_TOKEN must be set (24+ characters). Run `npm run setup`.');
  }
  if (!['demo', 'feed'].includes(config.SOURCE_MODE)) {
    problems.push('SOURCE_MODE must be "demo" or "feed".');
  }
  if (config.SOURCE_MODE === 'feed') {
    if (!config.FEED_URL) problems.push('FEED_URL is required when SOURCE_MODE=feed.');
    if (!config.FEED_KEY) problems.push('FEED_KEY is required when SOURCE_MODE=feed.');
    if (!config.RIGHTS_CONFIRMED) {
      problems.push('RIGHTS_CONFIRMED=true is required to run a licensed feed.');
    }
  }
  if (!['folder', 'api'].includes(config.STORAGE_MODE)) {
    problems.push('STORAGE_MODE must be "folder" or "api".');
  }
  if (config.STORAGE_MODE === 'api') {
    if (!config.MEDIA_API_URL) problems.push('MEDIA_API_URL is required when STORAGE_MODE=api.');
    if (!config.BUILDER_API_URL) problems.push('BUILDER_API_URL is required when STORAGE_MODE=api.');
    if (!config.BUILDER_API_TOKEN) problems.push('BUILDER_API_TOKEN is required when STORAGE_MODE=api.');
  }
  if (config.SYNC_INTERVAL_MINUTES < 5) {
    problems.push('SYNC_INTERVAL_MINUTES must be at least 5.');
  }
  if (config.FIRST_RUN_WINDOW_DAYS < 1) {
    problems.push('FIRST_RUN_WINDOW_DAYS must be at least 1.');
  }

  return problems;
}

export function isDev() {
  return config.PUBLIC_BASE_URL.includes('localhost') ||
    config.PUBLIC_BASE_URL.includes('127.0.0.1');
}
