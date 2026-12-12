// ============================================================================
// security.js — auth, rate limiting, path safety
// Constant-time bearer-token comparison, per-IP fixed-window rate limiting,
// and safeJoin path-traversal defence. Tokens are redacted from logs.
// ============================================================================

import { createHash, timingSafeEqual } from 'crypto';
import { resolve, relative, isAbsolute } from 'path';

const TOKEN_LENGTH_WINDOW_MS = 60 * 1000; // fixed window
const MAX_REQUESTS_PER_WINDOW = 60; // per IP
const MAX_BODY_BYTES = 256 * 1024; // 256 KB

const rateLimits = new Map(); // ip -> { count, resetAt }

// Redact anything that looks like a token / secret before logging.
export function redact(value) {
  if (value == null) return value;
  const s = String(value);
  if (s.length <= 8) return '***';
  return s.slice(0, 4) + '…' + '*'.repeat(Math.min(8, s.length - 8)) + s.slice(-4);
}

// SHA-256 digest of the admin token (never the raw token in memory longer than needed).
let adminTokenDigest = null;
export function setAdminToken(token) {
  adminTokenDigest = token ? createHash('sha256').update(token).digest() : null;
}

// Constant-time comparison over SHA-256 digests — no timing side channel,
// no token length leak.
export function verifyAdminToken(token) {
  if (!token || !adminTokenDigest) return false;
  try {
    const digest = createHash('sha256').update(token).digest();
    if (digest.byteLength !== adminTokenDigest.byteLength) return false;
    return timingSafeEqual(digest, adminTokenDigest);
  } catch {
    return false;
  }
}

export function extractBearerToken(request) {
  const auth = request.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

export function requireAuth(request) {
  const token = extractBearerToken(request);
  if (!verifyAdminToken(token)) {
    return { authorized: false, status: 401, error: 'Admin authentication required' };
  }
  return { authorized: true };
}

// Per-IP fixed-window rate limiting. Returns { allowed, retryAfter }.
export function rateLimit(ip) {
  if (!ip) return { allowed: true };
  const now = Date.now();
  const entry = rateLimits.get(ip);
  if (!entry || now >= entry.resetAt) {
    rateLimits.set(ip, { count: 1, resetAt: now + TOKEN_LENGTH_WINDOW_MS });
    return { allowed: true };
  }
  entry.count += 1;
  if (entry.count > MAX_REQUESTS_PER_WINDOW) {
    return { allowed: false, retryAfter: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true };
}

// Enforce body size cap on incoming requests.
export async function readBodyWithLimit(request) {
  const len = request.headers.get('content-length');
  if (len && Number.parseInt(len, 10) > MAX_BODY_BYTES) {
    throw new Error('Request body too large (max 256 KB).');
  }
  const chunks = [];
  const reader = request.body.getReader();
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new Error('Request body too large (max 256 KB).');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map(c => (c instanceof Uint8Array ? Buffer.from(c) : c)));
}

// Path-traversal defence: join base with parts, ensure result stays inside base.
export function safeJoin(base, ...parts) {
  const basePath = resolve(base || '.');
  const targetPath = resolve(basePath, ...parts.map(part => String(part)));

  // resolve() normalises ".." segments. relative() then tells us whether the
  // target escaped the base: a leading ".." segment (or an absolute result on
  // another Windows drive) means the caller tried to leave the base directory.
  const rel = relative(basePath, targetPath);
  const traversalPart = parts.map(part => String(part)).join('/');
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    throw new Error('Path traversal detected: ' + traversalPart);
  }
  return targetPath;
}

export { MAX_REQUESTS_PER_WINDOW, TOKEN_LENGTH_WINDOW_MS };
