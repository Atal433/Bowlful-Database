'use strict';
/**
 * Email verification codes for customer sign-up (Bowlful website).
 *
 * The website's Register step calls two actions:
 *   sendverificationcode { email }  -> sends a 6-digit code to that email
 *   verifyemailcode { email, code } -> checks the code, marks the email verified
 *
 * Rules (agreed with Atal):
 * - A code is 6 digits, random, and expires after 10 minutes.
 * - At most 5 codes per email per hour, and at least 30 seconds between sends.
 * - At most 5 wrong tries per code; after that the code is void and a new
 *   one must be requested.
 * - The code is NEVER returned to the browser and NEVER logged. Only its
 *   SHA-256 hash is stored, so even a database leak does not reveal codes.
 * - Codes are compared with a constant-time compare.
 * - Sending uses Resend (free tier, plain HTTPS API, no new npm package —
 *   Node's built-in fetch). The key lives in the host environment only
 *   (RESEND_API_KEY). Without it, sending fails with a clear message.
 * - A verified email is remembered for 24 hours in `verified_emails`, so
 *   the website can verify BEFORE the customer account exists (the code
 *   step runs before Register creates the account). When the account is
 *   created, customerregister picks that up and sets email_verified.
 */

const crypto = require('crypto');
const config = require('./config');
const db = require('./db');

// Lazy require avoids a load-time circle (actions.js requires this file).
function apiFail(message, status) {
  // eslint-disable-next-line global-require
  const { ApiError } = require('./actions');
  throw new ApiError(message, status || 400);
}

const CODE_TTL_MS = 10 * 60 * 1000; // a code works for 10 minutes
const MAX_SENDS_PER_HOUR = 5;
const MIN_SECONDS_BETWEEN_SENDS = 30;
const MAX_WRONG_TRIES = 5;
const VERIFIED_VALID_MS = 24 * 60 * 60 * 1000; // a verification lasts 24 hours

const RESEND_URL = 'https://api.resend.com/emails';
const RESEND_FROM = 'Bowlful <hello@bowlful.ca>';

function normalizeEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!email || email.length > 120 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    apiFail('Enter a valid email address', 400);
  }
  return email;
}

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest();
}

function codesMatch(inputCode, storedHashHex) {
  try {
    const a = hashCode(inputCode);
    const b = Buffer.from(String(storedHashHex || ''), 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (_) {
    return false;
  }
}

function emailBody(code) {
  return {
    text:
      `Your Bowlful verification code is ${code}.\n\n` +
      `It expires in 10 minutes. If you did not ask for this code, ignore this email.\n\n` +
      `Bowlful — Eat well. Live more.`,
    html:
      `<p style="font-family: sans-serif; font-size: 16px; color: #1E3629;">` +
      `Your Bowlful verification code is</p>` +
      `<p style="font-family: sans-serif; font-size: 32px; font-weight: bold; ` +
      `letter-spacing: 6px; color: #1E3629;">${code}</p>` +
      `<p style="font-family: sans-serif; font-size: 14px; color: #555;">` +
      `It expires in 10 minutes. If you did not ask for this code, ignore this email.</p>` +
      `<p style="font-family: sans-serif; font-size: 14px; color: #1E3629;">` +
      `Bowlful — Eat well. Live more.</p>`,
  };
}

async function sendViaResend(email, code) {
  const body = emailBody(code);
  let res;
  try {
    res = await fetch(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: [email],
        subject: 'Your Bowlful verification code',
        html: body.html,
        text: body.text,
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    apiFail('We could not send the email right now. Please try again.', 502);
  }
  if (!res.ok) {
    // Resend answers with a short message (e.g. "Domain is not verified").
    // That text is safe to show; the API key is never in it.
    let detail = '';
    try {
      const data = await res.json();
      if (data && typeof data.message === 'string') detail = data.message;
    } catch (_) {
      // ignore — fall back to the generic message below
    }
    apiFail(
      detail
        ? `We could not send the email: ${detail}`
        : 'We could not send the email. Please check the address and try again.',
      502
    );
  }
}

// POST /api/sendverificationcode { email }
// Public (no session): the code step runs before the account exists.
async function sendVerificationCode(args) {
  const email = normalizeEmail(args.email);
  if (!config.RESEND_API_KEY) {
    apiFail('Email sending is not set up yet. Ask Bowlful to add the email key in Render.', 503);
  }
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const sent = await db.query(
    'SELECT COUNT(*)::int AS n FROM email_verification_codes WHERE email=$1 AND created_at > $2',
    [email, hourAgo.toISOString()]
  );
  if (sent.rows[0].n >= MAX_SENDS_PER_HOUR) {
    apiFail('Too many codes sent to this email. Please try again in an hour.', 429);
  }
  const latest = await db.query(
    `SELECT created_at FROM email_verification_codes
     WHERE email=$1 ORDER BY created_at DESC LIMIT 1`,
    [email]
  );
  if (latest.rows[0]) {
    const gapMs = Date.now() - new Date(latest.rows[0].created_at).getTime();
    if (gapMs < MIN_SECONDS_BETWEEN_SENDS * 1000) {
      apiFail('Please wait a few seconds before asking for another code.', 429);
    }
  }
  const code = String(crypto.randomInt(100000, 1000000));
  const codeHash = hashCode(code).toString('hex');
  const expiresAt = new Date(Date.now() + CODE_TTL_MS);
  const inserted = await db.query(
    `INSERT INTO email_verification_codes (email, code_hash, attempts, expires_at)
     VALUES ($1,$2,0,$3) RETURNING id`,
    [email, codeHash, expiresAt.toISOString()]
  );
  try {
    await sendViaResend(email, code);
  } catch (e) {
    // The email did not go out: remove the code so the customer can retry
    // straight away instead of hitting the 30-second gap.
    await db.query('DELETE FROM email_verification_codes WHERE id=$1', [inserted.rows[0].id]);
    throw e;
  }
  // The code is NEVER in the response — it only exists in the email.
  return { sent: true };
}

// POST /api/verifyemailcode { email, code }
// Public (no session). On success the email is marked verified.
async function verifyEmailCode(args) {
  const email = normalizeEmail(args.email);
  const code = String(args.code || '').trim();
  if (!/^\d{6}$/.test(code)) {
    apiFail('Enter the 6-digit code from the email.', 400);
  }
  const found = await db.query(
    `SELECT * FROM email_verification_codes
     WHERE email=$1 AND used_at IS NULL
     ORDER BY created_at DESC LIMIT 1`,
    [email]
  );
  const row = found.rows[0];
  if (!row) {
    apiFail('No code was sent to this email, or it has already been used. Ask for a new code.', 400);
  }
  if (new Date(row.expires_at).getTime() < Date.now()) {
    // Void the expired code so it can never be tried again.
    await db.query('UPDATE email_verification_codes SET used_at=now() WHERE id=$1', [row.id]);
    apiFail('That code has expired. Ask for a new code.', 400);
  }
  if (!codesMatch(code, row.code_hash)) {
    const attempts = (row.attempts || 0) + 1;
    if (attempts >= MAX_WRONG_TRIES) {
      await db.query(
        'UPDATE email_verification_codes SET attempts=$1, used_at=now() WHERE id=$2',
        [attempts, row.id]
      );
      apiFail('Too many wrong tries. That code will not work any more — ask for a new one.', 400);
    }
    await db.query('UPDATE email_verification_codes SET attempts=$1 WHERE id=$2', [attempts, row.id]);
    apiFail(
      `That code is not right. You have ${MAX_WRONG_TRIES - attempts} ${MAX_WRONG_TRIES - attempts === 1 ? 'try' : 'tries'} left.`,
      400
    );
  }
  await db.query('UPDATE email_verification_codes SET used_at=now() WHERE id=$1', [row.id]);
  await db.query(
    `INSERT INTO verified_emails (email, verified_at) VALUES ($1, now())
     ON CONFLICT (email) DO UPDATE SET verified_at=now()`,
    [email]
  );
  // If the account already exists (verified after registering), mark it.
  await db.query(
    'UPDATE customers SET email_verified=TRUE WHERE lower(email)=lower($1)',
    [email]
  );
  return { verified: true };
}

// Was this email verified in the last 24 hours? Used by customerregister:
// the website verifies the code BEFORE the account exists, so the
// verification is remembered here and picked up when the account is created.
async function isEmailRecentlyVerified(email) {
  const res = await db.query(
    'SELECT verified_at FROM verified_emails WHERE email=$1',
    [String(email || '').trim().toLowerCase()]
  );
  if (!res.rows[0]) return false;
  return Date.now() - new Date(res.rows[0].verified_at).getTime() < VERIFIED_VALID_MS;
}

// After a customer is created (or claims an existing record), set
// email_verified when the email was verified in the last 24 hours.
async function applyRecentVerification(email) {
  if (await isEmailRecentlyVerified(email)) {
    await db.query(
      'UPDATE customers SET email_verified=TRUE WHERE lower(email)=lower($1)',
      [email]
    );
    return true;
  }
  return false;
}

module.exports = {
  sendVerificationCode,
  verifyEmailCode,
  isEmailRecentlyVerified,
  applyRecentVerification,
  // Exported for tests only (not part of the API):
  _internals: { hashCode, codesMatch, CODE_TTL_MS, VERIFIED_VALID_MS },
};
