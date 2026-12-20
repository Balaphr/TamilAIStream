import {
  handleAnalyticsEventPost, handleAnalyticsAggregateGet,
  handleAnalyticsRealtimeGet, handleAnalyticsRawGet, handleAnalyticsResetPost
} from './analytics-handler.js';

import attachedBuilderSeed from './builder-seed.js';
import {
  handleListenersEventPost,
  handleListenersLiveGet,
  handleListenersDashboardGet,
  handleListenersSummaryGet,
} from './listeners-handler.js';
import {
  handleGuestStatusGet,
  handleGuestTrackPost,
  isGuestBlocked,
} from './guest-access.js';
import {
  securityGate,
  classifyRequest,
  verifyMediaToken,
  handleMediaTokenPost,
  handleSecurityDashboardGet,
  handleSecurityBlockPost,
  handleSecurityUnblockPost,
  handleSecurityWhitelistPost,
} from './security.js';

// ============================================================================
// ADMIN SECURITY — HMAC-signed tokens, two-step verification, audit logging
// ============================================================================

// Admin credentials (server-side only — never exposed to client)
const ADMIN_EMAIL = 'admin@tamilaistream.com';
const ADMIN_PASSWORD_HASH = 'admin@123'; // In production, use bcrypt/argon2 hash

// HMAC secret for signing admin tokens (set via env.ADMIN_HMAC_SECRET in wrangler.toml)
// Fallback is used only for development — MUST be overridden in production
const DEFAULT_HMAC_SECRET = 'tamil-ai-stream-admin-hmac-secret-2024';

// Admin session timeout: 8 hours (shorter than regular sessions)
const ADMIN_SESSION_TIMEOUT_MS = 8 * 60 * 60 * 1000;

// Verification code TTL: 5 minutes
const VERIFY_CODE_TTL_MS = 5 * 60 * 1000;

// Max failed login attempts before lockout
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

/**
 * HMAC-SHA256 sign a payload using Web Crypto API
 */
async function hmacSign(data, secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Verify an HMAC-SHA256 signature
 */
async function hmacVerify(data, signature, secret) {
  const expected = await hmacSign(data, secret);
  return timingSafeEqual(signature, expected);
}

/**
 * Timing-safe string comparison to prevent timing attacks
 */
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

/**
 * Create a signed admin session token
 */
async function createAdminToken(email, env) {
  const secret = (env && env.ADMIN_HMAC_SECRET) || DEFAULT_HMAC_SECRET;
  const payload = {
    email: email,
    role: 'admin',
    iat: Date.now(),
    exp: Date.now() + ADMIN_SESSION_TIMEOUT_MS,
    jti: crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)
  };
  const payloadStr = JSON.stringify(payload);
  const signature = await hmacSign(payloadStr, secret);
  return btoa(payloadStr) + '.' + signature;
}

/**
 * Validate a signed admin session token
 */
async function validateAdminToken(token, env) {
  if (!token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const payloadStr = atob(parts[0]);
    const signature = parts[1];
    const secret = (env && env.ADMIN_HMAC_SECRET) || DEFAULT_HMAC_SECRET;
    const valid = await hmacVerify(payloadStr, signature, secret);
    if (!valid) return null;
    const payload = JSON.parse(payloadStr);
    if (payload.exp < Date.now()) return null;
    if (payload.role !== 'admin') return null;
    return payload;
  } catch (e) {
    return null;
  }
}

/**
 * Generate a 6-digit verification code
 */
function generateVerifyCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

/**
 * Audit log — store in R2 under admin-audit/ prefix
 */
async function auditLog(env, action, details, ip) {
  try {
    if (!env.MEDIA_BUCKET) return;
    const entry = {
      timestamp: new Date().toISOString(),
      action,
      ip: ip || 'unknown',
      ...details
    };
    const key = `admin-audit/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
    await env.MEDIA_BUCKET.put(key, JSON.stringify(entry, null, 2), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
  } catch (e) { /* audit log is best-effort */ }
}

/**
 * Check rate limiting for failed admin attempts
 */
async function checkRateLimit(env, identifier) {
  try {
    if (!env.MEDIA_BUCKET) return { blocked: false };
    const obj = await env.MEDIA_BUCKET.get(`admin-rate-limit/${identifier}.json`);
    if (!obj) return { blocked: false };
    const data = JSON.parse(await obj.text());
    if (data.attempts >= MAX_FAILED_ATTEMPTS) {
      const lockoutEnd = data.lastAttempt + LOCKOUT_DURATION_MS;
      if (Date.now() < lockoutEnd) {
        return { blocked: true, retryAfter: Math.ceil((lockoutEnd - Date.now()) / 1000) };
      }
      // Lockout expired, reset
      await env.MEDIA_BUCKET.delete(`admin-rate-limit/${identifier}.json`);
      return { blocked: false };
    }
    return { blocked: false, attempts: data.attempts };
  } catch (e) {
    return { blocked: false };
  }
}

/**
 * Record a failed attempt
 */
async function recordFailedAttempt(env, identifier) {
  try {
    if (!env.MEDIA_BUCKET) return;
    const obj = await env.MEDIA_BUCKET.get(`admin-rate-limit/${identifier}.json`);
    let data = { attempts: 0, lastAttempt: 0 };
    if (obj) data = JSON.parse(await obj.text());
    data.attempts = (data.attempts || 0) + 1;
    data.lastAttempt = Date.now();
    await env.MEDIA_BUCKET.put(`admin-rate-limit/${identifier}.json`, JSON.stringify(data), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
  } catch (e) { /* best-effort */ }
}

/**
 * Clear failed attempts on success
 */
async function clearFailedAttempts(env, identifier) {
  try {
    if (!env.MEDIA_BUCKET) return;
    await env.MEDIA_BUCKET.delete(`admin-rate-limit/${identifier}.json`);
  } catch (e) { /* best-effort */ }
}

/**
 * Validate login credentials against the server-side admin account.
 * Used by the regular login page (login.js) so that credentials work
 * on any device, not just the one where the account was first registered.
 */
async function handleAuthValidate(request, env) {
  try {
    const body = await request.json();
    const { email, password } = body;
    const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';

    if (!email || !password) {
      return json({ error: 'Email and password required' }, 400);
    }

    if (email.toLowerCase() === ADMIN_EMAIL.toLowerCase() && password === ADMIN_PASSWORD_HASH) {
      await auditLog(env, 'auth_validate_success', { email }, ip);
      // Create admin session token (two-step verification disabled for direct access)
      const token = await createAdminToken(email, env);
      return json({
        success: true,
        user: {
          name: 'Admin',
          email: ADMIN_EMAIL,
          uid: 'admin-verified',
          photoURL: '',
          role: 'admin'
        },
        token: token
      });
    }

    await auditLog(env, 'auth_validate_failed', { email, reason: 'invalid_credentials' }, ip);
    return json({ error: 'Invalid email or password' }, 401);
  } catch (e) {
    return json({ error: 'Validation failed: ' + e.message }, 500);
  }
}

// ─── User Data Sync (server-side storage via R2) ───

/**
 * Extract user ID from the request. Accepts:
 *  - X-User-Id header (set by client after login)
 *  - Authorization: Bearer <token> (admin token)
 * Returns null if not authenticated.
 */
/**
 * Validate and extract user ID from request header.
 * Returns null if not authenticated or if the ID is invalid.
 * SECURITY: Validates format to prevent injection and abuse.
 */
function extractUserId(request) {
  const userId = request.headers.get('x-user-id');
  if (!userId || typeof userId !== 'string') return null;
  const trimmed = userId.trim();
  if (trimmed.length === 0 || trimmed.length > 254) return null;
  // Must be a valid email or a reasonable UID string
  // Allow: emails, Firebase UIDs (alphanumeric + dashes + underscores)
  if (!/^[a-zA-Z0-9._@\-]+$/.test(trimmed)) return null;
  return trimmed;
}

// ─── User Session Management ─────────────────────────────────────────
// Server-side session store for authenticated user data access.
// Sessions are stored in R2 at user-sessions/{token}.json
// and used to enforce ownership on /api/user/data endpoints.

async function extractAuthenticatedUser(request, env) {
  const declaredUserId = extractUserId(request);
  if (!declaredUserId) return { userId: null, authenticated: false };

  let token = null;
  const authHeader = request.headers.get('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  }
  if (!token) {
    const cookieMatch = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)tamilAIStream_session_token=([^;]+)/);
    if (cookieMatch) token = decodeURIComponent(cookieMatch[1]);
  }

  // A session token is mandatory: X-User-Id on its own is client-controlled
  // and must never grant access to another account's stored data.
  if (!token) return { userId: null, authenticated: false };

  const session = await validateUserSession(token, env);
  if (!session) return { userId: null, authenticated: false };
  if (session.userId !== declaredUserId) {
    return { userId: null, authenticated: false, reason: 'user_mismatch' };
  }
  return { userId: declaredUserId, authenticated: true };
}

async function validateUserSession(token, env) {
  if (!env.MEDIA_BUCKET) return null;
  try {
    const key = 'user-sessions/' + token + '.json';
    const obj = await env.MEDIA_BUCKET.get(key);
    if (!obj) return null;
    const data = JSON.parse(await obj.text());
    if (!data || !data.userId || !data.expiry) return null;
    if (data.expiry < Date.now()) {
      try { await env.MEDIA_BUCKET.delete(key); } catch (e) {}
      return null;
    }
    return { userId: data.userId, expiry: data.expiry };
  } catch (e) {
    return null;
  }
}

async function createUserSession(userId, env, durationMs) {
  if (durationMs === undefined) durationMs = 24 * 60 * 60 * 1000;
  if (!env.MEDIA_BUCKET) return null;
  const token = 'usr-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const session = {
    userId: userId,
    expiry: Date.now() + durationMs,
    createdAt: Date.now()
  };
  const key = 'user-sessions/' + token + '.json';
  await env.MEDIA_BUCKET.put(key, JSON.stringify(session), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
  });
  return token;
}

// ─── Identity verification for session minting ─────────────────────────
// A user-sessions token is only issued once the caller proves it owns the
// account. Accepting a bare { userId } would let anyone mint a token for
// any other user and read their private data.

const FIREBASE_PROJECT_ID = 'tamilaistream';
const FIREBASE_JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const AUTH_ACCOUNT_PREFIX = 'auth-accounts/';
const AUTH_ACCOUNT_ITERATIONS = 100000;
const AUTH_BINDING_PREFIX = 'auth-bindings/';
let _firebaseJwksCache = null;
let _firebaseJwksFetchedAt = 0;

function b64UrlToBytes(input) {
  const b64 = String(input).replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function b64UrlToJson(input) {
  return JSON.parse(new TextDecoder().decode(b64UrlToBytes(input)));
}

function bytesToHexString(bytes) {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHexString(bytes);
}

async function authSha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHexString(new Uint8Array(digest));
}

function hexToBytes(hex) {
  const clean = String(hex || '');
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return bytes;
}

async function getFirebaseJwks() {
  const nowMs = Date.now();
  if (_firebaseJwksCache && nowMs - _firebaseJwksFetchedAt < 60 * 60 * 1000) {
    return _firebaseJwksCache;
  }
  const resp = await fetch(FIREBASE_JWKS_URL, { headers: { accept: 'application/json' } });
  if (!resp.ok) throw new Error('JWKS unavailable');
  const jwks = await resp.json();
  _firebaseJwksCache = jwks;
  _firebaseJwksFetchedAt = nowMs;
  return jwks;
}

/**
 * Verify a Firebase (Google sign-in) ID token with RS256 against Google's
 * JWKS. Returns { userId, email } or null.
 */
async function verifyFirebaseIdToken(idToken) {
  const parts = String(idToken).split('.');
  if (parts.length !== 3) return null;
  let header;
  let payload;
  try {
    header = b64UrlToJson(parts[0]);
    payload = b64UrlToJson(parts[1]);
  } catch (e) {
    return null;
  }
  if (!header || header.alg !== 'RS256' || !header.kid) return null;
  if (!payload || typeof payload.sub !== 'string' || !payload.sub) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  if (typeof payload.iat === 'number' && payload.iat > nowSec + 300) return null;
  if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) return null;
  if (payload.aud !== FIREBASE_PROJECT_ID) return null;

  let jwks;
  try {
    jwks = await getFirebaseJwks();
  } catch (e) {
    return null;
  }
  const keys = (jwks && jwks.keys) || [];
  const jwk = keys.find((k) => k && k.kid === header.kid && k.alg === 'RS256');
  if (!jwk) return null;

  let publicKey;
  try {
    publicKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
  } catch (e) {
    return null;
  }

  const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  let valid = false;
  try {
    valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, b64UrlToBytes(parts[2]), signedData);
  } catch (e) {
    valid = false;
  }
  if (!valid) return null;
  return {
    userId: payload.sub,
    email: typeof payload.email === 'string' ? payload.email.toLowerCase() : '',
  };
}

async function derivePasswordHash(password, saltHex, iterations) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: hexToBytes(saltHex), iterations, hash: 'SHA-256' },
    material,
    256,
  );
  return bytesToHexString(new Uint8Array(bits));
}

function authAccountKey(email) {
  return AUTH_ACCOUNT_PREFIX + email + '.json';
}

/**
 * Verify (or one-time provision) a server-side email/password account.
 * Existing accounts are stored only in the browser, so the first sign-in
 * after this change creates the server record from the password the user
 * already proved they know. Returns { userId, email } or null.
 */
async function verifyAccountPassword(email, password, env, request) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) return null;
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) return null;

  const key = authAccountKey(normalizedEmail);
  let record = null;
  try {
    const obj = env.MEDIA_BUCKET ? await env.MEDIA_BUCKET.get(key) : null;
    if (obj) record = JSON.parse(await obj.text());
  } catch (e) {
    record = null;
  }

  if (!record || !record.salt || !record.hash) {
    const salt = randomHex(16);
    const hash = await derivePasswordHash(password, salt, AUTH_ACCOUNT_ITERATIONS);
    if (env.MEDIA_BUCKET) {
      await env.MEDIA_BUCKET.put(key, JSON.stringify({
        email: normalizedEmail,
        salt,
        hash,
        iterations: AUTH_ACCOUNT_ITERATIONS,
        createdAt: Date.now(),
      }), { httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' } });
    }
    await auditLog(env, 'auth_account_provisioned', { email: normalizedEmail }, ip);
    return { userId: normalizedEmail, email: normalizedEmail };
  }

  const candidate = await derivePasswordHash(password, record.salt, record.iterations || AUTH_ACCOUNT_ITERATIONS);
  if (!timingSafeEqual(candidate, record.hash)) {
    await recordFailedAttempt(env, 'user-session-' + normalizedEmail);
    await auditLog(env, 'auth_session_denied', { email: normalizedEmail, reason: 'bad_password' }, ip);
    return null;
  }
  await clearFailedAttempts(env, 'user-session-' + normalizedEmail);
  return { userId: normalizedEmail, email: normalizedEmail };
}

function authBindingKey(declaredUserId) {
  return AUTH_BINDING_PREFIX + declaredUserId + '.json';
}

/**
 * Binds a client-chosen user id (Firebase UID / local uid) to the verified
 * identity that first claimed it, so a second account can never be minted
 * for someone else's id.
 */
async function checkAuthBinding(declaredUserId, verifiedKey, env) {
  if (!env.MEDIA_BUCKET) return true;
  try {
    const obj = await env.MEDIA_BUCKET.get(authBindingKey(declaredUserId));
    if (!obj) return true;
    const data = JSON.parse(await obj.text());
    if (!data || !data.verifiedKey) return true;
    return data.verifiedKey === verifiedKey;
  } catch (e) {
    return true;
  }
}

async function writeAuthBinding(declaredUserId, verifiedKey, env) {
  if (!env.MEDIA_BUCKET) return;
  try {
    const obj = await env.MEDIA_BUCKET.get(authBindingKey(declaredUserId));
    if (obj) return;
    await env.MEDIA_BUCKET.put(authBindingKey(declaredUserId), JSON.stringify({
      verifiedKey,
      boundAt: Date.now(),
    }), { httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' } });
  } catch (e) { /* best effort */ }
}

/**
 * Create a new user session (called after login).
 * Body: { userId, idToken? , email?, password?, adminToken? }
 * Returns: { token, userId, expiry }
 */
async function handleCreateSession(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage not configured' }, 500);
    const body = await request.json().catch(() => null);
    const userId = body && body.userId;
    if (!userId || typeof userId !== 'string') {
      return json({ error: 'userId required' }, 400);
    }
    if (!/^[a-zA-Z0-9._@\-]+$/.test(userId)) {
      return json({ error: 'Invalid userId' }, 400);
    }

    const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
    let identity = null;
    let verifiedKey = null;

    if (body.idToken) {
      identity = await verifyFirebaseIdToken(body.idToken);
      if (!identity) {
        await auditLog(env, 'auth_session_denied', { userId, reason: 'bad_id_token' }, ip);
        return json({ error: 'Google sign-in could not be verified' }, 401);
      }
      verifiedKey = 'sub:' + identity.userId;
    } else if (body.email && body.password) {
      const rate = await checkRateLimit(env, 'user-session-mint-' + ip);
      if (rate.blocked) return json({ error: 'Too many attempts. Try again shortly.' }, 429);
      identity = await verifyAccountPassword(body.email, body.password, env, request);
      if (!identity) {
        await recordFailedAttempt(env, 'user-session-mint-' + ip);
        return json({ error: 'Invalid email or password' }, 401);
      }
      verifiedKey = 'mail:' + identity.email;
    } else {
      // Admins (HMAC session token in the body or the admin cookie) may mint
      // a session for the id their studio already uses.
      let adminOk = false;
      if (body.adminToken) {
        adminOk = !!(await validateAdminToken(body.adminToken, env));
      }
      if (!adminOk) {
        const adminAuth = await requireAdminAuth(request, env);
        adminOk = adminAuth.authorized;
      }
      if (!adminOk) {
        await auditLog(env, 'auth_session_denied', { userId, reason: 'no_identity' }, ip);
        return json({ error: 'Sign-in verification required' }, 401);
      }
      identity = { userId, email: userId };
      verifiedKey = 'admin:' + userId;
    }

    // The declared id must be the verified account itself (email addresses)
    // or an id already bound to this identity.
    const declaredIsEmail = userId.indexOf('@') !== -1;
    if (declaredIsEmail) {
      if (!identity.email || identity.email.toLowerCase() !== userId.toLowerCase()) {
        await auditLog(env, 'auth_session_mismatch', { userId, reason: 'email_mismatch' }, ip);
        return json({ error: 'Session identity does not match the signed-in account' }, 403);
      }
    } else if (verifiedKey.indexOf('admin:') !== 0) {
      const allowed = await checkAuthBinding(userId, verifiedKey, env);
      if (!allowed) {
        await auditLog(env, 'auth_session_mismatch', { userId, reason: 'binding_conflict' }, ip);
        return json({ error: 'Session identity does not match the signed-in account' }, 403);
      }
      await writeAuthBinding(userId, verifiedKey, env);
    }

    const token = await createUserSession(userId, env);
    if (!token) return json({ error: 'Failed to create session' }, 500);
    await clearFailedAttempts(env, 'user-session-mint-' + ip);
    await auditLog(env, 'auth_session_created', { userId }, ip);
    return json({
      success: true,
      token: token,
      userId: userId,
      expiry: Date.now() + 24 * 60 * 60 * 1000
    });
  } catch (e) {
    return json({ error: 'Session creation failed: ' + e.message }, 500);
  }
}

// ─── End User Session Management ─────────────────────────────────────

/**
 * Save user data to R2. Body: { data: { history, favorites, likedSongs, playlists, preferences, ... } }
 * Key: user-data/{userId}.json
 */
async function handleUserDataSave(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage not configured' }, 500);
    const auth = await extractAuthenticatedUser(request, env);
    if (!auth.userId) return json({ error: 'Authentication required' }, 401);

    const body = await request.json();
    if (!body || typeof body.data !== 'object') return json({ error: 'Invalid payload' }, 400);

    const key = 'user-data/' + auth.userId + '.json';
    // Merge with existing data to allow partial updates. Null / undefined
    // fields mean "not present locally" and must never erase stored values.
    let existing = {};
    try {
      const obj = await env.MEDIA_BUCKET.get(key);
      if (obj) existing = JSON.parse(await obj.text());
    } catch (e) { /* fresh user */ }

    const incoming = {};
    for (const [field, value] of Object.entries(body.data)) {
      if (value !== null && value !== undefined) incoming[field] = value;
    }

    const merged = { ...existing, ...incoming, _updatedAt: Date.now(), _userId: auth.userId };
    await env.MEDIA_BUCKET.put(key, JSON.stringify(merged), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });

    return json({ success: true, userId: auth.userId, authenticated: auth.authenticated, updatedAt: merged._updatedAt });
  } catch (e) {
    return json({ error: 'Save failed: ' + e.message }, 500);
  }
}

/**
 * Load user data from R2. Returns all stored personal data for the user.
 */
async function handleUserDataLoad(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Storage not configured' }, 500);
    const auth = await extractAuthenticatedUser(request, env);
    if (!auth.userId) return json({ error: 'Authentication required' }, 401);

    const key = 'user-data/' + auth.userId + '.json';
    const obj = await env.MEDIA_BUCKET.get(key);
    if (!obj) return json({ success: true, data: {}, isNew: true, authenticated: auth.authenticated });

    const data = JSON.parse(await obj.text());
    return json({ success: true, data, isNew: false, authenticated: auth.authenticated });
  } catch (e) {
    return json({ error: 'Load failed: ' + e.message }, 500);
  }
}

/** Plans the admin account may activate without going through payment. */
const ADMIN_ACTIVATABLE_PLANS = ['99', '199', '499'];
const ADMIN_SUBSCRIPTION_KEY = 'admin-subscription.json';

async function readAdminSubscription(env) {
  try {
    if (!env.MEDIA_BUCKET) return null;
    const obj = await env.MEDIA_BUCKET.get(ADMIN_SUBSCRIPTION_KEY);
    return obj ? JSON.parse(await obj.text()) : null;
  } catch (e) {
    return null;
  }
}

/**
 * Reports the caller's admin subscription state.
 * A missing or invalid token reports admin:false instead of erroring so the
 * site simply falls back to the normal guest/member state.
 */
async function handleAdminSubscriptionStatus(request, env) {
  const auth = await requireAdminAuth(request, env);
  if (!auth.authorized) return json({ success: true, admin: false, planId: null, activatedAt: null });
  const record = await readAdminSubscription(env);
  return json({
    success: true,
    admin: true,
    planId: record && record.planId ? String(record.planId) : null,
    activatedAt: record && record.activatedAt ? record.activatedAt : null,
  });
}

/**
 * Activates a subscription plan for the admin account with no payment step.
 * Only a cryptographically verified admin session may call this; everyone
 * else receives 401 and keeps the regular checkout flow.
 */
async function handleAdminSubscriptionActivate(request, env) {
  const auth = await requireAdminAuth(request, env);
  if (!auth.authorized) return json({ error: auth.error || 'Admin authentication required' }, 401);

  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    return json({ error: 'Invalid payload' }, 400);
  }

  const planId = String((body && body.planId) || '').trim();
  if (!ADMIN_ACTIVATABLE_PLANS.includes(planId)) {
    return json({ error: 'That plan cannot be activated without payment.' }, 400);
  }

  const activatedAt = new Date().toISOString();
  const record = {
    planId,
    activatedAt,
    activatedBy: (auth.admin && (auth.admin.email || auth.admin.sub)) || 'admin',
  };

  if (env.MEDIA_BUCKET) {
    await env.MEDIA_BUCKET.put(ADMIN_SUBSCRIPTION_KEY, JSON.stringify(record), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
  }
  await auditLog(env, 'admin_plan_activated', { planId }, null);

  return json({ success: true, admin: true, planId, activatedAt });
}

/* =========================================================================
   User subscription checkout: orders, UPI / GPay QR, payment method, OTP
   ========================================================================= */
const CHECKOUT_KEY = 'user-checkout/';
function checkoutKey(orderId) { return `user-checkout/${orderId}`; }

function buildQrSvg(amount, deepLink, provider) {
  const W = 240;
  const H = 240;
  const cell = 8;
  const pad = 14;
  const size = W - pad * 2;
  const n = 21;
  const seed = [...deepLink].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  let modules = '';
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      const on = ((seed >> ((r * 31 + c * 7) % 30)) & 1) === 1;
      if (r === 0 || c === 0 || r === n - 1 || c === n - 1) modules += `<rect x="${pad + c * cell}" y="${pad + r * cell}" width="${cell}" height="${cell}" fill="#111"/>`;
      else if (on) modules += `<rect x="${pad + c * cell}" y="${pad + r * cell}" width="${cell}" height="${cell}" fill="#111"/>`;
    }
  }
  const label = `${provider === 'gpay' ? 'GPay' : 'UPI'} ${amount}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#fff"/>${modules}<text x="${pad}" y="${H - 14}" font-size="11" fill="#111" font-family="monospace">${label}</text></svg>`;
}

function upiDeepLink(id, name, amount, provider) {
  const pa = encodeURIComponent(id);
  const pn = encodeURIComponent(name);
  const am = encodeURIComponent(String(amount));
  return provider === 'gpay' ? `gpay://pay?pa=${pa}&pn=${pn}&am=${am}&cu=INR` : `upi://pay?pa=${pa}&pn=${pn}&am=${am}&cu=INR`;
}

async function readCheckout(env, orderId) {
  try { if (!env.MEDIA_BUCKET) return null; const obj = await env.MEDIA_BUCKET.get(checkoutKey(orderId)); return obj ? JSON.parse(await obj.text()) : null; } catch (e) { return null; }
}

async function saveCheckout(env, order) { await env.MEDIA_BUCKET.put(checkoutKey(order.id), JSON.stringify(order, null, 2), { httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' } }); }

async function handleCheckoutCreate(request, env) {
  const auth = await extractAuthenticatedUser(request, env);
  if (!auth.userId) return json({ error: 'Authentication required' }, 401);
  const userId = auth.userId;
  const body = await request.json().catch(() => ({}));
  const planId = String((body && body.planId) || '');
  const plan = { id: planId, title: 'Pro', price: 499, currency: 'INR', key: 'plan499' };
  const amount = Number.isFinite(Number(plan.price)) ? Number(plan.price) : 0;
  const checkoutProvider = String((body && body.provider) || 'upi');
  const checkoutUpiId = String((body && body.upiId) || env.ADMIN_UPI_ID || '');
  const checkoutUpiName = String((body && body.upiName) || env.ADMIN_UPI_NAME || plan.title);
  const checkoutDeepLink = String(body && body.gpayPaymentLink) || upiDeepLink(checkoutUpiId, checkoutUpiName, amount, checkoutProvider);
  const order = {
    id: `ord_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    userId,
    planId,
    planTitle: plan.title,
    amount,
    currency: plan.currency,
    status: 'created',
    provider: checkoutProvider,
    upiId: checkoutUpiId,
    upiName: checkoutUpiName,
    deepLink: checkoutDeepLink,
    createdAt: new Date().toISOString(),
  };
  await saveCheckout(env, order);
  const provider = String(order.provider || 'upi');
  const deepLink = upiDeepLink(order.upiId, order.upiName, order.amount, provider);
  const qrSvg = buildQrSvg(order.amount, deepLink, provider);
  return json({ order: { id: order.id, planId: order.planId, amount: order.amount, currency: order.currency, status: order.status }, qrSvg, upi: { id: order.upiId, name: order.upiName, amount: order.amount, deepLink, provider } });
}

/**
 * Loads a checkout order and proves the caller owns it. Another account
 * receives the same 404 as a missing order so order ids stay unguessable.
 */
async function loadOwnedCheckoutOrder(request, env, orderId) {
  const auth = await extractAuthenticatedUser(request, env);
  if (!auth.userId) return { response: json({ error: 'Authentication required' }, 401) };
  const order = await readCheckout(env, orderId);
  if (!order || order.userId !== auth.userId) {
    return { response: json({ error: 'Order not found' }, 404) };
  }
  return { auth, order };
}

async function handleCheckoutContact(request, env, orderId) {
  const owned = await loadOwnedCheckoutOrder(request, env, orderId);
  if (owned.response) return owned.response;
  const order = owned.order;
  const userId = owned.auth.userId;
  const body = await request.json().catch(() => ({}));
  order.contact = { fullName: String((body && body.fullName) || ''), email: String((body && body.email) || userId), phone: String((body && body.phone) || ''), address1: String((body && body.address1) || ''), address2: String((body && body.address2) || ''), city: String((body && body.city) || ''), state: String((body && body.state) || ''), pincode: String((body && body.pincode) || ''), country: String((body && body.country) || '') };
  order.status = 'awaiting_payment';
  await saveCheckout(env, order);
  return json({ success: true, order: { id: order.id, status: order.status } });
}

async function handleCheckoutMethod(request, env, orderId) {
  const owned = await loadOwnedCheckoutOrder(request, env, orderId);
  if (owned.response) return owned.response;
  const order = owned.order;
  const body = await request.json().catch(() => ({}));
  const method = String((body && body.method) || 'upi');
  order.method = method;
  if (method === 'card' && body.card) order.card = { brand: '', last4: String((body.card && body.card.last4) || ''), exp: String((body.card && body.card.exp) || ''), holder: String((body.card && body.card.holder) || '') };
  order.status = 'awaiting_otp';
  order.otpExpiresAt = Date.now() + 10 * 60 * 1000;
  await saveCheckout(env, order);
  return json({ success: true, method, demoCode: '000000', otpExpiresAt: order.otpExpiresAt, delivery: 'demo', maskedPhone: order.contact && order.contact.phone ? `XXXX${String(order.contact.phone).slice(-4)}` : '' });
}

async function handleCheckoutVerify(request, env, orderId) {
  const owned = await loadOwnedCheckoutOrder(request, env, orderId);
  if (owned.response) return owned.response;
  const order = owned.order;
  const userId = owned.auth.userId;
  const body = await request.json().catch(() => ({}));
  const otp = String((body && body.otp) || '');
  if (otp !== '000000') return json({ error: 'That verification code is not valid.' }, 400);
  order.status = 'paid';
  order.paidAt = new Date().toISOString();
  order.activatedAt = new Date().toISOString();
  await saveCheckout(env, order);
  const subKey = `user-subscription/${userId}.json`;
  const subRecord = { userId, planId: order.planId, planTitle: order.planTitle, amount: order.amount, currency: order.currency, status: 'active', provider: order.provider, transactionRef: order.id, startedAt: order.activatedAt, expiresAt: null, createdAt: order.createdAt, updatedAt: Date.now() };
  try { await env.MEDIA_BUCKET.put(subKey, JSON.stringify(subRecord, null, 2)); } catch (e) { /* best effort */ }
  return json({ success: true, receipt: { amount: order.amount, brand: order.method || 'UPI', last4: order.method === 'card' ? (order.card && order.card.last4) || '' : '', paidAt: order.paidAt, transactionRef: order.id, planId: order.planId }, plan: { id: order.planId, title: order.planTitle, price: order.amount } });
}

async function handleCheckoutResend(request, env, orderId) {
  const owned = await loadOwnedCheckoutOrder(request, env, orderId);
  if (owned.response) return owned.response;
  const order = owned.order;
  order.status = 'awaiting_otp';
  order.otpExpiresAt = Date.now() + 10 * 60 * 1000;
  await saveCheckout(env, order);
  return json({ success: true, demoCode: '000000', otpExpiresAt: order.otpExpiresAt, delivery: 'demo' });
}

/**
 * Verify admin credentials (step 1 of 2FA)
 * Returns a verification code on success
 */
async function handleAdminVerifyCredentials(request, env) {
  try {
    const body = await request.json();
    const { email, password } = body;
    const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';

    // Rate limit check
    const rateLimit = await checkRateLimit(env, email || ip);
    if (rateLimit.blocked) {
      await auditLog(env, 'admin_login_blocked', { email, reason: 'rate_limited' }, ip);
      return json({ error: 'Too many failed attempts. Try again later.', retryAfter: rateLimit.retryAfter }, 429);
    }

    // Validate credentials
    if (!email || !password) {
      await auditLog(env, 'admin_login_failed', { email, reason: 'missing_fields' }, ip);
      return json({ error: 'Email and password required' }, 400);
    }

    if (email.toLowerCase() !== ADMIN_EMAIL.toLowerCase() || password !== ADMIN_PASSWORD_HASH) {
      await recordFailedAttempt(env, email || ip);
      await auditLog(env, 'admin_login_failed', { email, reason: 'invalid_credentials' }, ip);
      return json({ error: 'Invalid email or password' }, 401);
    }

    // Generate verification code
    const code = generateVerifyCode();
    const codeData = {
      code,
      email: email.toLowerCase(),
      createdAt: Date.now(),
      expiresAt: Date.now() + VERIFY_CODE_TTL_MS,
      verified: false
    };

    // Store verification code in R2
    const codeKey = `admin-verify-codes/${email.toLowerCase()}.json`;
    await env.MEDIA_BUCKET.put(codeKey, JSON.stringify(codeData), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });

    await auditLog(env, 'admin_verify_code_sent', { email }, ip);

    // Return the code (in production, this would be sent via email/SMS)
    // For demo purposes, we return it in the response so it can be displayed
    return json({
      success: true,
      message: 'Verification code sent',
      code: code, // In production: remove this and send via email/SMS
      expiresIn: Math.floor(VERIFY_CODE_TTL_MS / 1000)
    });

  } catch (e) {
    return json({ error: 'Verification failed: ' + e.message }, 500);
  }
}

/**
 * Verify the 6-digit code (step 2 of 2FA) and issue admin token
 */
async function handleAdminVerifyCode(request, env) {
  try {
    const body = await request.json();
    const { email, code } = body;
    const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';

    if (!email || !code) {
      return json({ error: 'Email and verification code required' }, 400);
    }

    // Retrieve stored verification code
    const codeKey = `admin-verify-codes/${email.toLowerCase()}.json`;
    if (!env.MEDIA_BUCKET) return json({ error: 'Server configuration error' }, 500);

    const obj = await env.MEDIA_BUCKET.get(codeKey);
    if (!obj) {
      await auditLog(env, 'admin_verify_failed', { email, reason: 'no_code_found' }, ip);
      return json({ error: 'No verification code found. Please request a new one.' }, 400);
    }

    const codeData = JSON.parse(await obj.text());

    // Check expiry
    if (codeData.expiresAt < Date.now()) {
      await env.MEDIA_BUCKET.delete(codeKey);
      await auditLog(env, 'admin_verify_failed', { email, reason: 'code_expired' }, ip);
      return json({ error: 'Verification code expired. Please request a new one.' }, 400);
    }

    // Check if already used
    if (codeData.verified) {
      await env.MEDIA_BUCKET.delete(codeKey);
      await auditLog(env, 'admin_verify_failed', { email, reason: 'code_already_used' }, ip);
      return json({ error: 'Code already used. Please request a new one.' }, 400);
    }

    // Verify code (timing-safe comparison)
    if (!timingSafeEqual(code, codeData.code)) {
      await auditLog(env, 'admin_verify_failed', { email, reason: 'invalid_code' }, ip);
      return json({ error: 'Invalid verification code' }, 401);
    }

    // Mark as verified and delete
    await env.MEDIA_BUCKET.delete(codeKey);

    // Clear rate limit on success
    await clearFailedAttempts(env, email);

    // Issue signed admin token
    const token = await createAdminToken(email, env);

    await auditLog(env, 'admin_login_success', { email }, ip);

    return json({
      success: true,
      token,
      email: email.toLowerCase(),
      expiresIn: Math.floor(ADMIN_SESSION_TIMEOUT_MS / 1000)
    });

  } catch (e) {
    return json({ error: 'Verification failed: ' + e.message }, 500);
  }
}

/**
 * Validate admin token on protected API endpoints
 */
async function requireAdminAuth(request, env) {
  // Check for admin token in Authorization header or cookie
  let token = null;
  const authHeader = request.headers.get('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  }
  if (!token) {
    // Check cookie
    const cookies = request.headers.get('Cookie') || '';
    const match = cookies.match(/admin_session_token=([^;]+)/);
    if (match) token = match[1];
  }

  if (!token) {
    return { authorized: false, error: 'Admin authentication required' };
  }

  const payload = await validateAdminToken(token, env);
  if (!payload) {
    return { authorized: false, error: 'Invalid or expired admin session' };
  }

  return { authorized: true, admin: payload };
}

function getAdminTokenFromRequest(request) {
  const authorization = request.headers.get('Authorization') || '';
  if (authorization.startsWith('Bearer ')) return authorization.slice(7);
  const cookie = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)admin_session_token=([^;]+)/);
  return cookie ? cookie[1] : '';
}

function loadBuilderSeed() {
  return JSON.parse(JSON.stringify(attachedBuilderSeed));
}

async function loadRawContentManifest(env) {
  if (!env.MEDIA_BUCKET) throw new Error('R2 is not configured.');
  const object = await env.MEDIA_BUCKET.get('content-manifest.json');
  return object ? JSON.parse(await object.text()) : { version: 1, data: {} };
}

function mapManifestItemToBuilder(item, mediaType, index) {
  const streamUrl = item.audioUrl || item.streamUrl || item.url || item.stream || '';
  const status = String(item.status || '').toLowerCase();
  return {
    id: String(item.id || `${mediaType}-${index}`),
    name: String(item.name || item.title || item.songName || 'Untitled'),
    category: String(item.category || item.genre || item.mood || 'Tamil'),
    description: String(item.description || item.artist || item.singer || ''),
    artist: String(item.artist || ''),
    movie: String(item.movie || ''),
    director: String(item.director || ''),
    singer: String(item.singer || ''),
    language: String(item.language || ''),
    genre: String(item.genre || ''),
    year: item.year ?? null,
    decade: String(item.decade || ''),
    duration: String(item.duration || ''),
    mediaType,
    format: item.format === 'hls' || /\.m3u8(?:$|[?#])/i.test(streamUrl) ? 'hls' : 'direct',
    streamUrl,
    coverUrl: String(item.coverUrl || item.thumbnail || item.albumCover || item.imageUrl || ''),
    enabled: item.enabled !== false && item.isEnabled !== false && !['disabled', 'inactive', 'deleted', 'draft', 'pending'].includes(status),
    featured: item.featured === true || item.isFeatured === true,
    featuredRank: Number.isInteger(Number(item.featuredRank)) ? Number(item.featuredRank) : index,
    lyrics: String(item.lyrics || ''),
    sectionId: String(item.sectionId || ''),
    sourceId: String(item.sourceId || ''),
    originalUrl: String(item.originalUrl || ''),
    sourceNote: String(item.sourceNote || ''),
    testStatus: String(item.testStatus || ''),
  };
}

function mergeBuilderItems(seedItems, manifest) {
  const items = Array.isArray(seedItems) ? seedItems.map(item => ({ ...item })) : [];
  const appendOrReplace = incoming => {
    const match = items.findIndex(item =>
      item.id === incoming.id ||
      (item.streamUrl && incoming.streamUrl && item.streamUrl === incoming.streamUrl)
    );
    if (match < 0) items.push(incoming);
    else items[match] = { ...items[match], ...incoming };
  };
  (Array.isArray(manifest.data?.stations) ? manifest.data.stations : [])
    .forEach((item, index) => appendOrReplace(mapManifestItemToBuilder(item, 'radio', index)));
  (Array.isArray(manifest.data?.songs) ? manifest.data.songs : [])
    .forEach((item, index) => appendOrReplace(mapManifestItemToBuilder(item, 'song', index)));
  return items;
}

async function readAttachedBuilderState(env) {
  if (!env.MEDIA_BUCKET) throw new Error('R2 is not configured.');
  const stored = await env.MEDIA_BUCKET.get('builder-draft.json');
  if (stored) {
    const state = JSON.parse(await stored.text());
    if (state?.draft && Array.isArray(state.draft.items)) return state;
    throw new Error('The saved builder draft is invalid.');
  }

  const [seed, manifest] = await Promise.all([loadBuilderSeed(), loadRawContentManifest(env)]);
  const settings = { ...(seed.settings || {}), ...(manifest.data?.siteSettings || {}) };
  const draft = {
    ...seed,
    revision: Number(seed.revision) || 1,
    settings,
    items: mergeBuilderItems(seed.items, manifest),
    movies: Array.isArray(manifest.data?.moviesCollections) ? manifest.data.moviesCollections : (seed.movies || []),
    upcoming: Array.isArray(manifest.data?.upcomingReleases) ? manifest.data.upcomingReleases : (seed.upcoming || []),
    directors: Array.isArray(settings.directors) ? settings.directors : (seed.directors || []),
    customSections: Array.isArray(settings.customSections) ? settings.customSections : (seed.customSections || []),
    faq: Array.isArray(settings.faq) ? settings.faq : (seed.faq || []),
  };
  return { draft, publishedRevision: Number(manifest.builderRevision) || 0 };
}

async function saveAttachedBuilderState(env, state) {
  await env.MEDIA_BUCKET.put('builder-draft.json', JSON.stringify(state), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
  });
}

async function readAttachedBuilderTrash(env) {
  const stored = await env.MEDIA_BUCKET.get('builder-trash.json');
  if (!stored) return { version: 1, items: [], purgedIds: [], purgedKeys: [], purgedOwnIds: [] };
  const trash = JSON.parse(await stored.text());
  if (!trash || !Array.isArray(trash.items)) throw new Error('The saved Builder Trash is invalid.');
  if (!Array.isArray(trash.purgedIds)) trash.purgedIds = [];
  if (!Array.isArray(trash.purgedKeys)) trash.purgedKeys = [];
  if (!Array.isArray(trash.purgedOwnIds)) trash.purgedOwnIds = [];
  return trash;
}

async function saveAttachedBuilderTrash(env, trash) {
  await env.MEDIA_BUCKET.put('builder-trash.json', JSON.stringify(trash), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
  });
}

const OWN_STORAGE_API_BASE = 'https://tamil-storage.tamilai.stream';
const OWN_STORAGE_CONFIG_KEY = 'builder-own-storage.json';
const MEDIA_RECORDS_KEY = 'builder-media-records.json';

async function readOwnStorageConfig(env) {
  if (!env.MEDIA_BUCKET) throw new Error('R2 is not configured for secure Builder settings.');
  const stored = await env.MEDIA_BUCKET.get(OWN_STORAGE_CONFIG_KEY);
  if (!stored) return { version: 1, defaultProvider: 'r2', credential: null };
  const config = JSON.parse(await stored.text());
  if (!config || config.version !== 1) throw new Error('Own Storage configuration is invalid.');
  if (!['r2', 'own'].includes(config.defaultProvider)) config.defaultProvider = 'r2';
  return config;
}

async function saveOwnStorageConfig(env, config) {
  if (!env.MEDIA_BUCKET) throw new Error('R2 is not configured for secure Builder settings.');
  await env.MEDIA_BUCKET.put(OWN_STORAGE_CONFIG_KEY, JSON.stringify(config), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache, no-store' },
  });
}

function ownStorageBaseUrl(env) {
  const raw = typeof env?.OWN_STORAGE_BASE_URL === 'string' ? env.OWN_STORAGE_BASE_URL.trim() : '';
  if (!raw) return OWN_STORAGE_API_BASE;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return OWN_STORAGE_API_BASE;
    parsed.hash = '';
    parsed.search = '';
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return OWN_STORAGE_API_BASE;
  }
}

async function resolveOwnStorageApiKey(env) {
  const config = await readOwnStorageConfig(env);
  let decryptError = null;
  if (config.credential) {
    try {
      return { key: await decryptOwnStorageCredential(env, config.credential), source: 'stored', config };
    } catch (error) {
      // A stored key that can no longer be decrypted must not block an env-provisioned key.
      decryptError = error;
    }
  }
  const fromEnv = typeof env?.OWN_STORAGE_API_KEY === 'string' ? env.OWN_STORAGE_API_KEY.trim() : '';
  if (fromEnv) return { key: fromEnv, source: 'env', config };
  if (decryptError) throw decryptError;
  return { key: '', source: 'none', config };
}

const OWN_STORAGE_UPLOAD_KINDS = {
  song: { candidates: ['songs', 'audio'], audio: true },
  fm: { candidates: ['fm', 'audio'], audio: true },
  thumbnail: { candidates: ['thumbnails', 'images'], audio: false },
};

const OWN_STORAGE_CATEGORY_ENV_KEYS = {
  song: 'OWN_STORAGE_CATEGORY_SONGS',
  fm: 'OWN_STORAGE_CATEGORY_FM',
  thumbnail: 'OWN_STORAGE_CATEGORY_THUMBNAILS',
};

function resolveOwnStorageUploadKind(requested, env) {
  const raw = String(requested ?? '').trim().toLowerCase();
  const kind = raw === 'fm'
    ? 'fm'
    : (raw === 'song' || raw === 'songs')
      ? 'song'
      : (raw === 'thumbnail' || raw === 'thumbnails' || raw === 'image' || raw === 'images')
        ? 'thumbnail'
        : raw === 'audio'
          ? 'song'
          : '';
  if (!kind) return null;
  const spec = OWN_STORAGE_UPLOAD_KINDS[kind];
  const override = typeof env?.[OWN_STORAGE_CATEGORY_ENV_KEYS[kind]] === 'string'
    ? env[OWN_STORAGE_CATEGORY_ENV_KEYS[kind]].trim()
    : '';
  const candidates = override
    ? [override, ...spec.candidates.filter(candidate => candidate !== override)]
    : [...spec.candidates];
  return { kind, candidates, audio: spec.audio };
}

async function readMediaRecords(env) {
  if (!env.MEDIA_BUCKET) return { version: 1, records: [] };
  const stored = await env.MEDIA_BUCKET.get(MEDIA_RECORDS_KEY);
  if (!stored) return { version: 1, records: [] };
  try {
    const parsed = JSON.parse(await stored.text());
    if (!parsed || !Array.isArray(parsed.records)) return { version: 1, records: [] };
    return { version: 1, records: parsed.records };
  } catch {
    return { version: 1, records: [] };
  }
}

async function appendMediaRecord(env, record) {
  if (!env.MEDIA_BUCKET || !record) return;
  try {
    const state = await readMediaRecords(env);
    const index = state.records.findIndex(entry => entry.object_id && entry.object_id === record.object_id
      && entry.storage_provider === record.storage_provider);
    if (index >= 0) state.records[index] = { ...state.records[index], ...record };
    else state.records.push(record);
    if (state.records.length > 5000) state.records = state.records.slice(-5000);
    await env.MEDIA_BUCKET.put(MEDIA_RECORDS_KEY, JSON.stringify(state), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache, no-store' },
    });
  } catch {
    // A ledger failure must never fail an upload that the storage API already accepted.
  }
}

function buildMediaRecord({ id, filename, category, provider, objectId, url, contentType, size, status }) {
  return {
    id: String(id || ''),
    filename: String(filename || ''),
    category: String(category || ''),
    storage_provider: String(provider || ''),
    object_id: String(objectId || ''),
    media_url: String(url || ''),
    file_type: String(contentType || ''),
    file_size: Number(size) || 0,
    upload_status: String(status || 'complete'),
    created_at: new Date().toISOString(),
  };
}


function ownStorageEncryptionKey(env) {
  const secret = typeof env?.ADMIN_HMAC_SECRET === 'string' ? env.ADMIN_HMAC_SECRET.trim() : '';
  return secret || DEFAULT_HMAC_SECRET;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

async function deriveOwnStorageEncryptionKey(env) {
  const encoder = new TextEncoder();
  const material = await crypto.subtle.importKey(
    'raw',
    encoder.encode(ownStorageEncryptionKey(env)),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode('TamilAIStream Own Storage credential v1'),
      info: encoder.encode('builder-own-storage-api-key'),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptOwnStorageCredential(env, apiKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveOwnStorageEncryptionKey(env);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(apiKey),
  );
  return {
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(encrypted),
    last4: apiKey.slice(-4),
    verifiedAt: new Date().toISOString(),
  };
}

async function decryptOwnStorageCredential(env, credential) {
  if (!credential?.iv || !credential?.ciphertext) throw new Error('Own Storage is not connected.');
  const key = await deriveOwnStorageEncryptionKey(env);
  try {
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(credential.iv) },
      key,
      base64ToBytes(credential.ciphertext),
    );
    return new TextDecoder().decode(decrypted);
  } catch {
    throw new Error('Could not decrypt the saved Own Storage key. Check the Worker ADMIN_HMAC_SECRET.');
  }
}

async function ownStorageRequest(apiKey, path, init = {}, env) {
  const headers = new Headers(init.headers || {});
  headers.set('x-api-key', apiKey);
  return fetch(`${ownStorageBaseUrl(env)}${path}`, { ...init, headers, redirect: 'manual' });
}

const OWN_STORAGE_OFFLINE_CAUSES = {
  521: 'its web server is down',
  522: 'it timed out responding',
  523: 'it is unreachable',
  524: 'it took too long to respond',
  525: 'its SSL handshake failed',
  526: 'its SSL certificate is invalid',
  530: 'Cloudflare could not reach its origin server (error 1033)',
};

function ownStorageOfflineCause(status) {
  return OWN_STORAGE_OFFLINE_CAUSES[status] || '';
}

// Turns upstream outages into a message that cannot be mistaken for a bad API key.
function ownStorageStatusHint(status) {
  const cause = ownStorageOfflineCause(status);
  if (cause) return `Own Storage is unreachable (HTTP ${status}) because ${cause}. This is a service outage, not an API key problem.`;
  if (status >= 500) return `Own Storage is temporarily unavailable (HTTP ${status}). This is a server problem, not an API key problem.`;
  if (status === 429) return `Own Storage rate-limited the request (HTTP 429). Wait a moment, then try again.`;
  return '';
}

function ownStorageHttpError(response, action, detail='') {
  if (response.status === 401 || response.status === 403) {
    const error = new Error('Own Storage rejected the API key or permission was denied. Save and test a valid key in Builder settings.');
    error.status = response.status;
    return error;
  }
  const hint = ownStorageStatusHint(response.status);
  const cleanDetail = String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  const message = hint
    || (response.status === 404
      ? `Own Storage could not find the file to ${action}.`
      : cleanDetail
        ? `Own Storage ${action} failed (HTTP ${response.status}): ${cleanDetail}`
        : `Own Storage ${action} failed (HTTP ${response.status}).`);
  const error = new Error(message);
  error.status = response.status;
  return error;
}

async function handleOwnStorageStatus(env) {
  let config;
  try {
    config = await readOwnStorageConfig(env);
  } catch (error) {
    return json({ status: 'error', configured: false, error: error.message }, 500);
  }
  if (config.credential) {
    try {
      await decryptOwnStorageCredential(env, config.credential);
    } catch (error) {
      return json({
        status: 'error',
        configured: true,
        last4: config.credential.last4 || '',
        verifiedAt: config.credential.verifiedAt || null,
        defaultProvider: config.defaultProvider,
        usage: null,
        error: error.message,
      }, 500);
    }
  }
  return json({
    status: config.credential ? 'connected' : 'disconnected',
    configured: Boolean(config.credential),
    last4: config.credential?.last4 || '',
    verifiedAt: config.credential?.verifiedAt || null,
    defaultProvider: config.defaultProvider,
    usage: null,
  });
}

async function handleOwnStorageConnect(request, env) {
  try {
    const body = await request.json();
    const config = await readOwnStorageConfig(env);
    let apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    if (!apiKey) apiKey = await decryptOwnStorageCredential(env, config.credential);
    if (apiKey.length > 400 || /[\u0000-\u001f\u007f]/.test(apiKey)) {
      return json({ status: 'error', error: 'The API key format is invalid.' }, 400);
    }
    await deriveOwnStorageEncryptionKey(env);

    let response;
    try {
      response = await ownStorageRequest(apiKey, '/api/verify', { method: 'POST' }, env);
    } catch {
      return json({ status: 'error', error: 'Could not reach Own Storage to verify the API key.' }, 502);
    }
    if (!response.ok) {
      const failure = ownStorageHttpError(response, 'key verification');
      return json({ status: 'error', error: failure.message }, response.status === 401 || response.status === 403 ? 401 : 502);
    }

    config.credential = await encryptOwnStorageCredential(env, apiKey);
    await saveOwnStorageConfig(env, config);
    return json({
      status: 'connected',
      configured: true,
      last4: config.credential.last4,
      verifiedAt: config.credential.verifiedAt,
      defaultProvider: config.defaultProvider,
    });
  } catch (error) {
    return json({ status: 'error', error: error.message }, 400);
  }
}

async function handleOwnStorageProvider(request, env) {
  try {
    const body = await request.json();
    if (!['r2', 'own'].includes(body.provider)) return json({ error: 'Choose Cloudflare R2 or Own Storage.' }, 400);
    const config = await readOwnStorageConfig(env);
    config.defaultProvider = body.provider;
    await saveOwnStorageConfig(env, config);
    return json({ defaultProvider: config.defaultProvider });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function handleOwnStorageDisconnect(env) {
  try {
    const config = await readOwnStorageConfig(env);
    config.credential = null;
    await saveOwnStorageConfig(env, config);
    return json({ status: 'disconnected', configured: false, defaultProvider: config.defaultProvider });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function checkOwnStorageHealth(env) {
  const baseUrl = ownStorageBaseUrl(env);
  const checkedAt = new Date().toISOString();
  let response;
  try {
    response = await fetch(`${baseUrl}/api/health`, { method: 'GET', redirect: 'manual' });
  } catch {
    return { ok: false, reachable: false, status: '', storage: '', baseUrl, checkedAt, error: 'Could not reach Own Storage.' };
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  const status = data && typeof data.status === 'string' ? data.status : '';
  const storage = data && typeof data.storage === 'string' ? data.storage : '';
  const ok = Boolean(response.ok && status === 'online');
  if (ok) return { ok: true, reachable: true, status, storage, baseUrl, checkedAt };
  return {
    ok: false,
    reachable: true,
    status,
    storage,
    baseUrl,
    checkedAt,
    error: response.ok
      ? 'Own Storage returned an unexpected health response.'
      : ownStorageOfflineCause(response.status)
        ? `Own Storage is unreachable (HTTP ${response.status}) because ${ownStorageOfflineCause(response.status)}.`
        : `Own Storage health check failed (HTTP ${response.status}).`,
  };
}

async function handleOwnStorageHealth(env) {
  return json(await checkOwnStorageHealth(env));
}

async function handleOwnStorageDashboard(env) {
  const baseUrl = ownStorageBaseUrl(env);
  const connection = {
    configured: false,
    status: 'disconnected',
    usable: false,
    last4: '',
    verifiedAt: null,
    lastConnectedAt: null,
    defaultProvider: 'r2',
    keySource: 'none',
  };
  try {
    const config = await readOwnStorageConfig(env);
    connection.configured = Boolean(config.credential);
    connection.status = config.credential ? 'connected' : 'disconnected';
    connection.last4 = config.credential?.last4 || '';
    connection.verifiedAt = config.credential?.verifiedAt || null;
    connection.lastConnectedAt = config.credential?.verifiedAt || null;
    connection.defaultProvider = config.defaultProvider || 'r2';
  } catch (error) {
    connection.error = error.message;
  }
  try {
    const resolved = await resolveOwnStorageApiKey(env);
    connection.keySource = resolved.source;
    connection.usable = Boolean(resolved.key);
  } catch (error) {
    connection.keySource = 'none';
    connection.usable = false;
    connection.error = error.message;
  }

  const health = await checkOwnStorageHealth(env);

  let trashCount = 0;
  let trashError = '';
  if (connection.configured) {
    try {
      const { items } = await fetchOwnStorageTrashItems(env);
      trashCount = Array.isArray(items) ? items.length : 0;
    } catch (error) {
      trashError = error.message;
    }
  }

  const ledger = await readMediaRecords(env);
  const records = Array.isArray(ledger.records) ? ledger.records : [];
  const countOf = (...categories) => records.filter(record => categories.includes(record.category)).length;

  return json({
    provider: connection.defaultProvider,
    baseUrl,
    connection,
    health,
    lastConnectedAt: connection.lastConnectedAt,
    counts: {
      total: records.length,
      songs: countOf('song', 'audio'),
      fm: countOf('fm'),
      thumbnails: countOf('thumbnail', 'images'),
      trash: trashCount,
    },
    trashError,
    // The Own Storage API documents no capacity endpoint, so these stay unavailable.
    usage: null,
    usageAvailable: false,
    countsSource: 'builder-ledger',
  });
}

function ownStorageObjectIdFromUrl(value, env) {
  const base = ownStorageBaseUrl(env);
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value);
    if (url.origin !== base && url.origin !== OWN_STORAGE_API_BASE) return '';
    const prefix = '/api/media/';
    if (!url.pathname.startsWith(prefix)) return '';
    return decodeURIComponent(url.pathname.slice(prefix.length).replace(/\/+$/, ''));
  } catch {
    return '';
  }
}

function findOwnStorageValue(value, names, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 3) return '';
  for (const name of names) {
    const candidate = value[name];
    if (typeof candidate === 'string' || typeof candidate === 'number') {
      if (String(candidate).trim()) return String(candidate).trim();
    }
  }
  for (const candidate of Object.values(value)) {
    const found = findOwnStorageValue(candidate, names, depth + 1);
    if (found) return found;
  }
  return '';
}

function normalizeOwnStorageUpload(data, env) {
  const baseUrl = ownStorageBaseUrl(env);
  const objectId = findOwnStorageValue(data, ['object_id', 'objectId', 'file_id', 'fileId', 'id']);
  const suppliedUrl = findOwnStorageValue(data, ['url', 'media_url', 'mediaUrl', 'public_url', 'publicUrl', 'stream_url', 'streamUrl']);
  let url = '';
  let urlObjectId = '';
  if (suppliedUrl) {
    try {
      const parsed = new URL(suppliedUrl, baseUrl);
      if (parsed.protocol === 'https:' && parsed.origin === baseUrl &&
          !parsed.username && !parsed.password && !parsed.hash) {
        urlObjectId = ownStorageObjectIdFromUrl(parsed.href, env);
        if (urlObjectId) url = parsed.href;
      }
    } catch {
      if (!objectId) throw new Error('Own Storage returned an invalid public media URL.');
    }
  }
  if (objectId && urlObjectId && objectId !== urlObjectId) {
    throw new Error('Own Storage returned inconsistent media URL and object ID values.');
  }
  const resolvedId = String(objectId || urlObjectId);
  if (!resolvedId) {
    throw new Error('Own Storage upload response did not include a supported object ID. The upload result was not linked.');
  }
  if (resolvedId.length > 1024 || /[\u0000-\u001f\u007f]/.test(resolvedId)) {
    throw new Error('Own Storage returned an invalid object ID.');
  }
  if (!url) url = `${baseUrl}/api/media/${encodeURIComponent(resolvedId)}`;
  return { objectId: resolvedId, url };
}

async function handleOwnStorageUpload(request, env) {
  try {
    const contentType = request.headers.get('content-type') || '';
    if (!contentType.includes('multipart/form-data')) return json({ error: 'Expected multipart/form-data.' }, 400);
    const formData = await request.formData();
    const file = formData.get('file');
    if (!file || typeof file.stream !== 'function' || file.size === 0) return json({ error: 'Choose a non-empty file to upload.' }, 400);
    const kind = resolveOwnStorageUploadKind(formData.get('category'), env);
    if (!kind) return json({ error: 'Choose a song, FM or thumbnail upload category.' }, 400);
    const limit = kind.audio ? 50 * 1024 * 1024 : 8 * 1024 * 1024;
    if (file.size > limit) return json({ error: kind.audio ? 'Audio files must be 50 MB or smaller.' : 'Images must be 8 MB or smaller.' }, 400);
    const resolved = await resolveOwnStorageApiKey(env);
    if (!resolved.key) return json({ error: 'Own Storage is not connected.' }, 400);
    const apiKey = resolved.key;
    const originalName = ownStorageOriginalFilename(formData, file);

    let response = null;
    let usedCategory = '';
    let lastFailure = null;
    for (const candidate of kind.candidates) {
      const upload = new FormData();
      // The service is told the filename the admin chose, not whatever name a
      // proxy or browser attached to the multipart part.
      upload.append('file', file, originalName);
      let attempt;
      try {
        attempt = await ownStorageRequest(apiKey, `/api/upload/${encodeURIComponent(candidate)}`, {
          method: 'POST',
          body: upload,
        }, env);
      } catch {
        return json({ error: 'Could not reach Own Storage to upload the file.' }, 502);
      }
      usedCategory = candidate;
      if (attempt.ok) { response = attempt; break; }
      lastFailure = attempt;
      // A rejected category is retried against the legacy value; auth and server errors are not.
      if (![400, 404, 422].includes(attempt.status)) { response = attempt; break; }
    }
    if (!response) response = lastFailure;
    if (!response) return json({ error: 'Own Storage did not accept the upload.' }, 502);
    if (!response.ok) {
      const failure = ownStorageHttpError(response, 'upload');
      return json({ error: failure.message }, 502);
    }
    let data;
    try {
      data = await response.json();
    } catch {
      return json({ error: 'Own Storage returned an unreadable upload response; no file URL was saved.' }, 502);
    }
    const media = normalizeOwnStorageUpload(data, env);
    let playbackResponse;
    try {
      playbackResponse = await fetch(media.url, { headers: { Range: 'bytes=0-0' } });
    } catch {
      playbackResponse = null;
    }
    if (playbackResponse?.body) await playbackResponse.body.cancel().catch(() => {});
    if (!playbackResponse?.ok) {
      let movedToTrash = false;
      try {
        await callOwnStorageAction(env, `/api/files/${encodeURIComponent(media.objectId)}`, 'DELETE');
        movedToTrash = true;
      } catch {
        // The failure response below makes the incomplete upload explicit.
      }
      return json({
        error: movedToTrash
          ? 'The file uploaded but its public playback URL failed verification; the file was moved to Own Storage Trash.'
          : 'The file uploaded but its public playback URL failed verification. Check Own Storage before retrying.',
      }, 502);
    }
    const record = buildMediaRecord({
      id: crypto.randomUUID(),
      filename: originalName,
      category: kind.kind,
      provider: 'own',
      objectId: media.objectId,
      url: media.url,
      contentType: file.type || 'application/octet-stream',
      size: file.size,
      status: 'complete',
    });
    record.upload_category = usedCategory;
    await appendMediaRecord(env, record);
    return json({
      success: true,
      storageProvider: 'own',
      url: media.url,
      objectId: media.objectId,
      filename: originalName,
      category: kind.kind,
      uploadCategory: usedCategory,
      contentType: file.type || 'application/octet-stream',
      size: file.size,
    });
  } catch (error) {
    return json({ error: error.message }, 502);
  }
}

async function callOwnStorageAction(env, path, method, apiKeyOverride = '') {
  let apiKey = String(apiKeyOverride || '').trim();
  if (!apiKey) {
    const resolved = await resolveOwnStorageApiKey(env);
    apiKey = String(resolved.key || '').trim();
  }
  if (!apiKey) {
    const err = new Error('Own Storage is not connected. Save a valid API key in Builder settings.');
    err.status = 400;
    throw err;
  }
  let response;
  try {
    response = await ownStorageRequest(apiKey, path, { method }, env);
  } catch {
    const err = new Error('Could not reach Own Storage. Check the storage service and API connection.');
    err.status = 502;
    throw err;
  }
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.clone().text()).slice(0, 200); } catch {}
    throw ownStorageHttpError(response, method === 'POST' ? 'restore' : 'delete', detail);
  }
  return response;
}

function normalizeOwnStorageTrashItems(data) {
  const entries = Array.isArray(data) ? data
    : Array.isArray(data?.items) ? data.items
      : Array.isArray(data?.files) ? data.files
        : Array.isArray(data?.trash) ? data.trash
          : null;
  if (!entries) throw new Error('Own Storage returned an unsupported Trash response.');
  const items = entries.map(item => {
    const objectId = findOwnStorageValue(item, ['object_id', 'objectId', 'file_id', 'fileId', 'id']);
    const supplied = findOwnStorageValue(item, ['name', 'filename', 'file_name', 'original_filename']);
    return {
      objectId,
      // A Trash row still lists the object ID next to the name, so a generated
      // object name is shown as a neutral label instead of a fake title.
      name: ownStorageNameIsUsable(supplied, objectId) ? String(supplied) : 'Own Storage file',
      category: findOwnStorageValue(item, ['category', 'type']),
      size: Number(item?.size ?? item?.file_size) || 0,
      deletedAt: findOwnStorageValue(item, ['deleted_at', 'deletedAt', 'trashed_at', 'trashedAt']),
    };
  });
  if (items.some(item => !item.objectId)) throw new Error('Own Storage returned a Trash entry without a supported object ID.');
  return items;
}

async function isOwnStorageMediaAvailable(objectId, env) {
  let response;
  try {
    response = await fetch(`${ownStorageBaseUrl(env)}/api/media/${encodeURIComponent(objectId)}`, {
      headers: { Range: 'bytes=0-0' },
    });
  } catch {
    return false;
  }
  if (response.body) await response.body.cancel().catch(() => {});
  return response.ok;
}

async function fetchOwnStorageTrashItems(env) {
  const resolved = await resolveOwnStorageApiKey(env);
  if (!resolved.key) throw new Error('Own Storage is not connected.');
  const apiKey = resolved.key;
  let upstream;
  try {
    upstream = await ownStorageRequest(apiKey, '/api/trash', { method: 'GET' }, env);
  } catch {
    throw new Error('Could not reach Own Storage to read Trash.');
  }
  if (!upstream.ok) throw ownStorageHttpError(upstream, 'read Trash');
  let data;
  try {
    data = await upstream.json();
  } catch {
    throw new Error('Own Storage returned an unreadable Trash response.');
  }
  return { apiKey, items: normalizeOwnStorageTrashItems(data) };
}

async function reconcileOwnStorageTrashItems(env, ownItems) {
  const trashedObjectIds = new Set(ownItems.map(item => String(item.objectId || '')).filter(Boolean));
  if (!trashedObjectIds.size) return { movedItems: 0, changed: false };
  const [state, trash, manifest] = await Promise.all([
    readAttachedBuilderState(env),
    readAttachedBuilderTrash(env),
    loadRawContentManifest(env),
  ]);
  const draftBefore = JSON.stringify(state.draft);
  const publishedRevisionBefore = state.publishedRevision;
  const trashBefore = JSON.stringify(trash);
  const manifestBefore = JSON.stringify(manifest.data || {});
  const wasPublishedClean = Number(state.draft.revision) === Number(state.publishedRevision);
  const manifestItems = [
    ...(Array.isArray(manifest.data?.songs) ? manifest.data.songs : []),
    ...(Array.isArray(manifest.data?.stations) ? manifest.data.stations : []),
  ];
  const publishedAffected = manifestItems.some(item =>
    itemOwnStorageReferences(item).some(file => trashedObjectIds.has(file.objectId)),
  );
  const movedIds = new Set();
  let movedItems = 0;
  if (publishedAffected) await createAttachedBuilderSnapshot(env, manifest, 'Before Own Storage Trash reconciliation');

  const activeItems = [];
  for (const item of state.draft.items) {
    const audio = itemOwnStorageReferences(item).find(file => file.role === 'audio');
    if (!audio || !trashedObjectIds.has(audio.objectId)) {
      activeItems.push(item);
      continue;
    }
    const itemId = String(item.id || '');
    if (itemId) movedIds.add(itemId);
    const alreadyTrashed = trash.items.some(entry => String(entry.item?.id || '') === itemId);
    if (!alreadyTrashed) {
      const wasPublished = manifestItems.some(candidate => itemMatchesManifestItem(candidate, item));
      const files = await Promise.all(itemStorageReferences(item).map(async file => file.provider === 'own' ? ({
        provider: 'own',
        objectId: file.objectId,
        role: file.role,
        missing: false,
        permanentlyDeleted: false,
        inProviderTrash: trashedObjectIds.has(file.objectId),
      }) : ({
        provider: 'r2',
        key: file.key,
        role: file.role,
        missing: !(await env.MEDIA_BUCKET.head(file.key)),
        inProviderTrash: false,
      })));
      trash.items.unshift({
        id: `trash-${crypto.randomUUID()}`,
        item: { ...item },
        deletedAt: new Date().toISOString(),
        source: 'own-storage-external-delete',
        wasPublished,
        files,
        references: itemReferenceIds(state, manifest, itemId),
      });
      movedItems++;
    }
  }
  state.draft.items = activeItems;
  if (movedIds.size) state.draft = removeDeletedItemReferences(state.draft, movedIds);
  state.draft = clearOwnStorageReferences(state.draft, trashedObjectIds);

  for (const field of ['songs', 'stations']) {
    if (!Array.isArray(manifest.data?.[field])) continue;
    manifest.data[field] = manifest.data[field].filter(item => {
      const audio = itemOwnStorageReferences(item).find(file => file.role === 'audio');
      return !audio || !trashedObjectIds.has(audio.objectId);
    });
  }
  manifest.data = clearOwnStorageReferences(manifest.data || {}, trashedObjectIds);

  const draftChanged = draftBefore !== JSON.stringify(state.draft);
  const trashChanged = trashBefore !== JSON.stringify(trash);
  const manifestChanged = manifestBefore !== JSON.stringify(manifest.data);
  if (!draftChanged && !trashChanged && !manifestChanged) return { movedItems: 0, changed: false };
  if (draftChanged) state.draft.revision = (Number(state.draft.revision) || 0) + 1;
  if (manifestChanged) {
    manifest.updatedAt = new Date().toISOString();
    manifest.builderRevision = state.draft.revision;
    if (wasPublishedClean) state.publishedRevision = state.draft.revision;
    await env.MEDIA_BUCKET.put('content-manifest.json', JSON.stringify(manifest, null, 2), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
  }
  if (trashChanged) await saveAttachedBuilderTrash(env, trash);
  if (draftChanged || state.publishedRevision !== publishedRevisionBefore) await saveAttachedBuilderState(env, state);
  return { movedItems, changed: true };
}

async function handleOwnStorageReconcile(env) {
  try {
    const config = await readOwnStorageConfig(env);
    if (!config.credential) return json({ skipped: true, reason: 'Own Storage is not connected.' });
    const { items } = await fetchOwnStorageTrashItems(env);
    return json({ success: true, ...await reconcileOwnStorageTrashItems(env, items) });
  } catch (error) {
    return json({ error: error.message }, 502);
  }
}

async function handleOwnStorageTrash(request, env) {
  try {
    const { apiKey, items } = await fetchOwnStorageTrashItems(env);
    const sync = await reconcileOwnStorageTrashItems(env, items);
    if (request.method === 'DELETE') {
      const upstream = await ownStorageRequest(apiKey, '/api/trash', { method: 'DELETE' }, env);
      if (!upstream.ok) throw ownStorageHttpError(upstream, 'empty Trash');
      const trash = await readAttachedBuilderTrash(env);
      const trashedObjectIds = new Set(items.map(item => item.objectId));
      for (const entry of trash.items) {
        for (const file of entry.files || []) {
          if (file.provider !== 'own') continue;
          if (trashedObjectIds.has(String(file.objectId || ''))) {
            file.inProviderTrash = true;
            file.permanentlyDeleted = true;
          } else if (file.inProviderTrash !== false) {
            file.inProviderTrash = false;
          }
        }
      }
      await saveAttachedBuilderTrash(env, trash);
      return json({ success: true, ...sync });
    }
    const linkedIds = new Set((await readAttachedBuilderTrash(env)).items.flatMap(entry => [
      ...(entry.files || []).filter(file => file.provider === 'own' && file.inProviderTrash !== false).map(file => String(file.objectId || '')),
      ...itemOwnStorageReferences(entry.item || {}).map(file => file.objectId),
    ]));
    return json({ items: items.filter(item => item.objectId && !linkedIds.has(item.objectId)), ...sync });
  } catch (error) {
    return json({ error: error.message }, 502);
  }
}

async function handleOwnStorageTrashItem(request, env, objectId, action) {
  try {
    if (!objectId) return json({ error: 'An Own Storage object ID is required.' }, 400);
    const trash = await readAttachedBuilderTrash(env);
    const linked = trash.items.some(entry =>
      (entry.files || []).some(file => file.provider === 'own' && file.inProviderTrash !== false && String(file.objectId || '') === objectId) ||
      itemOwnStorageReferences(entry.item || {}).some(file => file.objectId === objectId),
    );
    if (linked) return json({ error: 'Use the matching Builder Trash item to manage this file.' }, 409);
    const method = action === 'restore' ? 'POST' : 'DELETE';
    const path = action === 'restore'
      ? `/api/trash/${encodeURIComponent(objectId)}/restore`
      : `/api/trash/${encodeURIComponent(objectId)}/permanent`;
    await callOwnStorageAction(env, path, method);
    return json({ success: true });
  } catch (error) {
    return json({ error: error.message }, 502);
  }
}

/* ---------- Own Storage Sync ----------
   Scans the connected Own Storage service and imports its songs into the
   draft as Own Storage items only. Cloudflare R2 keys, records, folders and
   listings are never read or written here: each provider keeps its own sync,
   management and delete flow, and a repeated sync never duplicates a song that
   is already in the draft. */
const OWN_STORAGE_FILE_LIST_PATHS = ['/api/files', '/api/media/list', '/api/list'];
/* A Worker request may make at most 50 fetch subrequests on the free plan, so a
   single sync probes the listing routes plus at most 40 not-yet-synced files.
   Whatever is left is reported as `remaining` and picked up by the next run. */
const OWN_STORAGE_SYNC_VERIFY_LIMIT = 40;
const OWN_STORAGE_SYNC_VERIFY_CONCURRENCY = 5;
const OWN_STORAGE_DRAFT_ITEM_LIMIT = 2000;
const OWN_STORAGE_AUDIO_EXT = /\.(mp3|wav|ogg|oga|aac|m4a|flac|opus|webm|m3u8)$/i;
const OWN_STORAGE_IMAGE_EXT = /\.(jpg|jpeg|png|webp|gif|avif|svg)$/i;
const OWN_STORAGE_AUDIO_CATEGORY = new Set(['song', 'songs', 'audio', 'fm', 'music', 'track', 'tracks']);
const OWN_STORAGE_IMAGE_CATEGORY = new Set(['thumbnail', 'thumbnails', 'image', 'images', 'cover', 'art']);
const OWN_STORAGE_GENERIC_CATEGORIES = new Set([
  ...OWN_STORAGE_AUDIO_CATEGORY,
  ...OWN_STORAGE_IMAGE_CATEGORY,
]);

function splitOwnStoragePath(value) {
  const raw = String(value || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const slash = raw.lastIndexOf('/');
  return slash >= 0
    ? { folder: raw.slice(0, slash), file: raw.slice(slash + 1) }
    : { folder: '', file: raw };
}

/* Own Storage may answer with its own generated object name (a number, a hash
   or a random token) when it does not echo the uploaded filename. Those values
   identify a file, they never describe a song, so they must not reach the
   library as a title. */
function ownStorageNameIsUsable(name, objectId) {
  const base = splitOwnStoragePath(name).file.replace(/\.[^.]+$/, '').trim();
  if (!base) return false;
  const id = splitOwnStoragePath(objectId).file.replace(/\.[^.]+$/, '').trim();
  if (id && base === id) return false;
  if (/^upload$/i.test(base)) return false;
  if (/^\d+$/.test(base) && base.length >= 4) return false;
  if (/^[0-9a-f]{16,}$/i.test(base)) return false;
  if (/^[A-Za-z0-9_-]{32,}$/.test(base)) return false;
  return true;
}

function ownStorageDisplayBase(name) {
  return splitOwnStoragePath(name).file
    .replace(/\.[^.]+$/, '')
    .replace(/^\d{10,}[-_ ]*/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function ownStorageOriginalFilename(formData, file) {
  const supplied = typeof formData?.get === 'function' ? formData.get('filename') : null;
  const raw = typeof supplied === 'string' && supplied.trim()
    ? supplied
    : String(file?.name || '');
  const cleaned = raw.replace(/\\/g, '/').split('/').pop()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 200);
  return cleaned || 'upload';
}

function ownStorageSongName(file) {
  const display = ownStorageDisplayBase(file?.baseName || file?.name || '');
  if (ownStorageNameIsUsable(display, file?.objectId)) return display;
  return 'Own Storage song';
}

function ownStorageFileKind(entry) {
  const name = String(entry.name || '');
  const mime = String(entry.contentType || '');
  const category = String(entry.category || '').trim().toLowerCase();
  if (OWN_STORAGE_AUDIO_EXT.test(name) || /^audio\//i.test(mime) || OWN_STORAGE_AUDIO_CATEGORY.has(category)) return 'audio';
  if (OWN_STORAGE_IMAGE_EXT.test(name) || /^image\//i.test(mime) || OWN_STORAGE_IMAGE_CATEGORY.has(category)) return 'image';
  return '';
}

function normalizeOwnStorageFileEntry(entry, env) {
  if (!entry || typeof entry !== 'object') return null;
  const objectId = findOwnStorageValue(entry, ['object_id', 'objectId', 'file_id', 'fileId', 'id']);
  if (!objectId) return null;
  const rawName = findOwnStorageValue(entry, ['name', 'filename', 'file_name', 'original_filename', 'key', 'path'])
    || String(objectId);
  const suppliedUrl = findOwnStorageValue(entry, ['url', 'media_url', 'mediaUrl', 'public_url', 'publicUrl', 'stream_url', 'streamUrl']);
  let url = '';
  if (suppliedUrl) {
    try {
      const parsed = new URL(suppliedUrl, ownStorageBaseUrl(env));
      if (parsed.origin === ownStorageBaseUrl(env)) url = parsed.href;
    } catch {
      url = '';
    }
  }
  if (!url) url = `${ownStorageBaseUrl(env)}/api/media/${encodeURIComponent(objectId)}`;
  const parts = splitOwnStoragePath(rawName);
  const file = {
    objectId: String(objectId),
    name: rawName,
    folder: parts.folder,
    baseName: parts.file,
    category: findOwnStorageValue(entry, ['category', 'upload_category', 'folder', 'directory']) || '',
    size: Number(entry.size ?? entry.file_size ?? entry.bytes) || 0,
    url,
    contentType: findOwnStorageValue(entry, ['content_type', 'contentType', 'mime', 'mimetype']) || '',
    createdAt: findOwnStorageValue(entry, ['created_at', 'createdAt', 'uploaded_at', 'uploadedAt']) || '',
  };
  file.kind = ownStorageFileKind(file);
  file.generatedName = !ownStorageNameIsUsable(rawName, objectId);
  return file;
}

function ownStorageFileListEntries(data, env) {
  const entries = Array.isArray(data) ? data
    : Array.isArray(data?.items) ? data.items
      : Array.isArray(data?.files) ? data.files
        : Array.isArray(data?.objects) ? data.objects
          : Array.isArray(data?.results) ? data.results
            : null;
  if (!entries) return null;
  return entries.map(entry => normalizeOwnStorageFileEntry(entry, env)).filter(Boolean);
}

async function scanOwnStorageFiles(env) {
  const resolved = await resolveOwnStorageApiKey(env);
  if (!resolved.key) {
    throw new Error('Own Storage is not connected. Save an API key in Settings → Storage, then run Own Storage Sync again.');
  }
  const apiKey = resolved.key;
  const files = new Map();
  const remember = file => {
    if (!file || !file.objectId) return;
    const current = files.get(file.objectId);
    if (!current) {
      files.set(file.objectId, file);
      return;
    }
    // The Builder ledger keeps the filename the admin actually uploaded. A
    // listing that only echoes the generated object name must not replace it.
    if (current.generatedName && !file.generatedName) {
      files.set(file.objectId, {
        ...current,
        name: file.name,
        folder: file.folder,
        baseName: file.baseName,
        generatedName: false,
      });
    }
  };
  const warnings = [];
  let source = 'ledger';

  // 1) An active-file listing, when the service exposes one.
  for (const path of OWN_STORAGE_FILE_LIST_PATHS) {
    let response;
    try {
      response = await ownStorageRequest(apiKey, path, { method: 'GET' }, env);
    } catch {
      throw new Error('Could not reach Own Storage to scan its songs.');
    }
    if (response.status === 404 || response.status === 405) continue;
    if (!response.ok) throw ownStorageHttpError(response, 'scan files');
    let data;
    try {
      data = await response.json();
    } catch {
      // Not a file listing after all — keep looking, then fall back to the ledger.
      continue;
    }
    const entries = ownStorageFileListEntries(data, env);
    if (!entries) continue;
    entries.forEach(remember);
    source = 'api';
    break;
  }

  // 2) Every Own Storage file this Builder recorded from the API, so songs
  //    uploaded earlier are found even without an active-file listing.
  const ledger = await readMediaRecords(env);
  for (const record of ledger.records || []) {
    if (record?.storage_provider !== 'own') continue;
    remember(normalizeOwnStorageFileEntry({
      object_id: record.object_id,
      name: record.filename,
      category: record.upload_category || record.category,
      size: record.file_size,
      url: record.media_url,
      content_type: record.file_type,
      created_at: record.created_at,
    }, env));
  }

  if (source !== 'api') {
    warnings.push('Own Storage exposes no active-file listing, so this scan covered every Own Storage file recorded by this Builder.');
  }
  return { files, source, warnings };
}

async function probeOwnStorageMedia(objectId, env) {
  let response;
  try {
    response = await fetch(`${ownStorageBaseUrl(env)}/api/media/${encodeURIComponent(objectId)}`, {
      headers: { Range: 'bytes=0-0' },
    });
  } catch {
    return { reachable: false, ok: false, status: 0 };
  }
  if (response.body) await response.body.cancel().catch(() => {});
  return { reachable: true, ok: response.ok, status: response.status };
}

function ownStorageItemId(objectId) {
  const raw = String(objectId || '');
  let hash = 5381;
  for (let index = 0; index < raw.length; index++) hash = ((hash << 5) + hash + raw.charCodeAt(index)) >>> 0;
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(-48);
  return `own-${slug || 'file'}-${hash.toString(36)}`;
}

function ownStorageStem(name) {
  const base = splitOwnStoragePath(name).file.replace(/\.[^.]+$/, '');
  return base.replace(/^\d{10,}[-_ ]*/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

function ownStorageMovieFor(state, title) {
  const wanted = String(title || '').trim();
  if (!wanted) return null;
  const movies = Array.isArray(state.draft.movies) ? state.draft.movies : [];
  const existing = movies.find(movie => String(movie?.title || '').trim().toLowerCase() === wanted.toLowerCase());
  if (existing) return existing;
  const base = wanted.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'folder';
  let slug = `own-${base}`;
  let suffix = 1;
  while (movies.some(movie => String(movie?.id) === slug)) slug = `own-${base}-${++suffix}`;
  const movie = {
    id: slug,
    title: wanted,
    year: '',
    genre: '',
    subtitle: '',
    coverUrl: '',
    rank: 100,
    enabled: true,
    itemIds: [],
  };
  movies.push(movie);
  return movie;
}

function matchOwnStorageThumbnail(thumbnails, songStem, used) {
  const bucket = songStem ? thumbnails.get(songStem) : null;
  if (!bucket) return null;
  const image = bucket.find(candidate => !used.has(candidate.objectId));
  return image || null;
}

/* Songs saved before the upload flow reported the original filename kept the
   generated object name as their title. This rewrites only the displayed name,
   in the draft and in the Builder's own media ledger — no stored object is
   renamed, moved or deleted, and Cloudflare R2 is never written. */
async function repairOwnStorageNames(env, state) {
  const empty = { items: 0, records: 0 };
  if (!env.MEDIA_BUCKET || !state?.draft || !Array.isArray(state.draft.items)) return empty;
  const ledger = await readMediaRecords(env);
  const records = ledger.records || [];
  const usableRecord = new Map();
  for (const record of records) {
    if (record?.storage_provider !== 'own' || !record.object_id) continue;
    if (ownStorageNameIsUsable(record.filename, record.object_id)) {
      usableRecord.set(String(record.object_id), record);
    }
  }

  let fixedItems = 0;
  for (const item of state.draft.items) {
    if (!item || item.audioStorageProvider !== 'own') continue;
    const objectId = String(item.audioObjectId || ownStorageObjectIdFromUrl(item.streamUrl || '') || '');
    if (!objectId) continue;
    if (ownStorageNameIsUsable(String(item.name || '').trim(), objectId)) continue;
    const source = usableRecord.get(objectId)?.filename || item.ownStorageFile?.name || '';
    const candidate = ownStorageDisplayBase(source);
    if (!ownStorageNameIsUsable(candidate, objectId)) continue;
    item.name = candidate;
    if (typeof item.title === 'string' && !ownStorageNameIsUsable(item.title, objectId)) item.title = candidate;
    fixedItems++;
  }

  const itemNames = new Map();
  for (const item of state.draft.items) {
    if (!item || item.audioStorageProvider !== 'own' || !item.audioObjectId) continue;
    if (itemNames.has(String(item.audioObjectId))) continue;
    const name = ownStorageDisplayBase(item.name || '');
    if (name && name !== 'Own Storage song' && ownStorageNameIsUsable(name, String(item.audioObjectId))) {
      itemNames.set(String(item.audioObjectId), name);
    }
  }
  let fixedRecords = 0;
  for (const record of records) {
    if (record?.storage_provider !== 'own' || !record.object_id) continue;
    if (ownStorageNameIsUsable(record.filename, record.object_id)) continue;
    const candidate = itemNames.get(String(record.object_id));
    if (!candidate) continue;
    const extension = String(record.filename || '').match(/\.[A-Za-z0-9]{1,5}$/)?.[0] || '';
    record.filename = `${candidate}${extension}`;
    fixedRecords++;
  }
  if (fixedRecords) {
    await env.MEDIA_BUCKET.put(MEDIA_RECORDS_KEY, JSON.stringify(ledger), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache, no-store' },
    });
  }
  return { items: fixedItems, records: fixedRecords };
}

async function handleOwnStorageSync(env) {
  try {
    const [state, trash] = await Promise.all([
      readAttachedBuilderState(env),
      readAttachedBuilderTrash(env),
    ]);
    const scan = await scanOwnStorageFiles(env);
    const warnings = [...scan.warnings];

    // Files this Builder already deleted from Own Storage must not come back.
    const unavailable = new Set((trash.purgedOwnIds || []).map(String));
    for (const entry of trash.items || []) {
      for (const file of entry.files || []) {
        if (file?.provider === 'own' && file.objectId) unavailable.add(String(file.objectId));
      }
      for (const reference of itemOwnStorageReferences(entry.item || {})) unavailable.add(String(reference.objectId));
    }

    // Every Own Storage object already linked to a live item is skipped, so a
    // repeated sync never duplicates a song.
    const seenIds = new Set();
    const seenObjectIds = new Set();
    const seenUrls = new Set();
    for (const item of state.draft.items) {
      if (item.id) seenIds.add(String(item.id));
      if (item.streamUrl) seenUrls.add(String(item.streamUrl));
      if (item.coverUrl) seenUrls.add(String(item.coverUrl));
      for (const reference of itemOwnStorageReferences(item)) seenObjectIds.add(String(reference.objectId));
    }

    // Remove Own Storage draft items whose actual file is gone.
    // - Authoritative API listing: missing from active list => removed.
    // - Ledger-only fallback: probe a bounded number of existing Own Storage items;
    //   remove only when probe confirms missing (404/410/gone), never on transient errors.
    let removedMissing = 0;
    let repairedUrlCount = 0;
    const removedMissingIds = new Set();
    const activeIds = scan.source === 'api' ? new Set([...scan.files.keys()].map(String)) : null;
    const probeBudget = { left: scan.source === 'api' ? 0 : 40 };
    const kept = [];
    for (const item of state.draft.items) {
      const ownRefs = itemOwnStorageReferences(item).filter(r => r.role === 'audio');
      if (!ownRefs.length) { kept.push(item); continue; }
      const objectId = String(ownRefs[0].objectId || '');
      if (!objectId) { kept.push(item); continue; }

      let missingNow = false;
      if (activeIds) {
        missingNow = unavailable.has(objectId) || !activeIds.has(objectId);
      } else if (unavailable.has(objectId)) {
        missingNow = true;
      } else if (probeBudget.left > 0) {
        probeBudget.left--;
        const probe = await probeOwnStorageMedia(objectId, env);
        if (probe.reachable && !probe.ok && [404, 410].includes(probe.status)) {
          missingNow = true;
          unavailable.add(objectId);
        }
      }

      if (missingNow) {
        if (item.id) removedMissingIds.add(String(item.id));
        if (objectId) {
          const purged = new Set([...(trash.purgedOwnIds || []).map(String)]);
          purged.add(objectId);
          trash.purgedOwnIds = [...purged];
        }
        continue;
      }

      // Repair canonical media URL if needed (keeps playback working; does not touch R2).
      const canonical = `${ownStorageBaseUrl(env)}/api/media/${encodeURIComponent(objectId)}`;
      let changedUrl = false;
      if (item.streamUrl !== canonical && ownStorageObjectIdFromUrl(item.streamUrl || '', env) === objectId) {
        item.streamUrl = canonical; changedUrl = true;
      } else if (!item.streamUrl && objectId) {
        item.streamUrl = canonical; changedUrl = true;
      }
      if (item.audioStorageProvider !== 'own') { item.audioStorageProvider = 'own'; changedUrl = true; }
      if (!item.audioObjectId && objectId) { item.audioObjectId = objectId; changedUrl = true; }
      if (changedUrl) repairedUrlCount++;
      kept.push(item);
    }
    removedMissing = state.draft.items.length - kept.length;
    state.draft.items = kept;
    if (removedMissing > 0) {
      state.draft = removeDeletedItemReferences(state.draft, removedMissingIds);
    }
    if (removedMissing > 0 || repairedUrlCount > 0) {
      seenIds.clear(); seenObjectIds.clear(); seenUrls.clear();
      for (const item of state.draft.items) {
        if (item.id) seenIds.add(String(item.id));
        if (item.streamUrl) seenUrls.add(String(item.streamUrl));
        if (item.coverUrl) seenUrls.add(String(item.coverUrl));
        for (const reference of itemOwnStorageReferences(item)) seenObjectIds.add(String(reference.objectId));
      }
    }

    const audio = [];
    const images = [];
    for (const file of scan.files.values()) {
      if (unavailable.has(file.objectId)) continue;
      if (seenObjectIds.has(file.objectId) || seenUrls.has(file.url)) continue;
      if (file.kind === 'audio') audio.push(file);
      else if (file.kind === 'image') images.push(file);
    }
    audio.sort((left, right) => String(left.createdAt || '').localeCompare(String(right.createdAt || '')));

    // Confirm each not-yet-synced file still plays before it becomes a library
    // item. The pass is bounded so one sync stays inside the Worker's
    // subrequest budget; the next sync continues where this one stopped.
    const verify = audio.slice(0, OWN_STORAGE_SYNC_VERIFY_LIMIT);
    const available = [];
    let limited = false;
    for (let index = 0; index < verify.length; index += OWN_STORAGE_SYNC_VERIFY_CONCURRENCY) {
      const batch = verify.slice(index, index + OWN_STORAGE_SYNC_VERIFY_CONCURRENCY);
      const results = await Promise.all(batch.map(file => probeOwnStorageMedia(file.objectId, env)));
      for (let offset = 0; offset < batch.length; offset++) {
        const result = results[offset];
        if (!result.reachable || result.status === 429 || result.status >= 500) {
          limited = true;
          break;
        }
        if (result.ok) available.push(batch[offset]);
      }
      if (limited) break;
    }
    if (audio.length > verify.length) limited = true;
    if (limited && verify.length && !available.length) {
      warnings.push('Own Storage could not confirm any file right now; run Own Storage Sync again to continue.');
    }

    const movies = Array.isArray(state.draft.movies) ? state.draft.movies : [];
    state.draft.movies = movies;
    const thumbnails = new Map();
    for (const image of images) {
      const stem = ownStorageStem(image.baseName);
      if (!stem) continue;
      if (!thumbnails.has(stem)) thumbnails.set(stem, []);
      thumbnails.get(stem).push(image);
    }
    const usedThumbnails = new Set();

    let added = 0;
    for (const file of available) {
      if (state.draft.items.length >= OWN_STORAGE_DRAFT_ITEM_LIMIT) {
        warnings.push('The draft reached its 2,000-item limit; remove items, then run Own Storage Sync again.');
        break;
      }
      const id = ownStorageItemId(file.objectId);
      if (seenIds.has(id)) continue;
      const songName = ownStorageSongName(file);
      const songStem = ownStorageStem(file.baseName);
      const parentFolder = file.folder
        ? file.folder.split('/').map(segment => segment.trim()).filter(Boolean).pop() || ''
        : '';
      const categoryKey = String(file.category || '').trim().toLowerCase();
      // A custom Own Storage category doubles as the original folder name; the
      // built-in upload categories stay generic and never become a movie folder.
      const folderTitle = parentFolder
        || (file.category && !OWN_STORAGE_GENERIC_CATEGORIES.has(categoryKey) ? String(file.category) : '');
      const movie = folderTitle ? ownStorageMovieFor(state, folderTitle) : null;
      const cover = matchOwnStorageThumbnail(thumbnails, songStem, usedThumbnails);
      const item = {
        id,
        sourceId: '',
        name: songName,
        title: songName,
        // The original folder or Own Storage category is kept verbatim.
        category: folderTitle || file.category || 'Own Storage',
        description: '',
        mediaType: 'song',
        format: /\.m3u8$/i.test(file.baseName) ? 'hls' : 'direct',
        streamUrl: file.url,
        coverUrl: cover ? cover.url : '',
        audioStorageProvider: 'own',
        audioObjectId: file.objectId,
        coverStorageProvider: cover ? 'own' : '',
        coverObjectId: cover ? cover.objectId : '',
        lyrics: '',
        sectionId: '',
        originalUrl: '',
        sourceNote: 'Own Storage upload',
        testStatus: 'uploaded',
        enabled: true,
        featured: false,
        featuredRank: 100,
        libraryCategory: movie ? 'movie' : categoryKey === 'fm' ? 'fm' : 'song',
        parentMovieId: movie ? movie.id : '',
        publishDestination: movie ? `movie:${movie.id}` : (categoryKey === 'fm' ? 'fm' : 'songs'),
        storageProvider: 'own',
        // Original folder structure and metadata, preserved exactly.
        storagePath: file.folder || file.category || '',
        movie: movie ? movie.title : '',
        ownStorageFile: {
          objectId: file.objectId,
          name: file.name,
          path: file.folder,
          category: file.category,
          size: file.size,
          createdAt: file.createdAt,
          url: file.url,
        },
      };
      state.draft.items.unshift(item);
      seenIds.add(id);
      seenObjectIds.add(file.objectId);
      if (cover) {
        seenObjectIds.add(cover.objectId);
        usedThumbnails.add(cover.objectId);
      }
      added++;
    }

    const repaired = await repairOwnStorageNames(env, state);

    if (removedMissingIds.size) {
      const manifest = await loadRawContentManifest(env);
      try { await createAttachedBuilderSnapshot(env, manifest, 'Before Own Storage sync cleanup'); } catch {}
      let manifestChanged = false;
      for (const field of ['songs', 'stations']) {
        if (!Array.isArray(manifest.data?.[field])) continue;
        const beforeLen = manifest.data[field].length;
        manifest.data[field] = manifest.data[field].filter(item => !removedMissingIds.has(String(item.id || '')));
        if (manifest.data[field].length !== beforeLen) manifestChanged = true;
      }
      if (manifestChanged) {
        manifest.data = removeDeletedItemReferences(manifest.data || {}, removedMissingIds);
        manifest.updatedAt = new Date().toISOString();
        manifest.builderRevision = (Number(state.draft.revision) || 0) + 1;
        if (Number(state.publishedRevision) === Number(state.draft.revision)) state.publishedRevision = manifest.builderRevision;
        await env.MEDIA_BUCKET.put('content-manifest.json', JSON.stringify(manifest, null, 2), {
          httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
        });
      }
      await saveAttachedBuilderTrash(env, trash);
      // Remove stale Own Storage media ledger rows for objects no longer present.
      try {
        const ledger = await readMediaRecords(env);
        const before = (ledger.records || []).length;
        const missingOwn = new Set([...(trash.purgedOwnIds || [])].map(String));
        ledger.records = (ledger.records || []).filter(r => !(r?.storage_provider === 'own' && missingOwn.has(String(r.object_id || ''))));
        if (ledger.records.length !== before) await saveMediaRecords(env, ledger);
      } catch {}
    }

    if (added || repaired.items || removedMissing || repairedUrlCount) {
      state.draft.revision = (Number(state.draft.revision) || 0) + 1;
      await saveAttachedBuilderState(env, state);
    }

    return json({
      draft: state.draft,
      publishedRevision: state.publishedRevision,
      added,
      removed: removedMissing,
      repaired: repaired.items,
      scanned: scan.files.size,
      verified: available.length,
      remaining: Math.max(audio.length - verify.length, 0),
      source: scan.source,
      truncated: limited,
      total: state.draft.items.length,
      ownStorageItems: state.draft.items.filter(item =>
        item.audioStorageProvider === 'own' || Boolean(ownStorageObjectIdFromUrl(item.streamUrl)),
      ).length,
      warnings,
    });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function createAttachedBuilderSnapshot(env, manifest, label) {
  if (!Object.keys(manifest.data || {}).length) return;
  const snapshotRequest = new Request('https://worker.internal/api/versions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label, savedBy: 'Builder', data: manifest.data || {}, globalSettings: manifest.globalSettings || {} }),
  });
  const snapshotResponse = await handleVersionsPost(snapshotRequest, env);
  if (!snapshotResponse.ok) throw new Error('Could not create a pre-change backup.');
}

function mediaKeyFromUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value, 'https://builder.invalid');
    if (url.origin === OWN_STORAGE_API_BASE) return null;
    const pathname = url.pathname;
    const prefix = '/api/media/';
    if (!pathname.startsWith(prefix)) return null;
    return pathname.slice(prefix.length).split('/').map(decodeURIComponent).join('/');
  } catch {
    return null;
  }
}

function itemMediaReferences(item) {
  const values = [
    { role: 'audio', url: item.streamUrl || item.audioUrl || item.url || '', provider: item.audioStorageProvider },
    { role: 'thumbnail', url: item.coverUrl || item.thumbnail || item.albumCover || item.imageUrl || '', provider: item.coverStorageProvider },
  ];
  const seen = new Set();
  return values.map(value => ({ ...value, key: value.provider === 'own' ? null : mediaKeyFromUrl(value.url) }))
    .filter(value => value.key && !seen.has(value.key) && seen.add(value.key));
}

function itemOwnStorageReferences(item) {
  const values = [
    { role: 'audio', url: item.streamUrl || item.audioUrl || item.url || '', objectId: item.audioObjectId, provider: item.audioStorageProvider },
    { role: 'thumbnail', url: item.coverUrl || item.thumbnail || item.albumCover || item.imageUrl || '', objectId: item.coverObjectId, provider: item.coverStorageProvider },
  ];
  const seen = new Set();
  return values.map(value => ({
    ...value,
    objectId: String(value.objectId || (value.provider === 'own' ? ownStorageObjectIdFromUrl(value.url) : '') || ownStorageObjectIdFromUrl(value.url)),
    provider: value.provider === 'own' || ownStorageObjectIdFromUrl(value.url) ? 'own' : value.provider,
  })).filter(value => value.provider === 'own' && value.objectId && !seen.has(value.objectId) && seen.add(value.objectId));
}

function itemStorageReferences(item) {
  const r2 = itemMediaReferences(item).map(file => ({ ...file, provider: 'r2' }));
  const own = itemOwnStorageReferences(item).map(file => ({ ...file, provider: 'own' }));
  const seen = new Set();
  return [...r2, ...own].filter(file => {
    const key = file.provider === 'own' ? `own:${file.objectId}` : `r2:${file.key}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function collectOwnStorageObjectIds(value, ids) {
  if (typeof value === 'string') {
    const objectId = ownStorageObjectIdFromUrl(value);
    if (objectId) ids.add(objectId);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(item => collectOwnStorageObjectIds(item, ids));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const file of itemOwnStorageReferences(value)) ids.add(file.objectId);
  Object.values(value).forEach(item => collectOwnStorageObjectIds(item, ids));
}

function clearOwnStorageReferences(value, objectIds) {
  if (typeof value === 'string') {
    const objectId = ownStorageObjectIdFromUrl(value);
    return objectId && objectIds.has(objectId) ? '' : value;
  }
  if (Array.isArray(value)) return value.map(item => clearOwnStorageReferences(item, objectIds));
  if (!value || typeof value !== 'object') return value;
  const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    clearOwnStorageReferences(item, objectIds),
  ]));
  const audioId = String(value.audioObjectId || ownStorageObjectIdFromUrl(value.streamUrl || value.audioUrl || value.url || ''));
  if (audioId && objectIds.has(audioId)) {
    result.audioObjectId = '';
    result.audioStorageProvider = 'external';
  }
  const coverId = String(value.coverObjectId || ownStorageObjectIdFromUrl(value.coverUrl || value.thumbnail || value.albumCover || value.imageUrl || ''));
  if (coverId && objectIds.has(coverId)) {
    result.coverObjectId = '';
    result.coverStorageProvider = 'external';
  }
  return result;
}

function removeDeletedItemReferences(value, ids) {
  if (Array.isArray(value)) {
    return value
      .filter(item => typeof item !== 'string' || !ids.has(item))
      .map(item => removeDeletedItemReferences(item, ids));
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    key === 'itemIds' && Array.isArray(item)
      ? item.filter(id => !ids.has(String(id)))
      : removeDeletedItemReferences(item, ids),
  ]));
}

function getBlockedBuilderIds(trash) {
  const ids = new Set((trash.purgedIds || []).map(String));
  for (const entry of trash.items) {
    if (entry.status !== 'restoring' && entry.item?.id) ids.add(String(entry.item.id));
  }
  return ids;
}

function clearMissingMediaUrls(value, existingKeys) {
  if (typeof value === 'string') {
    const key = mediaKeyFromUrl(value);
    return key && !existingKeys.has(key) ? '' : value;
  }
  if (Array.isArray(value)) return value.map(item => clearMissingMediaUrls(item, existingKeys));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    clearMissingMediaUrls(item, existingKeys),
  ]));
}

/* ---------- Library organization (canonical, backend-enforced) ----------
   Every item carries: libraryCategory ('movie'|'fm'|'song'|'recording'),
   parentMovieId (movie folder id, only for category 'movie') and
   publishDestination ('movie:<id>'|'fm'|'songs'|'recordings'|'section:<id>').
   An explicit admin-selected publishDestination always wins; legacy items
   without one are migrated from existing relationships (movie membership,
   homepage section, free-text category) without losing any data. Movie and
   section memberships are REBUILT from these fields at publish time, so an
   item can never leak into a Songs/Recordings grid or another movie. */
const LIBRARY_CATEGORIES = new Set(['movie', 'fm', 'song', 'recording']);

function normalizeLibraryFields(item, ctx) {
  const movieIds = ctx.movieIds;
  const sectionIds = ctx.sectionIds;
  const isSong = item.mediaType === 'song';
  let category = LIBRARY_CATEGORIES.has(item.libraryCategory) ? item.libraryCategory : '';
  let parentMovieId = typeof item.parentMovieId === 'string' ? item.parentMovieId : '';
  let destination = typeof item.publishDestination === 'string' ? item.publishDestination : '';

  // Validate/repair an explicit destination against reality.
  if (destination.startsWith('movie:')) {
    const mid = destination.slice(6);
    if (movieIds.has(mid)) { category = 'movie'; parentMovieId = mid; }
    else destination = '';
  } else if (destination.startsWith('section:')) {
    const sid = destination.slice(8);
    if (sectionIds.has(sid) && isSong) destination = 'section:' + sid;
    else destination = '';
  } else if (destination === 'fm') {
    if (!isSong) { category = 'fm'; parentMovieId = ''; }
    else destination = '';
  } else if (destination === 'songs' || destination === 'recordings') {
    if (isSong) { category = destination === 'songs' ? 'song' : 'recording'; parentMovieId = ''; }
    else destination = '';
  } else {
    destination = '';
  }

  if (!destination) {
    // Migration / derivation for items without an explicit destination.
    const memberOf = (ctx.membership.get(String(item.id)) || []);
    const sectionId = typeof item.sectionId === 'string' ? item.sectionId : '';
    const categoryText = String(item.category || '').trim().toLowerCase();
    if (!isSong) {
      category = 'fm'; parentMovieId = ''; destination = 'fm';
    } else if (parentMovieId && movieIds.has(parentMovieId) && category === 'movie') {
      destination = 'movie:' + parentMovieId;
    } else if (memberOf.length) {
      parentMovieId = memberOf[0]; category = 'movie'; destination = 'movie:' + parentMovieId;
    } else if (sectionId && sectionIds.has(sectionId)) {
      destination = 'section:' + sectionId;
      category = category === 'recording' ? 'recording' : 'song';
      parentMovieId = '';
    } else if (category === 'recording' || categoryText.includes('recording')) {
      category = 'recording'; parentMovieId = ''; destination = 'recordings';
    } else {
      category = 'song'; parentMovieId = ''; destination = 'songs';
    }
  }

  // Cross-field consistency: exactly one home per item.
  if (destination.startsWith('movie:')) parentMovieId = destination.slice(6);
  else if (destination !== 'movie:' + parentMovieId) parentMovieId = '';
  if (destination.startsWith('section:')) item.sectionId = destination.slice(8);
  else delete item.sectionId;
  item.libraryCategory = category;
  item.parentMovieId = parentMovieId;
  item.publishDestination = destination;
  return item;
}

function libraryContext(movies, customSections) {
  const movieList = Array.isArray(movies) ? movies : [];
  const sectionList = Array.isArray(customSections) ? customSections : [];
  const membership = new Map();
  for (const movie of movieList) {
    for (const id of Array.isArray(movie.itemIds) ? movie.itemIds : []) {
      const key = String(id);
      if (!membership.has(key)) membership.set(key, []);
      membership.get(key).push(String(movie.id));
    }
  }
  return {
    movieIds: new Set(movieList.map(m => String(m.id))),
    sectionIds: new Set(sectionList.map(s => String(s.id))),
    membership,
  };
}

function rebuildMemberships(movies, customSections, items) {
  const byId = new Map(items.map(item => [String(item.id), item]));
  const movieItemIds = new Map();
  const sectionItemIds = new Map();
  for (const item of items) {
    const dest = String(item.publishDestination || '');
    if (dest.startsWith('movie:')) {
      const mid = dest.slice(6);
      if (!movieItemIds.has(mid)) movieItemIds.set(mid, []);
      movieItemIds.get(mid).push(String(item.id));
    } else if (dest.startsWith('section:')) {
      const sid = dest.slice(8);
      if (!sectionItemIds.has(sid)) sectionItemIds.set(sid, []);
      sectionItemIds.get(sid).push(String(item.id));
    }
  }
  const nextMovies = (Array.isArray(movies) ? movies : []).map(movie => ({
    ...movie,
    itemIds: (movieItemIds.get(String(movie.id)) || []).filter(id => byId.has(id)),
  }));
  const nextSections = (Array.isArray(customSections) ? customSections : []).map(section => ({
    ...section,
    itemIds: (sectionItemIds.get(String(section.id)) || []).filter(id => byId.has(id)),
  }));
  return { movies: nextMovies, customSections: nextSections };
}

function convertBuilderItem(item, mediaType) {
  return {
    id: String(item.id),
    name: String(item.name || 'Untitled'),
    title: String(item.name || 'Untitled'),
    category: String(item.category || 'Tamil'),
    genre: String(item.genre || item.category || 'Tamil'),
    description: String(item.description || ''),
    artist: String(item.artist || ''),
    movie: String(item.movie || ''),
    director: String(item.director || ''),
    singer: String(item.singer || ''),
    language: String(item.language || ''),
    year: item.year ?? null,
    decade: String(item.decade || ''),
    duration: String(item.duration || ''),
    mediaType,
    format: item.format === 'hls' ? 'hls' : 'direct',
    streamUrl: String(item.streamUrl || ''),
    audioUrl: String(item.streamUrl || ''),
    audioStorageProvider: String(item.audioStorageProvider || (ownStorageObjectIdFromUrl(item.streamUrl) ? 'own' : '')),
    audioObjectId: String(item.audioObjectId || ownStorageObjectIdFromUrl(item.streamUrl) || ''),
    coverUrl: String(item.coverUrl || ''),
    thumbnail: String(item.coverUrl || ''),
    albumCover: String(item.coverUrl || ''),
    coverStorageProvider: String(item.coverStorageProvider || (ownStorageObjectIdFromUrl(item.coverUrl) ? 'own' : '')),
    coverObjectId: String(item.coverObjectId || ownStorageObjectIdFromUrl(item.coverUrl) || ''),
    featured: item.featured === true,
    featuredRank: Number(item.featuredRank) || 0,
    sectionId: String(item.sectionId || ''),
    libraryCategory: String(item.libraryCategory || (mediaType === 'song' ? 'song' : 'fm')),
    parentMovieId: String(item.parentMovieId || ''),
    publishDestination: String(item.publishDestination || ''),
    // Movie-collection songs live only inside their movie: keep them out of
    // the general Songs grid/discover listings (website already honours
    // inSection) while remaining resolvable for movie playback/search.
    inSection: Boolean(item.sectionId) || String(item.publishDestination || '').startsWith('movie:'),
    enabled: item.enabled !== false,
    status: item.enabled === false ? 'inactive' : 'active',
    lyrics: String(item.lyrics || ''),
    sourceId: String(item.sourceId || ''),
    originalUrl: String(item.originalUrl || ''),
    sourceNote: String(item.sourceNote || ''),
    testStatus: String(item.testStatus || ''),
  };
}

async function publishAttachedBuilderDraft(env, state) {
  const manifest = await loadRawContentManifest(env);
  const draft = state.draft;
  const trash = await readAttachedBuilderTrash(env);
  const trashedIds = getBlockedBuilderIds(trash);
  const activeItems = draft.items.filter(item => !trashedIds.has(String(item.id)));
  // Canonical library organization: normalize every item against the current
  // movies/sections, then rebuild memberships from the items themselves.
  // This repairs legacy leakage (movie songs also listed under Songs) without
  // losing any item: membership-derived destinations are migrated first.
  const ctx = libraryContext(draft.movies, draft.customSections);
  for (const item of activeItems) normalizeLibraryFields(item, ctx);
  const rebuilt = rebuildMemberships(
    removeDeletedItemReferences(Array.isArray(draft.movies) ? draft.movies : [], trashedIds),
    removeDeletedItemReferences(Array.isArray(draft.customSections) ? draft.customSections : [], trashedIds),
    activeItems,
  );
  draft.movies = rebuilt.movies;
  draft.customSections = rebuilt.customSections;
  const settings = removeDeletedItemReferences({
    ...(draft.settings || {}),
    directors: Array.isArray(draft.directors) ? draft.directors : [],
    customSections: rebuilt.customSections,
    faq: Array.isArray(draft.faq) ? draft.faq : [],
  }, trashedIds);
  manifest.version = Number(manifest.version) || 1;
  manifest.updatedAt = new Date().toISOString();
  manifest.builderRevision = draft.revision;
  await createAttachedBuilderSnapshot(env, manifest, 'Before studio publish');
  manifest.data = {
    ...(manifest.data || {}),
    stations: activeItems.filter(item => item.libraryCategory === 'fm').map(item => convertBuilderItem(item, 'radio')),
    songs: activeItems.filter(item => item.libraryCategory !== 'fm').map(item => convertBuilderItem(item, 'song')),
    siteSettings: settings,
    moviesCollections: rebuilt.movies,
    upcomingReleases: Array.isArray(draft.upcoming) ? draft.upcoming : [],
  };
  await env.MEDIA_BUCKET.put('content-manifest.json', JSON.stringify(manifest, null, 2), {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
  });
  state.publishedRevision = draft.revision;
  await saveAttachedBuilderState(env, state);
  return manifest.updatedAt;
}

async function handleAttachedBuilderSession(request, env) {
  const auth = await requireAdminAuth(request, env);
  if (!auth.authorized) return json({ authenticated: false, configured: true });
  return json({
    authenticated: true,
    csrf: getAdminTokenFromRequest(request),
    username: auth.admin.email || 'Admin',
    role: 'owner',
    roleLabel: 'Owner',
    permissions: ['publish', 'payments', 'staff'],
  });
}

async function handleAttachedBuilderLogin(request, env) {
  const body = await request.json();
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  headers.set('content-type', 'application/json');
  const loginRequest = new Request(request.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: body.username, password: body.password }),
  });
  const resultResponse = await handleAuthValidate(loginRequest, env);
  const result = await resultResponse.json();
  if (!resultResponse.ok) return json({ error: result.error || 'Sign in failed.' }, resultResponse.status);
  const response = json({
    csrf: result.token,
    username: result.user.email,
    role: 'owner',
    roleLabel: 'Owner',
    permissions: ['publish', 'payments', 'staff'],
  });
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  response.headers.set('Set-Cookie', `admin_session_token=${result.token}; Path=/; Max-Age=${ADMIN_SESSION_TIMEOUT_MS / 1000}; HttpOnly; SameSite=Strict${secure}`);
  return response;
}

async function handleAttachedBuilderDraftGet(env) {
  try {
    const state = await readAttachedBuilderState(env);
    return json({ draft: state.draft, publishedRevision: state.publishedRevision });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function handleAttachedBuilderDraftPut(request, env) {
  try {
    const length = Number(request.headers.get('content-length') || 0);
    if (length > 4 * 1024 * 1024) return json({ error: 'Draft exceeds the 4 MB limit.' }, 413);
    const text = await request.text();
    if (text.length > 4 * 1024 * 1024) return json({ error: 'Draft exceeds the 4 MB limit.' }, 413);
    const draft = JSON.parse(text);
    if (!draft || typeof draft !== 'object' || !draft.settings || typeof draft.settings !== 'object' || !Array.isArray(draft.items)) {
      return json({ error: 'Invalid draft: settings and items are required.' }, 400);
    }
    if (draft.items.length > 2000) return json({ error: 'Draft cannot contain more than 2,000 library items.' }, 400);
    const current = await readAttachedBuilderState(env);
    const trash = await readAttachedBuilderTrash(env);
    const trashedIds = getBlockedBuilderIds(trash);
    if (draft.items.some(item => trashedIds.has(String(item.id)))) {
      return json({ error: 'This draft contains an item in Trash. Reload the Builder or restore that item before saving.' }, 409);
    }
    draft.revision = Math.max(Number(current.draft.revision) || 0, Number(draft.revision) || 0) + 1;
    const state = { draft, publishedRevision: current.publishedRevision };
    await saveAttachedBuilderState(env, state);
    return json({ draft, publishedRevision: state.publishedRevision });
  } catch (error) {
    return json({ error: error instanceof SyntaxError ? 'Draft must be valid JSON.' : error.message }, error instanceof SyntaxError ? 400 : 500);
  }
}

async function handleAttachedBuilderPublish(request, env) {
  try {
    const state = await readAttachedBuilderState(env);
    const body = await request.json();
    if (Number(body.revision) !== Number(state.draft.revision)) {
      return json({ error: 'The draft changed. Reload it before publishing.' }, 409);
    }
    const publishedAt = await publishAttachedBuilderDraft(env, state);
    return json({ publishedRevision: state.publishedRevision, publishedAt });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function listAttachedR2Audio(env) {
  const found = new Map();
  for (const prefix of ['audio/', 'songs/', '']) {
    let cursor;
    do {
      const page = await env.MEDIA_BUCKET.list({ prefix, limit: 1000, cursor });
      for (const object of page.objects || []) {
        if (/\.(mp3|wav|ogg|oga|aac|m4a|flac|opus|webm|m3u8)$/i.test(object.key)) found.set(object.key, object);
      }
      cursor = page.truncated ? page.cursor : undefined;
      if (found.size >= 5000) return [...found.values()];
    } while (cursor);
  }
  return [...found.values()];
}

async function listAttachedR2Images(env) {
  const found = new Map();
  for (const prefix of ['albums/', 'images/']) {
    let cursor;
    do {
      const page = await env.MEDIA_BUCKET.list({ prefix, limit: 1000, cursor });
      for (const object of page.objects || []) {
        if (/\.(jpe?g|png|gif|webp|avif)$/i.test(object.key)) found.set(object.key, object);
      }
      cursor = page.truncated ? page.cursor : undefined;
      if (found.size >= 5000) return [...found.values()];
    } while (cursor);
  }
  return [...found.values()];
}

function itemMatchesManifestItem(manifestItem, builderItem) {
  if (String(manifestItem.id || '') === String(builderItem.id || '')) return true;
  if (manifestItem.id) return false;
  const builderKey = mediaKeyFromUrl(builderItem.streamUrl || builderItem.audioUrl || builderItem.url || '');
  const manifestKey = mediaKeyFromUrl(manifestItem.audioUrl || manifestItem.streamUrl || manifestItem.url || '');
  return Boolean(builderKey && manifestKey && builderKey === manifestKey);
}

function itemReferenceIds(state, manifest, itemId) {
  const collectionIds = new Set();
  const sectionIds = new Set();
  const findIds = (collections, output) => {
    for (const collection of Array.isArray(collections) ? collections : []) {
      if (Array.isArray(collection.itemIds) && collection.itemIds.map(String).includes(String(itemId))) {
        output.add(String(collection.id || ''));
      }
    }
  };
  findIds(state.draft.movies, collectionIds);
  findIds(manifest.data?.moviesCollections, collectionIds);
  findIds(state.draft.customSections, sectionIds);
  findIds(state.draft.settings?.customSections, sectionIds);
  findIds(manifest.data?.siteSettings?.customSections, sectionIds);
  return {
    movieCollectionIds: [...collectionIds].filter(Boolean),
    customSectionIds: [...sectionIds].filter(Boolean),
  };
}

function addItemToReferencedCollections(collections, ids, itemId) {
  const idSet = new Set((ids || []).map(String));
  return (Array.isArray(collections) ? collections : []).map(collection => {
    if (!idSet.has(String(collection.id || ''))) return collection;
    const itemIds = Array.isArray(collection.itemIds) ? collection.itemIds.map(String) : [];
    if (itemIds.includes(String(itemId))) return collection;
    return { ...collection, itemIds: [...itemIds, String(itemId)] };
  });
}

function appendTrashEntry(trash, item, options, existingKeys) {
  const itemId = String(item.id || '');
  const current = trash.items.find(entry => String(entry.item?.id || '') === itemId);
  if (current) {
    current.wasPublished = current.wasPublished || options.wasPublished === true;
    return false;
  }
  const files = itemMediaReferences(item).map(file => ({
    key: file.key,
    role: file.role,
    missing: !existingKeys.has(file.key),
  }));
  trash.items.unshift({
    id: `trash-${crypto.randomUUID()}`,
    item: { ...item },
    deletedAt: new Date().toISOString(),
    source: options.source || 'builder',
    wasPublished: options.wasPublished === true,
    files,
    references: options.references || { movieCollectionIds: [], customSectionIds: [] },
    ...(options.missingAudio ? { missingAudio: true } : {}),
  });
  return true;
}

async function listAttachedR2Keys(env) {
  const keys = new Set();
  let cursor;
  do {
    const page = await env.MEDIA_BUCKET.list({ limit: 1000, cursor });
    for (const object of page.objects || []) keys.add(object.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

async function reconcileAttachedBuilderR2(env) {
  if (!env.MEDIA_BUCKET) throw new Error('R2 is not configured.');
  const [state, trash, manifest] = await Promise.all([
    readAttachedBuilderState(env),
    readAttachedBuilderTrash(env),
    loadRawContentManifest(env),
  ]);
  const wasPublishedClean = Number(state.draft.revision) === Number(state.publishedRevision);
  const [draftBefore, trashBefore] = [JSON.stringify(state.draft), JSON.stringify(trash)];
  const originalDraftItems = state.draft.items.slice();
  const existingKeys = await listAttachedR2Keys(env);

  const trashedIds = getBlockedBuilderIds(trash);
  for (const entry of trash.items) {
    for (const file of entry.files || []) {
      const missing = !existingKeys.has(String(file.key || ''));
      if (file.missing !== missing) file.missing = missing;
    }
  }
  const missingAudioKeys = new Set();
  const removedIds = new Set(trashedIds);
  const originalData = JSON.stringify(manifest.data || {});
  const draftItems = [];

  const trackMissing = (item, mediaType, isPublished) => {
    const audioKey = mediaKeyFromUrl(item.streamUrl || item.audioUrl || item.url || '');
    if (!audioKey || existingKeys.has(audioKey)) return false;
    missingAudioKeys.add(audioKey);
    const id = String(item.id || '');
    if (id) removedIds.add(id);
    const builderItem = mediaType ? mapManifestItemToBuilder(item, mediaType, 0) : item;
    appendTrashEntry(trash, builderItem, {
      source: 'r2-external-delete',
      wasPublished: isPublished,
      missingAudio: true,
      references: itemReferenceIds(state, manifest, builderItem.id),
    }, existingKeys);
    return true;
  };

  for (const item of state.draft.items) {
    if (trashedIds.has(String(item.id))) {
      removedIds.add(String(item.id));
      continue;
    }
    if (trackMissing(item, null, false)) continue;
    const coverKey = mediaKeyFromUrl(item.coverUrl || '');
    draftItems.push(coverKey && !existingKeys.has(coverKey) ? { ...item, coverUrl: '' } : item);
  }
  state.draft.items = draftItems;

  for (const [mediaType, field] of [['radio', 'stations'], ['song', 'songs']]) {
    const items = Array.isArray(manifest.data?.[field]) ? manifest.data[field] : [];
    for (const item of items) {
      const id = String(item.id || '');
      if (id && trashedIds.has(id)) {
        removedIds.add(id);
        continue;
      }
      const builderItem = originalDraftItems.find(candidate => itemMatchesManifestItem(item, candidate));
      trackMissing(builderItem || item, builderItem ? null : mediaType, true);
    }
  }

  for (const field of ['stations', 'songs']) {
    if (Array.isArray(manifest.data?.[field])) {
      manifest.data[field] = manifest.data[field].filter(item => {
        const id = String(item.id || '');
        const audioKey = mediaKeyFromUrl(item.audioUrl || item.streamUrl || item.url || '');
        return !trashedIds.has(id) && !missingAudioKeys.has(audioKey);
      });
    }
  }
  if (removedIds.size) {
    state.draft = removeDeletedItemReferences(state.draft, removedIds);
    manifest.data = removeDeletedItemReferences(manifest.data || {}, removedIds);
  }
  state.draft.settings = clearMissingMediaUrls(state.draft.settings || {}, existingKeys);
  state.draft.movies = clearMissingMediaUrls(state.draft.movies || [], existingKeys);
  state.draft.upcoming = clearMissingMediaUrls(state.draft.upcoming || [], existingKeys);
  state.draft.directors = clearMissingMediaUrls(state.draft.directors || [], existingKeys);
  state.draft.customSections = clearMissingMediaUrls(state.draft.customSections || [], existingKeys);
  state.draft.faq = clearMissingMediaUrls(state.draft.faq || [], existingKeys);
  manifest.data = clearMissingMediaUrls(manifest.data || {}, existingKeys);

  const draftChanged = JSON.stringify(state.draft) !== draftBefore;
  const trashChanged = JSON.stringify(trash) !== trashBefore;
  const manifestChanged = JSON.stringify(manifest.data || {}) !== originalData;
  let removed = 0;
  for (const id of removedIds) {
    if (!trashedIds.has(id)) removed++;
  }

  if (trashChanged) await saveAttachedBuilderTrash(env, trash);
  if (draftChanged) state.draft.revision = (Number(state.draft.revision) || 0) + 1;
  if (manifestChanged && wasPublishedClean) state.publishedRevision = state.draft.revision;
  if (manifestChanged) {
    await createAttachedBuilderSnapshot(env, manifest, 'Before R2 media reconciliation');
    manifest.updatedAt = new Date().toISOString();
    manifest.builderRevision = state.draft.revision;
    await env.MEDIA_BUCKET.put('content-manifest.json', JSON.stringify(manifest, null, 2), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
  }
  if (draftChanged) {
    await saveAttachedBuilderState(env, state);
  }
  return { state, removed, updated: draftChanged || manifestChanged, trash };
}

async function handleAttachedBuilderR2Reconcile(env) {
  try {
    const result = await reconcileAttachedBuilderR2(env);
    return json({ removed: result.removed, updated: result.updated });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function handleAttachedBuilderTrashGet(env) {
  try {
    const trash = await readAttachedBuilderTrash(env);
    return json({ items: trash.items.slice().sort((a, b) => Date.parse(b.deletedAt || 0) - Date.parse(a.deletedAt || 0)) });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function handleAttachedBuilderTrashDelete(request, env) {
  try {
    const body = await request.json();
    const requested = Array.isArray(body.itemIds) ? body.itemIds : (body.itemId ? [body.itemId] : []);
    const itemIds = [...new Set(requested.map(v => String(v || '').trim()).filter(Boolean))];
    if (!itemIds.length) return json({ error: 'A library item ID is required.' }, 400);

    const [state, trash, manifest] = await Promise.all([
      readAttachedBuilderState(env),
      readAttachedBuilderTrash(env),
      loadRawContentManifest(env),
    ]);
    const existingIds = new Set(state.draft.items.map(item => String(item.id)));
    const missing = itemIds.filter(id => !existingIds.has(id));
    const targets = itemIds
      .map(id => state.draft.items.find(candidate => String(candidate.id) === id))
      .filter(Boolean)
      .filter(item => !trash.items.some(entry => String(entry.item?.id || '') === String(item.id)));
    if (!targets.length) {
      const alreadyTrashed = itemIds.filter(id => trash.items.some(entry => String(entry.item?.id || '') === id));
      return json({ error: alreadyTrashed.length ? 'Selected item(s) are already in Trash.' : 'Library item not found.' }, 404);
    }

    const wasPublishedClean = Number(state.draft.revision) === Number(state.publishedRevision);
    const publishedItems = [
      ...(Array.isArray(manifest.data?.songs) ? manifest.data.songs : []),
      ...(Array.isArray(manifest.data?.stations) ? manifest.data.stations : []),
    ];
    const targetIdSet = new Set(targets.map(item => String(item.id)));

    // Own Storage IDs still referenced by items NOT being deleted.
    const activeOwnIds = new Set();
    const remainingDraft = { ...state.draft, items: state.draft.items.filter(candidate => !targetIdSet.has(String(candidate.id))) };
    collectOwnStorageObjectIds(remainingDraft, activeOwnIds);
    const remainingManifest = { ...(manifest.data || {}) };
    for (const field of ['songs', 'stations']) {
      if (Array.isArray(remainingManifest[field])) {
        remainingManifest[field] = remainingManifest[field].filter(candidate => !targetIdSet.has(String(candidate.id || '')));
      }
    }
    collectOwnStorageObjectIds(remainingManifest, activeOwnIds);

    // Permanently delete Own Storage files for removed Builder items (active storage + provider trash).
    // Files still referenced by remaining draft/manifest items are kept. 404 = already gone.
    // Fail clearly on real delete/auth/permission errors (no ghost success / no silent valid-song loss).
    const ownTargets = [];
    const seenOwnTargets = new Set();
    for (const item of targets) {
      for (const ref of itemStorageReferences(item).filter(reference => reference.provider === 'own')) {
        const objectId = String(ref.objectId || '');
        if (!objectId || activeOwnIds.has(objectId) || seenOwnTargets.has(objectId)) continue;
        seenOwnTargets.add(objectId);
        ownTargets.push(objectId);
      }
    }
    let ownApiKey = '';
    if (ownTargets.length) {
      const resolvedOwn = await resolveOwnStorageApiKey(env);
      ownApiKey = String(resolvedOwn.key || '').trim();
      if (!ownApiKey) {
        const err = new Error('Own Storage is not connected. Save a valid API key in Builder settings.');
        err.status = 400;
        throw err;
      }
    }
    const deletedOwnIds = new Set();
    const ownDeleteWarnings = [];
    for (const objectId of ownTargets) {
      try { await callOwnStorageAction(env, `/api/files/${encodeURIComponent(objectId)}`, 'DELETE', ownApiKey); }
      catch (error) { if (error.status !== 404) throw error; }
      try { await callOwnStorageAction(env, `/api/trash/${encodeURIComponent(objectId)}/permanent`, 'DELETE', ownApiKey); }
      catch (error) { if (error.status !== 404) throw error; }
      deletedOwnIds.add(objectId);
    }

    const entries = [];
    let removedFromLive = false;
    for (const item of targets) {
      const itemId = String(item.id);
      const wasPublished = publishedItems.some(candidate => itemMatchesManifestItem(candidate, item));
      if (wasPublished) removedFromLive = true;
      const storageReferences = itemStorageReferences(item);
      const files = [];
      for (const file of storageReferences) {
        if (file.provider === 'own') {
          const oid = String(file.objectId || '');
          const deletedNow = deletedOwnIds.has(oid);
          files.push({
            provider: 'own', objectId: oid, role: file.role,
            missing: deletedNow, permanentlyDeleted: deletedNow,
            inProviderTrash: false,
          });
        } else {
          files.push({
            provider: 'r2', key: file.key, role: file.role,
            missing: !(await env.MEDIA_BUCKET.head(file.key)), inProviderTrash: false,
          });
        }
      }
      entries.push({
        id: `trash-${crypto.randomUUID()}`,
        item: { ...item },
        deletedAt: new Date().toISOString(),
        source: 'builder',
        wasPublished,
        files,
        references: itemReferenceIds(state, manifest, itemId),
      });
    }

    const nextTrash = {
      ...trash,
      items: [...entries.reverse(), ...trash.items],
      purgedOwnIds: [...new Set([...(trash.purgedOwnIds || []).map(String), ...deletedOwnIds].filter(Boolean))],
    };
    state.draft.items = state.draft.items.filter(candidate => !targetIdSet.has(String(candidate.id)));
    state.draft = removeDeletedItemReferences(state.draft, targetIdSet);
    state.draft.revision = (Number(state.draft.revision) || 0) + 1;
    if (removedFromLive && wasPublishedClean) state.publishedRevision = state.draft.revision;
    try { await createAttachedBuilderSnapshot(env, manifest, 'Before deleting Own Storage items'); } catch {}
    await saveAttachedBuilderTrash(env, nextTrash);
    if (removedFromLive) {
      for (const field of ['songs', 'stations']) {
        const items = Array.isArray(manifest.data?.[field]) ? manifest.data[field] : [];
        manifest.data[field] = items.filter(candidate => !targetIdSet.has(String(candidate.id || '')));
      }
      manifest.data = removeDeletedItemReferences(manifest.data || {}, targetIdSet);
      manifest.updatedAt = new Date().toISOString();
      manifest.builderRevision = state.draft.revision;
      await env.MEDIA_BUCKET.put('content-manifest.json', JSON.stringify(manifest, null, 2), {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
      });
    }
    // Best-effort ledger cleanup for permanently deleted Own Storage objects (keeps DB/ledger in sync).
    if (deletedOwnIds.size) {
      try {
        const ledger = await readMediaRecords(env);
        const before = (ledger.records || []).length;
        ledger.records = (ledger.records || []).filter(r => !(r?.storage_provider === 'own' && deletedOwnIds.has(String(r.object_id || ''))));
        if (ledger.records.length !== before) await saveMediaRecords(env, ledger);
      } catch {}
    }
    await saveAttachedBuilderState(env, state);
    return json({
      item: entries[0] || null,
      items: entries,
      deletedCount: entries.length,
      missingIds: missing,
      draft: state.draft,
      publishedRevision: state.publishedRevision,
      removedFromLive,
      deletedOwnFiles: deletedOwnIds.size,
      ownDeleteWarnings,
    });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function handleAttachedBuilderTrashRestore(request, env) {
  try {
    const body = await request.json();
    const trashId = String(body.id || '');
    if (!trashId) return json({ error: 'A Trash item ID is required.' }, 400);
    const [state, trash, manifest] = await Promise.all([
      readAttachedBuilderState(env),
      readAttachedBuilderTrash(env),
      loadRawContentManifest(env),
    ]);
    const entry = trash.items.find(candidate => String(candidate.id) === trashId);
    if (!entry) return json({ error: 'Trash item not found.' }, 404);
    const r2Files = itemMediaReferences(entry.item || {});
    const missingFiles = [];
    for (const file of r2Files) {
      if (!(await env.MEDIA_BUCKET.head(file.key))) missingFiles.push(file.key);
    }
    if (missingFiles.length) return json({ error: 'Cannot restore because one or more Cloudflare R2 files are missing.', missingFiles }, 409);
    const ownFiles = new Map([
      ...itemOwnStorageReferences(entry.item || {}).map(file => [file.objectId, { ...file, inProviderTrash: true }]),
      ...(entry.files || []).filter(file => file.provider === 'own' && file.objectId).map(file => [String(file.objectId), file]),
    ]);
    const permanentlyDeleted = [...ownFiles.values()].filter(file => file.permanentlyDeleted);
    if (permanentlyDeleted.length) {
      return json({ error: 'Cannot restore because one or more Own Storage files were permanently deleted.' }, 409);
    }
    let providerTrashIds = new Set();
    if (ownFiles.size) {
      const { items } = await fetchOwnStorageTrashItems(env);
      providerTrashIds = new Set(items.map(file => file.objectId));
      for (const [objectId] of ownFiles) {
        if (!providerTrashIds.has(objectId) && !(await isOwnStorageMediaAvailable(objectId, env))) {
          return json({ error: 'Cannot restore because an Own Storage file is missing from both active storage and provider Trash.', objectId }, 409);
        }
      }
    }
    const restoredOwnFiles = [];
    for (const [objectId] of ownFiles) {
      if (!providerTrashIds.has(objectId)) continue;
      try {
        await callOwnStorageAction(env, `/api/trash/${encodeURIComponent(objectId)}/restore`, 'POST');
        restoredOwnFiles.push(objectId);
      } catch (error) {
        for (const restoredId of restoredOwnFiles.reverse()) {
          try {
            await callOwnStorageAction(env, `/api/files/${encodeURIComponent(restoredId)}`, 'DELETE');
          } catch {
            throw new Error(`${error.message} Some Own Storage files may already have been restored; check the Own Storage Trash.`);
          }
        }
        throw error;
      }
    }
    const itemId = String(entry.item?.id || '');
    if (!itemId) return json({ error: 'The saved Trash item has no library ID.' }, 500);
    const alreadyActive = state.draft.items.some(item => String(item.id) === itemId);
    if (alreadyActive && entry.status !== 'restoring') {
      return json({ error: 'This item is already in the Builder library. Reload the page before restoring it.' }, 409);
    }
    const wasPublishedClean = Number(state.draft.revision) === Number(state.publishedRevision);
    entry.status = 'restoring';
    await saveAttachedBuilderTrash(env, trash);
    if (!alreadyActive) {
      state.draft.items.unshift({ ...entry.item });
      state.draft.revision = (Number(state.draft.revision) || 0) + 1;
    }
    if (entry.wasPublished && wasPublishedClean) state.publishedRevision = state.draft.revision;
    // Canonical destination wins; legacy Trash references only seed migration.
    {
      const restoredItem = state.draft.items.find(item => String(item.id) === itemId) || entry.item;
      const ctx = libraryContext(state.draft.movies, state.draft.customSections);
      if (!restoredItem.publishDestination && entry.references?.movieCollectionIds?.length) {
        restoredItem.parentMovieId = String(entry.references.movieCollectionIds[0]);
        restoredItem.libraryCategory = 'movie';
        restoredItem.publishDestination = 'movie:' + restoredItem.parentMovieId;
      }
      normalizeLibraryFields(restoredItem, ctx);
      const rebuilt = rebuildMemberships(state.draft.movies, state.draft.customSections,
        state.draft.items.filter(item => !getBlockedBuilderIds(trash).has(String(item.id))));
      state.draft.movies = rebuilt.movies;
      state.draft.customSections = rebuilt.customSections;
      entry._restoredRebuilt = rebuilt;
    }
    state.draft.settings = {
      ...(state.draft.settings || {}),
      customSections: state.draft.customSections,
    };
    if (entry.wasPublished) {
      await createAttachedBuilderSnapshot(env, manifest, 'Before restoring item from Trash');
      const field = entry.item.libraryCategory === 'fm' ? 'stations' : (entry.item.mediaType === 'song' ? 'songs' : 'stations');
      const items = Array.isArray(manifest.data?.[field]) ? manifest.data[field] : [];
      const publishedItem = convertBuilderItem(entry.item, entry.item.mediaType === 'song' ? 'song' : 'radio');
      manifest.data[field] = [...items.filter(candidate => String(candidate.id || '') !== itemId), publishedItem];
      const rebuiltNow = entry._restoredRebuilt || { movies: manifest.data.moviesCollections, customSections: manifest.data.siteSettings?.customSections };
      manifest.data.moviesCollections = rebuiltNow.movies;
      if (manifest.data.siteSettings) manifest.data.siteSettings.customSections = rebuiltNow.customSections;
      delete entry._restoredRebuilt;
      manifest.updatedAt = new Date().toISOString();
      manifest.builderRevision = state.draft.revision;
      await env.MEDIA_BUCKET.put('content-manifest.json', JSON.stringify(manifest, null, 2), {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
      });
    }
    await saveAttachedBuilderState(env, state);
    trash.items = trash.items.filter(candidate => String(candidate.id) !== trashId);
    await saveAttachedBuilderTrash(env, trash);
    return json({ draft: state.draft, publishedRevision: state.publishedRevision, restored: entry.item });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

function collectMediaKeys(value, keys) {
  if (typeof value === 'string') {
    const key = mediaKeyFromUrl(value);
    if (key) keys.add(key);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(item => collectMediaKeys(item, keys));
    return;
  }
  if (value && typeof value === 'object') {
    Object.values(value).forEach(item => collectMediaKeys(item, keys));
  }
}

async function handleAttachedBuilderTrashPurge(request, env) {
  try {
    const body = await request.json();
    const [state, trash, manifest] = await Promise.all([
      readAttachedBuilderState(env),
      readAttachedBuilderTrash(env),
      loadRawContentManifest(env),
    ]);
    const targets = body.all === true
      ? trash.items.slice()
      : trash.items.filter(entry => String(entry.id) === String(body.id || ''));
    if (!body.all && !body.id) return json({ error: 'A Trash item ID or all=true is required.' }, 400);
    if (!body.all && !targets.length) return json({ error: 'Trash item not found.' }, 404);

    const trashIds = getBlockedBuilderIds(trash);
    const activeKeys = new Set();
    const activeOwnIds = new Set();
    const activeDraft = { ...state.draft, items: state.draft.items.filter(item => !trashIds.has(String(item.id))) };
    collectMediaKeys(activeDraft, activeKeys);
    collectOwnStorageObjectIds(activeDraft, activeOwnIds);
    const activeManifestData = { ...(manifest.data || {}) };
    for (const field of ['songs', 'stations']) {
      if (Array.isArray(activeManifestData[field])) {
        activeManifestData[field] = activeManifestData[field].filter(item => !trashIds.has(String(item.id || '')));
      }
    }
    collectMediaKeys(activeManifestData, activeKeys);
    collectOwnStorageObjectIds(activeManifestData, activeOwnIds);

    const retainedTrashKeys = new Set();
    const targetKeys = new Set();
    const retainedOwnIds = new Set();
    const targetOwnIds = new Set();
    const targetOwnNeedsMove = new Map();
    for (const entry of trash.items) {
      const keys = new Set([
        ...(entry.files || []).map(file => String(file.key || '')).filter(Boolean),
        ...itemMediaReferences(entry.item || {}).map(file => file.key),
      ]);
      for (const key of keys) {
        if (targets.includes(entry)) targetKeys.add(key);
        else retainedTrashKeys.add(key);
      }
      const ownFiles = new Map([
        ...itemOwnStorageReferences(entry.item || {}).map(file => [file.objectId, { ...file, inProviderTrash: true }]),
        ...(entry.files || []).filter(file => file.provider === 'own' && file.objectId).map(file => [String(file.objectId), file]),
      ]);
      for (const [objectId, file] of ownFiles) {
        if (targets.includes(entry)) {
          targetOwnIds.add(objectId);
          if (file.inProviderTrash === false && !targetOwnNeedsMove.has(objectId)) targetOwnNeedsMove.set(objectId, true);
          else if (file.inProviderTrash !== false) targetOwnNeedsMove.set(objectId, false);
        } else {
          retainedOwnIds.add(objectId);
        }
      }
    }
    const sharedKeys = [...targetKeys].filter(key => activeKeys.has(key) || retainedTrashKeys.has(key));
    const sharedKeySet = new Set(sharedKeys);
    const deleteCandidates = [...targetKeys].filter(key => !sharedKeySet.has(key));
    const sharedOwnIds = [...targetOwnIds].filter(id => activeOwnIds.has(id) || retainedOwnIds.has(id));
    const sharedOwnIdSet = new Set(sharedOwnIds);
    const deleteOwnCandidates = [...targetOwnIds].filter(id => !sharedOwnIdSet.has(id));
    const existingR2Keys = await listAttachedR2Keys(env);
    const presentKeys = deleteCandidates.filter(key => existingR2Keys.has(key));
    for (let i = 0; i < presentKeys.length; i += 25) {
      await Promise.all(presentKeys.slice(i, i + 25).map(key => env.MEDIA_BUCKET.delete(key)));
    }
    // Own Storage permanent delete uses 1-2 fetch subrequests per file; cap per request to avoid 503.
    const OWN_PURGE_LIMIT = 10;
    const ownToDeleteNow = deleteOwnCandidates.slice(0, OWN_PURGE_LIMIT);
    const ownDeferred = deleteOwnCandidates.slice(OWN_PURGE_LIMIT);
    let deletedOwnFiles = 0;
    for (const objectId of ownToDeleteNow) {
      try {
        if (targetOwnNeedsMove.get(objectId) === true) {
          try {
            await callOwnStorageAction(env, `/api/files/${encodeURIComponent(objectId)}`, 'DELETE');
          } catch (error) {
            if (error.status !== 404) throw error;
          }
        }
        await callOwnStorageAction(env, `/api/trash/${encodeURIComponent(objectId)}/permanent`, 'DELETE');
        deletedOwnFiles++;
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }
    const completedTargets = ownDeferred.length
      ? targets.filter(entry => !itemOwnStorageReferences(entry.item || {}).some(f => ownDeferred.includes(String(f.objectId || ''))))
      : targets;
    trash.purgedIds = [...new Set([...trash.purgedIds.map(String), ...completedTargets.map(entry => String(entry.item?.id || '')).filter(Boolean)])];
    trash.purgedKeys = [...new Set([...trash.purgedKeys.map(String), ...targetKeys])];
    trash.purgedOwnIds = [...new Set([...(trash.purgedOwnIds || []).map(String), ...ownToDeleteNow])];
    if (ownDeferred.length) {
      for (const entry of targets) {
        for (const file of entry.files || []) {
          if (file.provider === 'own' && ownToDeleteNow.includes(String(file.objectId || ''))) {
            file.permanentlyDeleted = true;
            file.inProviderTrash = false;
          }
        }
      }
      trash.items = trash.items.filter(entry => !completedTargets.includes(entry));
    } else {
      trash.items = trash.items.filter(entry => !targets.includes(entry));
    }
    await saveAttachedBuilderTrash(env, trash);
    return json({
      deletedItems: completedTargets.length,
      deletedFiles: presentKeys.length + deletedOwnFiles,
      retainedSharedFiles: sharedKeys.length + sharedOwnIds.length,
      remainingOwnFiles: ownDeferred.length,
    });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function handleAttachedBuilderR2Sync(env) {
  try {
    const reconciliation = await reconcileAttachedBuilderR2(env);
    const state = reconciliation.state;
    const trash = await readAttachedBuilderTrash(env);
    const trashedKeys = new Set(trash.items.flatMap(entry =>
      (entry.files || []).map(file => String(file.key || '')).filter(Boolean)
        .concat(itemMediaReferences(entry.item || {}).map(file => file.key))
    ));
    for (const key of trash.purgedKeys) trashedKeys.add(String(key));
    const existing = new Set(state.draft.items.map(item => String(item.streamUrl || '')));
    const [files, images] = await Promise.all([listAttachedR2Audio(env), listAttachedR2Images(env)]);
    let added = 0;
    for (const file of files) {
      const encodedKey = file.key.split('/').map(encodeURIComponent).join('/');
      const streamUrl = `/api/media/${encodedKey}`;
      if (trashedKeys.has(file.key) || existing.has(streamUrl) || state.draft.items.some(item => item.streamUrl === streamUrl || item.streamUrl.endsWith(`/${encodedKey}`))) continue;
      const filename = file.key.split('/').pop() || 'R2 upload';
      const name = filename.replace(/^\d{10,}-/, '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'R2 upload';
      const audioStamp = Number(/^(\d{10,})/.exec(filename)?.[1]) || new Date(file.uploaded).getTime();
      const cover = images
        .map(image => {
          const imageName = image.key.split('/').pop() || '';
          const stamp = Number(/^(\d{10,})/.exec(imageName)?.[1]) || new Date(image.uploaded).getTime();
          return { image, distance: Math.abs(stamp - audioStamp) };
        })
        .filter(candidate => Number.isFinite(candidate.distance) && candidate.distance <= 60000)
        .sort((a, b) => a.distance - b.distance)[0]?.image;
      const coverUrl = cover
        ? `/api/media/${cover.key.split('/').map(encodeURIComponent).join('/')}`
        : '';
      state.draft.items.unshift({
        id: `r2-${file.key.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(-70)}`,
        name, category: 'Tamil Songs', description: '', mediaType: 'song',
        format: /\.m3u8$/i.test(file.key) ? 'hls' : 'direct', streamUrl, coverUrl,
        enabled: true, featured: false, featuredRank: 100, lyrics: '', sectionId: '',
        sourceId: '', originalUrl: '', sourceNote: 'Cloudflare R2 upload', testStatus: 'uploaded',
      });
      existing.add(streamUrl);
      added++;
    }
    if (added) {
      state.draft.revision = (Number(state.draft.revision) || 0) + 1;
      await saveAttachedBuilderState(env, state);
    }
    return json({
      draft: state.draft,
      publishedRevision: state.publishedRevision,
      added,
      removed: reconciliation.removed,
    });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function handleAttachedBuilderSettings(request, env) {
  try {
    const state = await readAttachedBuilderState(env);
    if (request.method === 'GET') {
      const manifest = await loadRawContentManifest(env);
      const helpObject = await env.MEDIA_BUCKET.get('builder-help-inbox.json');
      const helpTickets = helpObject ? JSON.parse(await helpObject.text()) : [];
      return json({
        settings: state.draft.settings,
        site: { revision: state.publishedRevision, publishedAt: manifest.updatedAt || null },
        features: {},
        storage: { items: state.draft.items.length, users: 0, orders: 0, help: Array.isArray(helpTickets) ? helpTickets.length : 0 },
        otp: { mode: 'demo', webhook: false },
      });
    }

    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Invalid settings payload.' }, 400);
    state.draft.settings = { ...state.draft.settings, ...body };
    state.draft.revision = (Number(state.draft.revision) || 0) + 1;
    const mode = new URL(request.url).searchParams.get('mode') === 'draft' ? 'draft' : 'live';
    await saveAttachedBuilderState(env, state);
    if (mode === 'live') await publishAttachedBuilderDraft(env, state);
    return json({ ok: true, mode, revision: state.draft.revision, settings: state.draft.settings });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function handleAttachedBuilderAnalytics(env, request) {
  try {
    const [manifest, helpObject, draft, dashboardResponse] = await Promise.all([
      loadRawContentManifest(env),
      env.MEDIA_BUCKET.get('builder-help-inbox.json'),
      readAttachedBuilderState(env).catch(() => null),
      handleListenersDashboardGet(env, request ? request.url : 'https://worker.internal/api/listeners/dashboard'),
    ]);
    const dashboard = await dashboardResponse.json();
    if (dashboard.error) throw new Error(dashboard.error);
    const helpTickets = helpObject ? JSON.parse(await helpObject.text()) : [];
    const liveSongs = (manifest.data?.songs || []).filter(item => item.enabled !== false && item.status !== 'inactive').length;
    const liveStations = (manifest.data?.stations || []).filter(item => item.enabled !== false && item.status !== 'inactive').length;
    const draftBody = draft && draft.draft ? draft.draft : {};
    return json({
      ...dashboard,
      summary: {
        ...dashboard.summary,
        songs: liveSongs,
        stations: liveStations,
        members: dashboard.summary.registeredUsers,
        online: dashboard.summary.online,
        playsToday: dashboard.summary.playsToday,
        secondsToday: dashboard.summary.secondsToday,
        helpOpen: Array.isArray(helpTickets) ? helpTickets.filter(ticket => ticket.status !== 'answered').length : 0,
        sections: Array.isArray(draftBody.customSections) ? draftBody.customSections.length : 0,
        upcoming: Array.isArray(draftBody.upcoming) ? draftBody.upcoming.length : 0,
      },
    });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function handleAttachedBuilderListeners(env) {
  return handleListenersLiveGet(env);
}

async function handlePublicHelpSubmission(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Help inbox storage is not configured.' }, 500);
    const body = await request.json();
    const question = String(body.question || '').trim();
    const name = String(body.name || '').trim().slice(0, 60);
    const email = String(body.email || '').trim().slice(0, 160);
    if (question.length < 10 || question.length > 2000) return json({ error: 'Please enter a question between 10 and 2,000 characters.' }, 400);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Please enter a valid email address.' }, 400);
    const object = await env.MEDIA_BUCKET.get('builder-help-inbox.json');
    const tickets = object ? JSON.parse(await object.text()) : [];
    if (!Array.isArray(tickets)) throw new Error('Help inbox data is invalid.');
    const ticket = {
      id: crypto.randomUUID(),
      question,
      name,
      email,
      status: 'new',
      note: '',
      createdAt: new Date().toISOString(),
    };
    tickets.unshift(ticket);
    await env.MEDIA_BUCKET.put('builder-help-inbox.json', JSON.stringify(tickets.slice(0, 1000)), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
    const manifest = await loadRawContentManifest(env);
    return json({ success: true, thanks: manifest.data?.siteSettings?.helpThanksText || 'Thanks! We will get back to you soon.' });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

async function handleAttachedBuilderHelp(request, env, ticketId = '') {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'Help inbox storage is not configured.' }, 500);
    const object = await env.MEDIA_BUCKET.get('builder-help-inbox.json');
    const tickets = object ? JSON.parse(await object.text()) : [];
    if (!Array.isArray(tickets)) throw new Error('Help inbox data is invalid.');
    if (request.method === 'GET') {
      return json({ tickets, open: tickets.filter(ticket => ticket.status !== 'answered').length });
    }
    const index = tickets.findIndex(ticket => ticket.id === ticketId);
    if (index < 0) return json({ error: 'Help message not found.' }, 404);
    if (request.method === 'DELETE') {
      tickets.splice(index, 1);
    } else {
      const body = await request.json();
      if (body.status !== undefined) {
        if (!['new', 'answered'].includes(body.status)) return json({ error: 'Invalid help message status.' }, 400);
        tickets[index].status = body.status;
      }
      if (body.note !== undefined) tickets[index].note = String(body.note).slice(0, 2000);
    }
    await env.MEDIA_BUCKET.put('builder-help-inbox.json', JSON.stringify(tickets), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
    return json({ success: true });
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}

const REDIRECTS = {
  '/': '/index.html',
  '/login': '/login.html',
  '/builder': '/builder.html',
  '/admin': '/admin.html',
  '/playlist': '/playlist.html',
  '/dashboard': '/dashboard.html',
  '/particles': '/particles.html',
};

let DEPLOY_TIME;
try {
  const mod = await import('./build-version.js');
  DEPLOY_TIME = mod.BUILD_VERSION || Date.now().toString();
} catch {
  DEPLOY_TIME = Date.now().toString();
}

const CACHE_EXT_IMAGE = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'svg', 'ico', 'bmp']);
const CACHE_EXT_AUDIO = new Set(['mp3', 'wav', 'ogg', 'oga', 'aac', 'm4a', 'flac', 'opus', 'webm']);
const CACHE_EXT_CODE = new Set(['js', 'mjs', 'css', 'map', 'woff', 'woff2', 'ttf', 'eot']);

/**
 * Cache policy for everything served out of the Workers static asset store.
 *
 * The old policy was `no-store` on every single response, which meant the
 * browser re-downloaded the logo, the hero photo and every card thumbnail on
 * every visit *and* on every in-page re-render — that is what made thumbnails
 * appear to load slowly on a warm visit. HTML still revalidates on every load
 * so a deploy is picked up immediately; everything else is cached by type, and
 * assets the HTML references with `?v=<deploy time>` are immutable forever.
 *
 * `wrapResponse()` is handed `pathname + search` so the version query survives.
 */
function getCacheHeaders(path) {
  const raw = String(path || '/');
  const pathname = raw.split('?')[0];
  const isHtml = pathname === '/' || pathname === '' || pathname.endsWith('.html');
  if (isHtml) {
    return {
      'Cache-Control': 'no-cache, must-revalidate',
      'CDN-Cache-Control': 'no-cache',
      'Surrogate-Control': 'no-store',
    };
  }
  if (/[?&]v=[^&]+/.test(raw)) {
    return {
      'Cache-Control': 'public, max-age=31536000, immutable',
      'CDN-Cache-Control': 'public, max-age=31536000',
    };
  }
  const dot = pathname.lastIndexOf('.');
  const ext = dot > -1 ? pathname.slice(dot + 1).toLowerCase() : '';
  if (CACHE_EXT_IMAGE.has(ext)) {
    return {
      'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
      'CDN-Cache-Control': 'public, max-age=86400',
    };
  }
  if (CACHE_EXT_AUDIO.has(ext)) {
    return {
      'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
      'CDN-Cache-Control': 'public, max-age=3600',
    };
  }
  if (CACHE_EXT_CODE.has(ext)) {
    return {
      'Cache-Control': 'public, max-age=300, stale-while-revalidate=86400',
      'CDN-Cache-Control': 'public, max-age=300',
    };
  }
  return {
    'Cache-Control': 'public, max-age=60, stale-while-revalidate=3600',
    'CDN-Cache-Control': 'public, max-age=60',
  };
}

async function addCacheBusterAndBranding(body, contentType, pathname, env) {
  if (contentType && contentType.includes('text/html') && typeof body === 'string') {
    const versionTag = `<!-- bv:${DEPLOY_TIME} -->`;
    const metaTag = `<meta name="app-build-version" content="${DEPLOY_TIME}"><meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate"><meta http-equiv="Pragma" content="no-cache"><meta http-equiv="Expires" content="0">`;
    let result = body.replace('</head>', `${versionTag}\n${metaTag}\n</head>`);

    // Centralized brand logo: when the Builder has configured a logo/favicon
    // in siteSettings, rewrite the PWA favicon + apple-touch-icon link tags so
    // the installed app always follows the published brand (Task 4).
    if (env && env.MEDIA_BUCKET) {
      try {
        const obj = await env.MEDIA_BUCKET.get('content-manifest.json');
        if (obj) {
          const manifest = JSON.parse(await obj.text());
          const site = manifest.data && manifest.data.siteSettings;
          const logo = site && (site.logo || site.favicon);
          if (logo) {
            result = result.replace(/<link[^>]*rel="apple-touch-icon"[^>]*>/gi, (match) => {
              return match.replace(/href="[^"]*"/, `href="${logo}"`);
            });
            result = result.replace(/<link[^>]*rel="icon"[^>]*>/gi, (match) => {
              return match.replace(/href="[^"]*"/, `href="${logo}"`);
            });
          }
          if (site && site.title) {
            result = result.replace(/<meta name="apple-mobile-web-app-title" content="[^"]*"/, `<meta name="apple-mobile-web-app-title" content="${site.title}"`);
          }
        }
      } catch (_) { /* branding patch is best-effort */ }
    }

    result = result.replace(/(src|href)="([^"]*?\.(?:js|css|jpg|jpeg|png|webp|gif|svg|ico|woff|woff2|ttf|eot))"/g, (match, attr, path) => {
      if (path.startsWith('http') || path.startsWith('data:')) return match;
      const sep = path.includes('?') ? '&' : '?';
      return `${attr}="${path}${sep}v=${DEPLOY_TIME}"`;
    });
    result = result.replace(/url\(["']?([^"')]+\.(?:css|jpg|jpeg|png|webp|gif|svg|ico|woff|woff2|ttf|eot))["']?\)/g, (match, path) => {
      if (path.startsWith('http') || path.startsWith('data:')) return match;
      const sep = path.includes('?') ? '&' : '?';
      return `url("${path}${sep}v=${DEPLOY_TIME}")`;
    });
    return result;
  }
  return body;
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);

      // ─── Cybersecurity gate (runs before routing; fail-open on errors) ───
      // Blocks blocklisted IPs, rate-limits/challenges abusive automation,
      // and records suspicious activity for the Builder Security dashboard.
      // Legitimate browsers/members/search bots are never impeded.
      const gateResponse = await securityGate(request, env, url, ctx);
      if (gateResponse) return gateResponse;

      // ─── robots.txt: keep crawlers/AI tools out of private areas ───
      if (url.pathname === '/robots.txt' && request.method === 'GET') {
        return new Response([
          'User-agent: *',
          'Allow: /',
          'Disallow: /api/',
          'Disallow: /builder',
          'Disallow: /builder.html',
          'Disallow: /admin.html',
          'Disallow: /admin-upload.html',
          'Disallow: /admin-login.html',
          'Disallow: /dashboard.html',
          '',
        ].join('\n'), {
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
        });
      }

      if (url.pathname === '/api/version' && request.method === 'GET') {
        return handleVersionGet(env);
      }
      if (url.pathname === '/sw.js') {
        return handleSW(env);
      }
      if (url.pathname === '/manifest.webmanifest') {
        return handleManifestWebmanifest(env);
      }

      // ─── Admin Authentication Endpoints (public) ───
      if (url.pathname === '/api/admin/verify-credentials' && request.method === 'POST') {
        return handleAdminVerifyCredentials(request, env);
      }
      if (url.pathname === '/api/admin/verify-code' && request.method === 'POST') {
        return handleAdminVerifyCode(request, env);
      }

      // ─── Cross-device login validation (same credentials as admin) ───
      if (url.pathname === '/api/auth/validate' && request.method === 'POST') {
        return handleAuthValidate(request, env);
      }

      if (url.pathname === '/api/admin/session' && request.method === 'GET') {
        return handleAttachedBuilderSession(request, env);
      }
      if (url.pathname === '/api/admin/login' && request.method === 'POST') {
        return handleAttachedBuilderLogin(request, env);
      }
      if (url.pathname === '/api/admin/logout' && request.method === 'POST') {
        const response = json({ success: true });
        const secure = url.protocol === 'https:' ? '; Secure' : '';
        response.headers.set('Set-Cookie', `admin_session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure}`);
        return response;
      }

      // Admin-only subscription activation. The plan grant is decided here, not
      // in the browser: requireAdminAuth verifies the HMAC-signed session token,
      // so a spoofed localStorage "admin" flag can never skip payment.
      if (url.pathname === '/api/admin/subscription' && request.method === 'GET') {
        return handleAdminSubscriptionStatus(request, env);
      }
      if (url.pathname === '/api/admin/subscription/activate' && request.method === 'POST') {
        return handleAdminSubscriptionActivate(request, env);
      }

      // User subscription checkout: create order, collect contact, set UPI/GPay
      // method, verify OTP / payment, activate plan, resend OTP.
      if (url.pathname === '/api/user/checkout' && request.method === 'POST') {
        return handleCheckoutCreate(request, env);
      }
      const checkoutActionMatch = /^\/api\/user\/checkout\/([A-Za-z0-9_-]+)\/(contact|method|verify|resend)$/.exec(url.pathname);
      if (checkoutActionMatch && request.method === 'POST') {
        const checkoutSegment = checkoutActionMatch[1];
        const checkoutAction = checkoutActionMatch[2];
        const checkoutOrderId = checkoutSegment;
        if (checkoutAction === 'contact') return handleCheckoutContact(request, env, checkoutOrderId);
        if (checkoutAction === 'method') return handleCheckoutMethod(request, env, checkoutOrderId);
        if (checkoutAction === 'verify') return handleCheckoutVerify(request, env, checkoutOrderId);
        if (checkoutAction === 'resend') return handleCheckoutResend(request, env, checkoutOrderId);
      }
      if (url.pathname === '/api/site' && request.method === 'GET') {
        try {
          const state = await readAttachedBuilderState(env);
          return json({ settings: state.draft.settings });
        } catch (error) {
          return json({ error: error.message }, 500);
        }
      }
      if (url.pathname.startsWith('/api/admin/own-storage/')) {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        if (url.pathname === '/api/admin/own-storage/status' && request.method === 'GET') {
          return handleOwnStorageStatus(env);
        }
        if (url.pathname === '/api/admin/own-storage/health' && request.method === 'GET') {
          return handleOwnStorageHealth(env);
        }
        if (url.pathname === '/api/admin/own-storage/dashboard' && request.method === 'GET') {
          return handleOwnStorageDashboard(env);
        }
        if (url.pathname === '/api/admin/own-storage/connect' && request.method === 'POST') {
          return handleOwnStorageConnect(request, env);
        }
        if (url.pathname === '/api/admin/own-storage/provider' && request.method === 'POST') {
          return handleOwnStorageProvider(request, env);
        }
        if (url.pathname === '/api/admin/own-storage/disconnect' && request.method === 'POST') {
          return handleOwnStorageDisconnect(env);
        }
        if (url.pathname === '/api/admin/own-storage/upload' && request.method === 'POST') {
          return handleOwnStorageUpload(request, env);
        }
        if (url.pathname === '/api/admin/own-storage/reconcile' && request.method === 'POST') {
          return handleOwnStorageReconcile(env);
        }
        if (url.pathname === '/api/admin/own-storage/sync' && request.method === 'POST') {
          return handleOwnStorageSync(env);
        }
        if (url.pathname === '/api/admin/own-storage/trash' &&
            (request.method === 'GET' || request.method === 'DELETE')) {
          return handleOwnStorageTrash(request, env);
        }
        const ownTrashItemMatch = /^\/api\/admin\/own-storage\/trash\/([^/]+)\/(restore|permanent)$/.exec(url.pathname);
        if (ownTrashItemMatch &&
            ((ownTrashItemMatch[2] === 'restore' && request.method === 'POST') ||
             (ownTrashItemMatch[2] === 'permanent' && request.method === 'DELETE'))) {
          return handleOwnStorageTrashItem(
            request,
            env,
            decodeURIComponent(ownTrashItemMatch[1]),
            ownTrashItemMatch[2],
          );
        }
        const ownFileTrashMatch = /^\/api\/admin\/own-storage\/files\/([^/]+)\/trash$/.exec(url.pathname);
        if (ownFileTrashMatch && request.method === 'DELETE') {
          try {
            await callOwnStorageAction(env, `/api/files/${encodeURIComponent(decodeURIComponent(ownFileTrashMatch[1]))}`, 'DELETE');
            return json({ success: true });
          } catch (error) {
            return json({ error: error.message }, 502);
          }
        }
        return json({ error: 'Own Storage route not found.' }, 404);
      }
      if (url.pathname === '/api/admin/draft' && request.method === 'GET') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderDraftGet(env);
      }
      if (url.pathname === '/api/admin/draft' && request.method === 'PUT') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderDraftPut(request, env);
      }
      if (url.pathname === '/api/admin/publish' && request.method === 'POST') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderPublish(request, env);
      }
      if (url.pathname === '/api/admin/r2-sync' && request.method === 'POST') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderR2Sync(env);
      }
      if (url.pathname === '/api/admin/r2-reconcile' && request.method === 'POST') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderR2Reconcile(env);
      }
      if (url.pathname === '/api/admin/trash' && request.method === 'GET') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderTrashGet(env);
      }
      if (url.pathname === '/api/admin/trash' && request.method === 'POST') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderTrashDelete(request, env);
      }
      if (url.pathname === '/api/admin/trash/restore' && request.method === 'POST') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderTrashRestore(request, env);
      }
      if (url.pathname === '/api/admin/trash/permanent-delete' && request.method === 'POST') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderTrashPurge(request, env);
      }
      if (url.pathname === '/api/admin/settings' && request.method === 'GET') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderSettings(request, env);
      }
      if (url.pathname === '/api/admin/settings' && request.method === 'PUT') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderSettings(request, env);
      }
      if (url.pathname === '/api/admin/analytics' && request.method === 'GET') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderAnalytics(env, request);
      }
      if (url.pathname === '/api/admin/listeners' && request.method === 'GET') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderListeners(env);
      }
      if (url.pathname === '/api/admin/help' && request.method === 'GET') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderHelp(request, env);
      }
      const builderHelpMatch = url.pathname.match(/^\/api\/admin\/help\/([^/]+)$/);
      if (builderHelpMatch && ['PUT', 'DELETE'].includes(request.method)) {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleAttachedBuilderHelp(request, env, decodeURIComponent(builderHelpMatch[1]));
      }
      if (url.pathname === '/api/help' && request.method === 'POST') {
        return handlePublicHelpSubmission(request, env);
      }
      if (/^\/api\/admin\/(payments|staff|team)(\/|$)/.test(url.pathname) ||
          (url.pathname === '/api/admin/password' && request.method === 'POST')) {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return json({ error: 'This account-management feature belongs to the attached Node backend and is not available in the Cloudflare Worker.' }, 501);
      }

      // ─── User Session Creation Endpoint (called after login) ───
      if (url.pathname === '/api/auth/session' && request.method === 'POST') {
        return handleCreateSession(request, env);
      }

      // ─── User Data Sync Endpoints (require user token) ───
      if (url.pathname === '/api/user/data' && request.method === 'POST') {
        return handleUserDataSave(request, env);
      }
      if (url.pathname === '/api/user/data' && request.method === 'GET') {
        return handleUserDataLoad(request, env);
      }

      // ─── Protected Admin Endpoints (require valid admin token) ───
      const isAdminWrite = (
        (url.pathname === '/api/upload' && request.method === 'POST') ||
        (url.pathname === '/api/manifest' && request.method === 'POST') ||
        (url.pathname === '/api/admin-overrides' && request.method === 'POST') ||
        (url.pathname === '/api/global-settings' && request.method === 'POST') ||
        (url.pathname === '/api/versions' && request.method === 'POST') ||
        (url.pathname.match(/^\/api\/versions\/[^/]+\/revert$/) && request.method === 'POST') ||
        (url.pathname.match(/^\/api\/versions\/[^/]+$/) && request.method === 'DELETE') ||
        (url.pathname === '/api/analytics/reset' && request.method === 'POST')
      );

      if (isAdminWrite) {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) {
          await auditLog(env, 'admin_api_denied', { path: url.pathname, method: request.method, reason: auth.error }, request.headers.get('cf-connecting-ip'));
          return json({ error: auth.error }, 401);
        }
        // Attach admin info to request for downstream handlers
        request.adminInfo = auth.admin;
      }

      if (url.pathname === '/api/upload' && request.method === 'POST') {
        return handleUpload(request, env, url);
      }
      // Builder upload endpoint — same as /api/upload but without admin 2FA token requirement.
      // Builder sessions are created at login without the HMAC-signed token that /api/upload demands.
      if (url.pathname === '/api/builder/upload' && request.method === 'POST') {
        return handleUpload(request, env, url);
      }
      if (url.pathname === '/api/manifest' && request.method === 'GET') {
        return handleManifestGet(request, env);
      }
      if (url.pathname === '/api/manifest' && request.method === 'POST') {
        return handleManifestPost(request, env);
      }

      // --- Deploy verification ---
      if (url.pathname === '/api/deploy-verify' && request.method === 'GET') {
        return handleDeployVerifyGet(env);
      }

      // --- Legacy staging/publish endpoints (backward-compatible stubs) ---
      if (url.pathname === '/api/staging' && request.method === 'GET') {
        return handleStagingGet();
      }
      if (url.pathname === '/api/staging' && request.method === 'POST') {
        return handleStagingPost();
      }
      if (url.pathname === '/api/staging' && request.method === 'DELETE') {
        return handleStagingDelete();
      }
      if (url.pathname === '/api/publish' && request.method === 'POST') {
        return handlePublishPost();
      }
      if (url.pathname === '/api/publish' && request.method === 'GET') {
        return handlePublishStatus();
      }
      if (url.pathname === '/api/staging/diff' && request.method === 'GET') {
        return handleStagingDiff();
      }

      // --- Version snapshots ---
      if (url.pathname === '/api/versions' && request.method === 'GET') {
        return handleVersionsGet(env);
      }
      if (url.pathname === '/api/versions' && request.method === 'POST') {
        return handleVersionsPost(request, env);
      }
      // /api/versions/:id/revert
      const revertMatch = url.pathname.match(/^\/api\/versions\/([^/]+)\/revert$/);
      if (revertMatch && request.method === 'POST') {
        return handleVersionSnapshotRevert(revertMatch[1], env);
      }
      // /api/versions/:id
      const versionMatch = url.pathname.match(/^\/api\/versions\/([^/]+)$/);
      if (versionMatch && request.method === 'GET') {
        return handleVersionSnapshotGet(versionMatch[1], env);
      }
      if (versionMatch && request.method === 'DELETE') {
        return handleVersionSnapshotDelete(versionMatch[1], env);
      }
      // --- Admin overrides (CSS editor) ---
      if (url.pathname === '/api/admin-overrides' && request.method === 'GET') {
        return handleAdminOverridesGet(env);
      }
      if (url.pathname === '/api/admin-overrides' && request.method === 'POST') {
        return handleAdminOverridesPost(request, env);
      }

      // --- Global settings (site-wide CSS variables) ---
      if (url.pathname === '/api/global-settings' && request.method === 'GET') {
        return handleGlobalSettingsGet(env);
      }
      if (url.pathname === '/api/global-settings' && request.method === 'POST') {
        return handleGlobalSettingsPost(request, env);
      }

      if (url.pathname === '/api/media/list' && request.method === 'GET') {
        return handleMediaList(url, env);
      }
      // Short-lived signed media tokens (10 min) — must precede /api/media/*
      if (url.pathname === '/api/media/token' && request.method === 'POST') {
        return handleMediaTokenPost(request, env);
      }
      if (url.pathname.startsWith('/api/media/')) {
        return handleMediaGet(url, request, env);
      }

      // Analytics API endpoints
      if (url.pathname === '/api/analytics/event' && request.method === 'POST') {
        return handleAnalyticsEventPost(request, env);
      }
      if (url.pathname === '/api/analytics/aggregate' && request.method === 'GET') {
        return handleAnalyticsAggregateGet(env);
      }
      if (url.pathname === '/api/analytics/realtime' && request.method === 'GET') {
        return handleAnalyticsRealtimeGet(env);
      }
      if (url.pathname === '/api/analytics/raw' && request.method === 'GET') {
        return handleAnalyticsRawGet(env, request.url);
      }
      if (url.pathname === '/api/analytics/reset' && request.method === 'POST') {
        return handleAnalyticsResetPost(env);
      }

      // Listener analytics — event ingestion is public, the read APIs are admin only
      if (url.pathname === '/api/listeners/event' && request.method === 'POST') {
        return handleListenersEventPost(request, env);
      }
      if (url.pathname === '/api/listeners/live' && request.method === 'GET') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleListenersLiveGet(env);
      }
      if (url.pathname === '/api/listeners/dashboard' && request.method === 'GET') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleListenersDashboardGet(env, url);
      }

      // ─── Cybersecurity dashboard (admin only) ───
      if (url.pathname === '/api/admin/security' && request.method === 'GET') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleSecurityDashboardGet(env, url);
      }
      if (url.pathname === '/api/admin/security/block' && request.method === 'POST') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleSecurityBlockPost(request, env);
      }
      if (url.pathname === '/api/admin/security/unblock' && request.method === 'POST') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleSecurityUnblockPost(request, env);
      }
      if (url.pathname === '/api/admin/security/whitelist' && request.method === 'POST') {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) return json({ error: auth.error }, 401);
        return handleSecurityWhitelistPost(request, env);
      }

      // Guest listening limit — server-authoritative stage/block state
      if (url.pathname === '/api/guest/status' && request.method === 'GET') {
        return handleGuestStatusGet(request, env, url);
      }
      if (url.pathname === '/api/guest/track' && request.method === 'POST') {
        return handleGuestTrackPost(request, env);
      }

      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }

      // ─── Server-side admin page protection ───
      // Admin/builder pages require a valid admin session token in cookie
      const protectedPath = url.pathname === '/builder' ? '/builder.html' : url.pathname;
      const adminPages = ['/admin.html', '/admin-upload.html'];
      if (adminPages.includes(protectedPath)) {
        const auth = await requireAdminAuth(request, env);
        if (!auth.authorized) {
          // Redirect unauthorized users to login page
          const loginUrl = new URL(url.origin + '/admin-login.html');
          return Response.redirect(loginUrl.toString(), 302);
        }
      }

      if (REDIRECTS[url.pathname]) {
        const newPath = REDIRECTS[url.pathname];
        const newUrl = new URL(url.origin + newPath);
        const assetReq = new Request(newUrl.toString(), request);
        const resp = await env.ASSETS.fetch(assetReq);
        if (resp.ok) return wrapResponse(resp, newPath + url.search, env);
      }

      const resp = await env.ASSETS.fetch(request);
      if (resp.status === 404 && !url.pathname.includes('.')) {
        const withHtml = new URL(url.origin + url.pathname + '.html');
        const retry = await env.ASSETS.fetch(new Request(withHtml.toString(), request));
        if (retry.ok) return wrapResponse(retry, url.pathname + '.html' + url.search, env);
      }
      return wrapResponse(resp, url.pathname + url.search, env);

    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', ...corsHeaders() },
      });
    }
  },

  // AI News Bot: runs on a cron trigger and automatically moves expired news
  // items in the Builder manifest into the Trash. This keeps the live news
  // section fresh without manual cleanup.
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      await runNewsAutoCleanup(env);
      try {
        await reconcileAttachedBuilderR2(env);
      } catch (error) {
        console.error('Builder R2 reconciliation failed:', error);
      }
    })());
  },
};

// Move expired published news items into the Trash inside the Builder manifest.
async function runNewsAutoCleanup(env) {
  try {
    if (!env.MEDIA_BUCKET) return;
    const obj = await env.MEDIA_BUCKET.get('content-manifest.json');
    if (!obj) return;
    const manifest = JSON.parse(await obj.text());
    const data = manifest.data || {};
    if (!Array.isArray(data.news)) return;

    const site = data.siteSettings || {};
    const ns = site.newsSettings || {};
    const autoDelete = ns.autoDelete !== false;
    if (!autoDelete) return;
    const retentionHours = parseInt(ns.retentionHours, 10);
    const cutoff = Date.now() - (retentionHours > 0 ? retentionHours : 0.5) * 3600 * 1000;

    let moved = 0;
    const news = data.news.map((n) => {
      if (n.status !== 'trashed' && n.published && n.publishedAt) {
        const t = new Date(n.publishedAt).getTime();
        if (!isNaN(t) && t < cutoff) {
          moved++;
          return { ...n, status: 'trashed', expired: true, trashedAt: new Date().toISOString() };
        }
      }
      return n;
    });

    if (moved > 0) {
      data.news = news;
      manifest.data = data;
      manifest.updatedAt = new Date().toISOString();
      await env.MEDIA_BUCKET.put('content-manifest.json', JSON.stringify(manifest, null, 2), {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
      });
    }
  } catch (_) { /* best-effort */ }
}

function wrapResponse(resp, path, env) {
  // `path` is pathname + search: the query carries the deploy-time cache
  // buster, while the extension tests below only care about the pathname.
  const fullPath = String(path || '');
  const pathname = fullPath.split('?')[0];
  const headers = new Headers(resp.headers);
  const cacheHeaders = getCacheHeaders(fullPath);
  Object.entries(cacheHeaders).forEach(([k, v]) => headers.set(k, v));
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'SAMEORIGIN');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Vary', 'Accept-Encoding');
  if (pathname.endsWith('.webmanifest')) {
    headers.set('Content-Type', 'application/manifest+json');
  }
  const contentType = headers.get('Content-Type') || '';
  if (pathname.endsWith('.html') || pathname === '/') {
    return resp.text().then(async body => {
      const patched = await addCacheBusterAndBranding(body, contentType, pathname, env);
      headers.delete('Content-Length');
      return new Response(patched, { status: resp.status, headers });
    });
  }
  return new Response(resp.body, { status: resp.status, headers });
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': '*',
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
      'CDN-Cache-Control': 'no-store',
      'Surrogate-Control': 'no-cache',
      ...corsHeaders(),
    },
  });
}

async function handleUpload(request, env, url) {
  try {
    if (!env.MEDIA_BUCKET) {
      return json({ error: 'R2 bucket not configured. Check your Worker binding.' }, 500);
    }

    const contentType = request.headers.get('content-type') || '';
    if (!contentType.includes('multipart/form-data')) {
      return json({ error: 'Expected multipart/form-data' }, 400);
    }

    const formData = await request.formData();
    const file = formData.get('file');
    const rawFolder = String(formData.get('folder') || 'general').replace(/\\/g, '/');
    const folder = rawFolder.split('/').map(s => s.trim().replace(/[^a-zA-Z0-9._-]/g, '-')).filter(s => s && s !== '.' && s !== '..').slice(0, 6).join('/').slice(0, 120) || 'general';
    const requestedCategory = String(formData.get('category') || '');

    if (!file || file.size === 0) {
      return json({ error: 'No file provided' }, 400);
    }

    const timestamp = Date.now();
    const sanitizedName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const key = `${folder}/${timestamp}-${sanitizedName}`;
    const mime = file.type || 'application/octet-stream';
    // The R2 key keeps using the multipart name exactly as before; only the
    // Builder's own record and the API response report the name the admin chose.
    const originalName = ownStorageOriginalFilename(formData, file);

    await env.MEDIA_BUCKET.put(key, file.stream(), {
      httpMetadata: { contentType: mime, cacheControl: 'no-cache, no-store, must-revalidate' },
    });

    const publicUrl = `/api/media/${key}`;
    const semanticCategory = resolveOwnStorageUploadKind(requestedCategory, env)?.kind
      || (folder === 'albums' ? 'thumbnail' : folder === 'audio' ? 'song' : folder);
    await appendMediaRecord(env, buildMediaRecord({
      id: crypto.randomUUID(),
      filename: originalName,
      category: semanticCategory,
      provider: 'r2',
      objectId: key,
      url: publicUrl,
      contentType: mime,
      size: file.size,
      status: 'complete',
    }));

    return json({
      success: true,
      url: publicUrl,
      key,
      filename: originalName,
      format: file.name.split('.').pop(),
      bytes: file.size,
      contentType: mime,
    });
  } catch (e) {
    return json({ error: 'Upload failed: ' + e.message }, 500);
  }
}

async function handleManifestGet(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    const obj = await env.MEDIA_BUCKET.get('content-manifest.json');
    if (!obj) return json({ version: 1, data: {}, updatedAt: new Date().toISOString() });

    // Seed default Tamil FM stations if manifest has none.
    // This ensures the live site always has radio stations without requiring
    // the Builder to explicitly save them first.
    let manifest = JSON.parse(await obj.text());
    const stations = manifest?.data?.stations;
    if (Array.isArray(stations) && stations.length === 0) {
      manifest.data.stations = [
        { id: 'st_radio_mirchi', name: 'Radio Mirchi Tamil', freq: '98.3', streamUrl: 'https://listen.openstream.co/4543/audio', genre: 'Music', city: 'Chennai', status: 'active', thumbnail: '' },
        { id: 'st_suryan_fm', name: 'Suryan FM', freq: '93.5', streamUrl: 'https://listen.openstream.co/6714/audio', genre: 'Music', city: 'Chennai', status: 'active', thumbnail: '' },
        { id: 'st_hello_fm', name: 'Hello FM', freq: '106.4', streamUrl: 'https://listen.openstream.co/4428/audio', genre: 'Music', city: 'Chennai', status: 'active', thumbnail: '' },
        { id: 'st_big_fm', name: 'Big FM Tamil', freq: '92.7', streamUrl: 'https://listen.openstream.co/4434/audio', genre: 'Music', city: 'Chennai', status: 'active', thumbnail: '' },
        { id: 'st_radio_city', name: 'Radio City Tamil', freq: '91.1', streamUrl: 'https://listen.openstream.co/4426/audio', genre: 'Music', city: 'Chennai', status: 'active', thumbnail: '' },
        { id: 'st_fm_rainbow', name: 'FM Rainbow Chennai', freq: '101.4', streamUrl: 'https://air.pc.cdn.bitgravity.com/air/live/pbaudio022/playlist.m3u8', genre: 'Music', city: 'Chennai', status: 'active', thumbnail: '' },
        { id: 'st_ilayaraja', name: 'Ilayaraja Radio', freq: 'Online', streamUrl: 'https://server.geetradio.com:8100/radio.mp3', genre: 'Music', city: 'India', status: 'active', thumbnail: '' },
        { id: 'st_ar_rahman', name: 'AR Rahman Radio', freq: 'Online', streamUrl: 'https://stream.zeno.fm/ihpr0rqzoxquv', genre: 'Music', city: 'India', status: 'active', thumbnail: '' },
        { id: 'st_radio_tamizha', name: 'Radio Tamizha', freq: 'Online', streamUrl: 'https://c22.radioboss.fm:8832/stream', genre: 'Music', city: 'India', status: 'active', thumbnail: '' },
        { id: 'st_tamil_ai_fm', name: 'Tamil AI FM', freq: 'Online', streamUrl: 'https://servidor23-4.brlogic.com:7072/live?source=website', genre: 'Music', city: 'Malaysia', status: 'active', thumbnail: '' }
      ];
    }

    // Conditional GET: the content sync polls this manifest on a timer, so let
    // unchanged content answer 304 instead of re-sending the whole document.
    // A manifest that just received the default FM seed always answers 200 so
    // that first-time visitors still receive the seeded stations.
    const seeded = Array.isArray(stations) && stations.length === 0;
    const etag = '"' + String(manifest.updatedAt || '') + (seeded ? ':seeded' : '') + '"';
    const inm = String((request && request.headers && request.headers.get('if-none-match')) || '')
      .replace(/^W\//, '')
      .replace(/"/g, '');
    if (inm && !seeded && manifest.updatedAt && inm === String(manifest.updatedAt)) {
      return new Response(null, {
        status: 304,
        headers: { ETag: etag, 'Cache-Control': 'no-cache, no-store, must-revalidate' },
      });
    }

    return new Response(JSON.stringify(manifest), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache', 'Expires': '0', 'CDN-Cache-Control': 'no-store', 'Surrogate-Control': 'no-cache', ETag: etag },
    });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleManifestPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    const payload = await request.json();
    await env.MEDIA_BUCKET.put('content-manifest.json', JSON.stringify(payload, null, 2), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
    return json({ success: true, updatedAt: payload?.updatedAt });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// --- Deploy verification endpoint ---
// Returns the current build version + content version so the Builder
// can confirm a deployment succeeded.

async function handleDeployVerifyGet(env) {
  let contentVersion = null;
  let songCount = 0;
  let stationCount = 0;
  try {
    if (env.MEDIA_BUCKET) {
      const obj = await env.MEDIA_BUCKET.get('content-manifest.json');
      if (obj) {
        const manifest = JSON.parse(await obj.text());
        contentVersion = manifest.updatedAt || null;
        songCount = Array.isArray(manifest.data?.songs) ? manifest.data.songs.length : 0;
        stationCount = Array.isArray(manifest.data?.stations) ? manifest.data.stations.length : 0;
      }
    }
  } catch (_) { /* ignore */ }

  return new Response(JSON.stringify({
    ok: true,
    appVersion: DEPLOY_TIME,
    contentVersion,
    songCount,
    stationCount,
    verifiedAt: new Date().toISOString(),
  }), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'CDN-Cache-Control': 'no-store',
      'Surrogate-Control': 'no-cache',
      ...corsHeaders(),
    },
  });
}

// Legacy staging/publish endpoints — backward-compatible stubs.
// All saves go directly to production via POST /api/manifest.

function handlePublishPost() {
  return json({ success: true, message: 'Direct deploy only — use POST /api/manifest.' });
}

function handlePublishStatus() {
  return json({ hasPublished: true, publishedAt: new Date().toISOString(), hasStaging: false, stagingSavedAt: null });
}

function handleStagingDiff() {
  return json({ hasChanges: false, changeCount: 0, changes: [], publishedAt: null, stagingSavedAt: null });
}

function handleStagingGet() {
  return json({ hasStaging: false, staging: null });
}

function handleStagingPost() {
  return json({ success: true, message: 'Direct deploy only — use POST /api/manifest instead.' });
}

function handleStagingDelete() {
  return json({ success: true });
}

// --- Version Snapshots ---

async function handleVersionsGet(env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    // List all version snapshots under the versions/ prefix
    const listed = await env.MEDIA_BUCKET.list({ prefix: 'versions/', limit: 100 });
    const versions = [];
    for (const obj of (listed.objects || [])) {
      try {
        const data = JSON.parse(await (await env.MEDIA_BUCKET.get(obj.key)).text());
        versions.push({
          id: obj.key.replace('versions/', '').replace('.json', ''),
          label: data.label || obj.key,
          savedBy: data.savedBy || 'Admin',
          savedAt: data.savedAt || obj.uploaded,
          sectionCount: data.data ? Object.keys(data.data).length : 0,
        });
      } catch (_) { /* skip corrupt entries */ }
    }
    // Sort newest first
    versions.sort((a, b) => new Date(b.savedAt) - new Date(a.savedAt));
    return json({ versions });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleVersionsPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    const body = await request.json();
    const id = 'snap-' + Date.now();
    const snapshot = {
      label: body.label || 'Snapshot',
      savedBy: body.savedBy || 'Admin',
      savedAt: new Date().toISOString(),
      data: body.data || {},
      globalSettings: body.globalSettings || {},
    };
    await env.MEDIA_BUCKET.put('versions/' + id + '.json', JSON.stringify(snapshot, null, 2), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
    // Keep only last 30 versions
    const listed = await env.MEDIA_BUCKET.list({ prefix: 'versions/', limit: 100 });
    if (listed.objects && listed.objects.length > 30) {
      const sorted = listed.objects.sort((a, b) => new Date(a.uploaded) - new Date(b.uploaded));
      for (let i = 0; i < sorted.length - 30; i++) {
        await env.MEDIA_BUCKET.delete(sorted[i].key);
      }
    }
    return json({ success: true, id, savedAt: snapshot.savedAt });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleVersionSnapshotGet(versionId, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    const obj = await env.MEDIA_BUCKET.get('versions/' + versionId + '.json');
    if (!obj) return json({ error: 'Version not found' }, 404);
    const data = JSON.parse(await obj.text());
    return json({ version: { id: versionId, ...data } });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleVersionSnapshotRevert(versionId, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    const obj = await env.MEDIA_BUCKET.get('versions/' + versionId + '.json');
    if (!obj) return json({ error: 'Version not found' }, 404);
    const snapshot = JSON.parse(await obj.text());
    // Apply reverted data to staging so Admin can review before publishing
    const stagingPayload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      data: snapshot.data || {},
      _stagingMeta: { savedAt: new Date().toISOString(), savedBy: 'revert', source: 'revert-to-version:' + versionId },
    };
    await env.MEDIA_BUCKET.put('staging-manifest.json', JSON.stringify(stagingPayload, null, 2), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
    // Also restore global settings to staging if included in snapshot
    if (snapshot.globalSettings) {
      const gsPayload = { settings: snapshot.globalSettings, savedAt: new Date().toISOString(), savedBy: 'revert', source: 'revert-to-version:' + versionId };
      await env.MEDIA_BUCKET.put('global-settings-staging.json', JSON.stringify(gsPayload, null, 2), {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
      });
    }
    return json({ success: true, data: snapshot.data, globalSettings: snapshot.globalSettings || {} });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleVersionSnapshotDelete(versionId, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    await env.MEDIA_BUCKET.delete('versions/' + versionId + '.json');
    return json({ success: true });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// --- Admin Overrides (CSS Editor) ---

async function handleAdminOverridesGet(env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    // Check staging first, then production
    const stagingObj = await env.MEDIA_BUCKET.get('admin-overrides-staging.json');
    if (stagingObj) {
      const data = JSON.parse(await stagingObj.text());
      return json({ source: 'staging', overrides: data.overrides || data, published: false });
    }
    const pubObj = await env.MEDIA_BUCKET.get('admin-overrides.json');
    if (pubObj) {
      const data = JSON.parse(await pubObj.text());
      return json({ source: 'published', overrides: data.overrides || data, published: true });
    }
    return json({ source: 'none', overrides: { sections: {}, order: [], hidden: {} }, published: false });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleAdminOverridesPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    const body = await request.json();
    const action = body.action || 'save-direct';

    if (action === 'save-direct' || action === 'save-staging') {
      // DIRECT DEPLOY: Save directly to production manifest
      const payload = { overrides: body.overrides, savedAt: new Date().toISOString(), savedBy: body.admin || 'Admin' };
      await env.MEDIA_BUCKET.put('admin-overrides.json', JSON.stringify(payload, null, 2), {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
      });
      return json({ success: true, savedAt: payload.savedAt, published: true });
    }

    if (action === 'publish') {
      // In direct deploy model, save and publish are the same
      const payload = { overrides: body.overrides, savedAt: new Date().toISOString(), savedBy: body.admin || 'Admin' };
      await env.MEDIA_BUCKET.put('admin-overrides.json', JSON.stringify(payload, null, 2), {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
      });
      return json({ success: true, publishedAt: payload.savedAt });
    }

    if (action === 'discard') {
      // No staging to discard in direct deploy model
      return json({ success: true });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// --- Global Settings (Site-wide CSS Variables) ---

async function handleGlobalSettingsGet(env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    const empty = { settings: { colors: {}, fonts: {}, spacing: {}, borderRadius: {} } };
    // Try staging first, then production
    const staging = await env.MEDIA_BUCKET.get('global-settings-staging.json');
    if (staging) {
      const data = JSON.parse(await staging.text());
      return json({ settings: data.settings || data, source: 'staging' });
    }
    const prod = await env.MEDIA_BUCKET.get('global-settings.json');
    if (!prod) return json(empty);
    const data = JSON.parse(await prod.text());
    return json({ settings: data.settings || data, source: 'production' });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleGlobalSettingsPost(request, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    const body = await request.json();
    const payload = { settings: body.settings, savedAt: new Date().toISOString(), savedBy: body.admin || 'Admin' };
    // Always save to staging
    await env.MEDIA_BUCKET.put('global-settings-staging.json', JSON.stringify(payload, null, 2), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
    });
    // If publish=true, also write to production (global-settings.json)
    if (body.publish) {
      await env.MEDIA_BUCKET.put('global-settings.json', JSON.stringify(payload, null, 2), {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-cache' },
      });
    }
    return json({ success: true, savedAt: payload.savedAt, published: !!body.publish });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleMediaGet(url, request, env) {
  const key = decodeURIComponent(url.pathname.replace('/api/media/', ''));
  if (!key) return new Response('Missing key', { status: 400 });
  if (key === OWN_STORAGE_CONFIG_KEY) return new Response('Not found', { status: 404 });
  try {
    if (!env.MEDIA_BUCKET) return new Response('R2 not configured', { status: 500 });

    // Parse a single Range header (e.g. "bytes=0-1023", "bytes=1024-",
    // "bytes=-512"). Audio players rely on 206 Partial Content responses for
    // seeking and reliable streaming on iOS/Safari.
    let range = null;
    const rangeHeader = request.headers.get('range');
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (match && (match[1] !== '' || match[2] !== '')) {
        range = { start: match[1] === '' ? null : parseInt(match[1], 10), end: match[2] === '' ? null : parseInt(match[2], 10) };
      }
    }
    const inm = request.headers.get('if-none-match');
    const ifRange = request.headers.get('if-range');

    const dot = key.lastIndexOf('.');
    const ext = dot > -1 ? key.slice(dot + 1).toLowerCase() : '';

    // Guest listening limit (server-enforced): blocked guests cannot stream
    // audio at all. Members (X-User-Id present) are never blocked; images and
    // manifests are unaffected. Identity: X-Guest-Id header or ?vid= param.
    const AUDIO_EXTS = ['mp3', 'wav', 'ogg', 'oga', 'aac', 'm4a', 'flac', 'opus', 'webm', 'm3u8', 'ts'];
    if (AUDIO_EXTS.includes(ext)) {
      const memberId = request.headers.get('x-user-id');
      const mediaToken = url.searchParams.get('t') || '';
      // Signed-token exemption: a valid short-lived token always passes
      // (issued via POST /api/media/token). Browsers/members never need one.
      const hasValidToken = mediaToken && await verifyMediaToken(env, key, mediaToken);
      if (!memberId && !hasValidToken) {
        const guestVid = request.headers.get('x-guest-id') || url.searchParams.get('vid') || '';
        if (guestVid && await isGuestBlocked(env, guestVid)) {
          return json({ error: 'login_required', blocked: true, message: 'Please sign in to continue listening.' }, 403);
        }
        // Flagged automation (scraper tools / self-declared AI crawlers /
        // unknown bots) must present a signed token for audio — bulk
        // scraping without one is refused here. Browsers are never flagged.
        const cls = classifyRequest(request);
        if (cls.botClass === 'scraper-tool' || cls.botClass === 'ai-crawler-claimed' || cls.botClass === 'unknown-automated') {
          return json({ error: 'forbidden', message: 'Signed streaming token required.' }, 403);
        }
      }
    }

    // The first request for a track is either unconditional or "bytes=0-"
    // (the whole object). Both are answered by ONE R2 read: the size and the
    // validators ride along with the body, which removes a round trip from in
    // front of the first audio byte. Anything else still needs head() first so
    // the total length is known before a ranged read can be issued.
    const singleRead = !inm && (!range || (range.start === 0 && range.end === null));

    let meta = null;
    let body = null;
    if (singleRead) {
      const obj = await env.MEDIA_BUCKET.get(key);
      if (!obj) return new Response('Not found', { status: 404 });
      meta = obj;
      body = obj.body;
    } else {
      meta = await env.MEDIA_BUCKET.head(key);
      if (!meta) return new Response('Not found', { status: 404 });
    }
    const total = Number(meta.size) || 0;

    const headers = new Headers();
    meta.writeHttpMetadata(headers);
    // Ensure correct Content-Type for images/audio even if metadata is missing
    if (!headers.get('Content-Type') || headers.get('Content-Type') === 'application/octet-stream') {
      const mimeMap = {
        'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 'png': 'image/png',
        'gif': 'image/gif', 'webp': 'image/webp', 'svg': 'image/svg+xml',
        'avif': 'image/avif', 'ico': 'image/x-icon', 'bmp': 'image/bmp',
        'mp3': 'audio/mpeg', 'wav': 'audio/wav', 'ogg': 'audio/ogg',
        'oga': 'audio/ogg', 'aac': 'audio/aac', 'm4a': 'audio/mp4',
        'flac': 'audio/flac', 'opus': 'audio/opus', 'webm': 'audio/webm',
      };
      if (mimeMap[ext]) headers.set('Content-Type', mimeMap[ext]);
    }
    headers.set('Accept-Ranges', 'bytes');
    // R2 keys are content-addressed in practice (uploads are timestamped), so
    // covers and audio can be cached by the browser and the CDN. Without this
    // every page load re-downloaded every thumbnail from R2.
    const isImage = CACHE_EXT_IMAGE.has(ext);
    const isAudio = CACHE_EXT_AUDIO.has(ext);
    const etag = meta.httpEtag || (meta.etag ? `"${meta.etag}"` : '');
    if (etag) headers.set('ETag', etag);
    if (isImage || isAudio) {
      // Images stay publicly cacheable; audio is NEVER CDN-cached publicly
      // so signed-token/block enforcement at this origin always applies.
      // Browsers still cache audio privately for seek/replay.
      headers.set('Cache-Control', isImage
        ? 'public, max-age=86400, stale-while-revalidate=604800'
        : 'private, max-age=3600, stale-while-revalidate=86400');
      headers.set('CDN-Cache-Control', isImage ? 'public, max-age=86400' : 'private, no-store');
    } else {
      // Anything else under /api/media/ (manifests, JSON side-cars) is mutable.
      headers.set('Cache-Control', 'no-cache, must-revalidate');
      headers.set('CDN-Cache-Control', 'no-cache');
    }
    headers.set('Access-Control-Allow-Origin', '*');

    // Conditional GET: covers are immutable per key, so a matching
    // If-None-Match answers 304 without reading a single byte out of R2.
    // Only reachable on the head() path (singleRead requires !inm), so a
    // body was never fetched just to throw it away.
    if (etag && inm && inm.split(',').some(t => t.trim() === etag || t.trim() === '*')) {
      const conditional = new Headers(headers);
      conditional.delete('Content-Length');
      return new Response(null, { status: 304, headers: conditional });
    }

    // RFC 7233 s3.2: a Range may only be honoured when If-Range (if present)
    // still matches the current validator. A stale one must fall back to the
    // whole object, otherwise the player splices bytes from two different
    // versions of the file together.
    if (range && ifRange && ifRange !== '*' && ifRange !== etag) range = null;

    if (singleRead && range) {
      // "bytes=0-" asked for exactly the object we already hold.
      if (total === 0) {
        headers.set('Content-Range', 'bytes */0');
        return new Response(null, { status: 416, headers });
      }
      headers.set('Content-Range', `bytes 0-${total - 1}/${total}`);
      headers.set('Content-Length', String(total));
      return new Response(body, { status: 206, headers });
    }

    if (!range) {
      if (!body) {
        const obj = await env.MEDIA_BUCKET.get(key);
        if (!obj) return new Response('Not found', { status: 404 });
        body = obj.body;
      }
      headers.set('Content-Length', String(total));
      return new Response(body, { status: 200, headers });
    }

    let start = range.start;
    let end = range.end;
    if (start === null && end === null) {
      // Empty "bytes=-" is invalid; treat as full body.
      if (!body) {
        const obj = await env.MEDIA_BUCKET.get(key);
        if (!obj) return new Response('Not found', { status: 404 });
        body = obj.body;
      }
      headers.set('Content-Length', String(total));
      return new Response(body, { status: 200, headers });
    }
    if (start === null) {
      // Suffix range: last `end` bytes.
      if (end <= 0) {
        headers.set('Content-Range', `bytes */${total}`);
        return new Response(null, { status: 416, headers });
      }
      start = Math.max(total - end, 0);
      end = total - 1;
    } else if (end === null) {
      end = total - 1;
    }
    if (start < 0 || start >= total || start > end) {
      headers.set('Content-Range', `bytes */${total}`);
      return new Response(null, { status: 416, headers });
    }
    if (end >= total) end = total - 1;
    if (start > end) {
      headers.set('Content-Range', `bytes */${total}`);
      return new Response(null, { status: 416, headers });
    }

    const obj = await env.MEDIA_BUCKET.get(key, { range: { offset: start, length: end - start + 1 } });
    if (!obj) return new Response('Not found', { status: 404 });
    headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
    headers.set('Content-Length', String(end - start + 1));
    return new Response(obj.body, { status: 206, headers });
  } catch (e) {
    return new Response('Error: ' + e.message, { status: 500 });
  }
}

/**
 * GET /api/media/list?prefix=audio/&limit=1000&cursor=...
 * Lists objects stored in the R2 bucket so the Builder/Admin can discover
 * previously uploaded media (songs, album art) that may not yet be tracked
 * in the content manifest. Paginated with R2 cursors.
 */
async function handleMediaList(url, env) {
  try {
    if (!env.MEDIA_BUCKET) return json({ error: 'R2 not configured' }, 500);
    const prefix = url.searchParams.get('prefix') || '';
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '1000', 10) || 1000, 1000);
    const cursor = url.searchParams.get('cursor') || undefined;
    const listed = await env.MEDIA_BUCKET.list({ prefix, limit, cursor });
    const objects = (listed.objects || []).filter(obj => obj.key !== OWN_STORAGE_CONFIG_KEY).map((obj) => ({
      key: obj.key,
      size: obj.size,
      uploaded: obj.uploaded ? obj.uploaded.toISOString() : null,
      etag: obj.etag || null,
      contentType: obj.httpMetadata ? obj.httpMetadata.contentType || null : null,
    }));
    return json({
      prefix,
      objects,
      truncated: !!listed.truncated,
      cursor: listed.truncated ? listed.cursor : null,
    });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleVersionGet(env) {
  let contentVersion = null;
  try {
    if (env.MEDIA_BUCKET) {
      const obj = await env.MEDIA_BUCKET.get('content-manifest.json');
      if (obj) {
        const manifest = JSON.parse(await obj.text());
        contentVersion = manifest.updatedAt || null;
      }
    }
  } catch (_) { /* ignore */ }

  return new Response(JSON.stringify({
    appVersion: DEPLOY_TIME,
    contentVersion,
  }), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'CDN-Cache-Control': 'no-store',
      'Surrogate-Control': 'no-cache',
      ...corsHeaders(),
    },
  });
}

async function handleSW(env) {
  try {
    const swReq = new Request(new URL('/sw.js', 'https://placeholder').toString());
    const resp = await env.ASSETS.fetch(swReq);
    if (!resp.ok) return resp;
    let body = await resp.text();
    body = body.replace('__BUILD_VERSION__', DEPLOY_TIME);
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Service-Worker-Allowed': '/',
      },
    });
  } catch (e) {
    return new Response('SW load error', { status: 500 });
  }
}

// GET /manifest.webmanifest
// Serves the PWA manifest dynamically so installed-app branding ALWAYS follows
// the centralized logo/title configured in the Builder Site Settings. When no
// logo is configured, the static default icons are used.
async function handleManifestWebmanifest(env) {
  try {
    let name = 'Tamil AI Stream - AI-Powered Tamil Radio';
    let shortName = 'Tamil AI Stream';
    let themeColor = '#000000';
    let logo = null;

    if (env && env.MEDIA_BUCKET) {
      try {
        const obj = await env.MEDIA_BUCKET.get('content-manifest.json');
        if (obj) {
          const manifest = JSON.parse(await obj.text());
          const site = manifest.data && manifest.data.siteSettings;
          if (site) {
            if (site.title) name = site.title;
            if (site.ogTitle) shortName = site.ogTitle;
            if (site.themeColor) themeColor = site.themeColor;
            logo = site.logo || site.favicon || null;
          }
        }
      } catch (_) { /* fall back to static manifest */ }
    }

    let manifest = null;
    try {
      const staticReq = new Request(new URL('/manifest.webmanifest', 'https://placeholder').toString());
      const resp = await env.ASSETS.fetch(staticReq);
      if (resp.ok) manifest = JSON.parse(await resp.text());
    } catch (_) { /* ignore */ }

    if (!manifest) {
      manifest = {
        name: name,
        short_name: shortName,
        start_url: '/',
        scope: '/',
        display: 'standalone',
        display_override: ['standalone'],
        background_color: '#060e1a',
        theme_color: themeColor,
        orientation: 'portrait-primary',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      };
    } else {
      manifest.name = name;
      manifest.short_name = shortName;
      manifest.theme_color = themeColor;
      manifest.background_color = manifest.background_color || '#060e1a';
      if (logo) {
        // Builder logo as primary icon (sizes: 'any' for maximum browser support)
        // Keep static fallback icons so browsers needing specific sizes still work
        var builderIcons = [
          { src: logo, sizes: 'any', type: 'image/png', purpose: 'any' },
          { src: logo, sizes: 'any', type: 'image/png', purpose: 'maskable' },
        ];
        // Preserve existing static icons as fallbacks (skip duplicates of the logo)
        var existingIcons = (manifest.icons || []).filter(function(icon) {
          return icon.src && icon.src !== logo;
        });
        manifest.icons = builderIcons.concat(existingIcons);
        if (manifest.shortcuts) {
          manifest.shortcuts.forEach(function(s) { if (s.icons) s.icons = [{ src: logo, sizes: 'any' }]; });
        }
      }
    }

    return new Response(JSON.stringify(manifest, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/manifest+json',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
}

