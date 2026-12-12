// ============================================================================
// store.js — atomic JSON state (data/state.json)
// Reads and writes are atomic (temp file + rename) so concurrent sync runs
// never corrupt the state. All paths resolved relative to the package root.
// ============================================================================

import { writeFileSync, readFileSync, existsSync, mkdirSync, renameSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const PKG_ROOT = new URL('../', import.meta.url); // file://.../tamilai-autosync/

function resolvePath(relative) {
  return fileURLToPath(new URL(relative, PKG_ROOT));
}

export function ensureDir(dirPath) {
  if (!existsSync(dirPath)) mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function readJson(relativeFile, fallback) {
  const file = resolvePath(relativeFile);
  if (!existsSync(file)) return fallback;
  try {
    const text = readFileSync(file, 'utf8');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function writeJson(relativeFile, data) {
  const file = resolvePath(relativeFile);
  ensureDir(dirname(file));
  const tmp = file + '.tmp.' + Date.now();
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, file);
  return data;
}
