'use strict';
/**
 * Passwords and sessions.
 *
 * Passwords are hashed with scrypt + a fresh random salt per password,
 * exactly like the original Database. Stored format:
 *   scrypt:<salt hex>:<derived key hex>
 *
 * Sessions are HMAC-signed tokens in an httpOnly cookie (bowlful_session).
 * Payload: { kind: 'staff' | 'customer', id, role?, exp }.
 * SESSION_SECRET comes from the host environment only. Without it the
 * server refuses to start in production; in local dev a throwaway
 * dev-only secret is used and the server logs a loud warning.
 */
const crypto = require('crypto');
const config = require('./config');

const SESSION_COOKIE = 'bowlful_session';
const SESSION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function getSecret() {
  if (config.SESSION_SECRET) return config.SESSION_SECRET;
  if (config.NODE_ENV === 'production') {
    throw new Error(
      'SESSION_SECRET is not set. Generate a long random string and set it ' +
        'in the host environment settings (never in code or chat).'
    );
  }
  // eslint-disable-next-line no-console
  console.warn(
    'WARNING: SESSION_SECRET is not set — using a throwaway dev-only secret. ' +
      'Do not use this outside local testing.'
  );
  return 'dev-only-insecure-secret-change-me';
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(password, salt, 64);
  return `scrypt:${salt}:${key.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const key = crypto.scryptSync(password, parts[1], 64);
    const expected = Buffer.from(parts[2], 'hex');
    return key.length === expected.length && crypto.timingSafeEqual(key, expected);
  } catch (_) {
    return false;
  }
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function signToken(payload) {
  const body = b64url(JSON.stringify({ ...payload, exp: Date.now() + SESSION_MAX_AGE_MS }));
  const sig = crypto.createHmac('sha256', getSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const expected = crypto.createHmac('sha256', getSecret()).update(body).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  const header = req.headers && req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// The website (bowlful.ca) calls this API (onrender.com) cross-site, so the
// session cookie MUST be SameSite=None; Secure. A SameSite=Lax cookie is
// stored by the browser but never sent back on cross-site fetch calls, so a
// customer who just registered could never load their account afterwards
// ("account created but we cannot load in"). Secure is forced always —
// never only when NODE_ENV is production — because the host may not set
// NODE_ENV at all, and browsers reject a SameSite=None cookie that is not
// Secure.
function sessionCookieHeader(token) {
  return (
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; ` +
    `Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}; SameSite=None; Secure`
  );
}

function clearSessionCookieHeader() {
  // Clearing must use the same flags as setting, or the browser will not
  // remove the cookie.
  return `${SESSION_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=None; Secure`;
}

function readSession(req) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  return verifyToken(token);
}

module.exports = {
  SESSION_COOKIE,
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  readSession,
  sessionCookieHeader,
  clearSessionCookieHeader,
};
