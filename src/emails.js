'use strict';
/**
 * Automated emails that actually send (Bowlful).
 *
 * Only TWO automations live here — nothing else sends email from this app:
 *   1. Welcome email — sent once, when someone signs up through Get Started
 *      (customerregister) AND their email was just verified. Once per email,
 *      never again.
 *   2. Friday meal-pick reminder — sent every Friday at 8:00 AM Pacific by
 *      GitHub Actions calling POST /api/friday-reminder, ONLY to customers
 *      with an active subscription who have not picked their meals yet
 *      (the fridayNoPickCustomers audience). A second run in the same week
 *      sends 0 emails.
 *
 * There is NO order confirmation email here — Atal said no to that one.
 * The staff Email centre (queuecampaign) still only queues; it does not
 * send. Do not wire it to this sender without asking Atal first.
 *
 * Sending uses Resend (free tier, plain HTTPS API, no new npm package —
 * Node's built-in fetch), exactly like the verification codes in
 * src/verify.js. The key lives in the host environment only
 * (RESEND_API_KEY). From: "Bowlful <hello@bowlful.ca>".
 *
 * Dedupe lives in the `email_send_log` table (see src/db.js): one row per
 * email sent, with a UNIQUE key on (kind, email, week_key). A welcome is
 * (kind='welcome', email, week_key=''); a Friday reminder is
 * (kind='friday_reminder', email, week_key=<Monday of that week>). The
 * send claims its log row FIRST with ON CONFLICT DO NOTHING, so even two
 * runs at the same moment cannot send twice.
 */

const config = require('./config');
const db = require('./db');

const RESEND_URL = 'https://api.resend.com/emails';
const RESEND_FROM = 'Bowlful <hello@bowlful.ca>';

// ---------------------------------------------------------------- helpers

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function firstNameOf(name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  return first;
}

// Monday (YYYY-MM-DD) of the current week, UTC. Mirrors the same helper
// in src/actions.js — keep the two in sync; the Friday dedupe week_key
// and the fridayNoPickCustomers audience both use this Monday.
function mondayOfThisWeek() {
  const now = new Date();
  const day = now.getUTCDay(); // 0 Sun .. 6 Sat
  const diff = (day + 6) % 7; // days since Monday
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diff));
  return monday.toISOString().slice(0, 10);
}

function textToHtml(text) {
  return (
    '<div style="font-family: sans-serif; font-size: 16px; line-height: 1.6; color: #1E3629;">' +
    escapeHtml(text).replace(/\n/g, '<br>') +
    '</div>'
  );
}

// Generic Resend send. Never throws — returns { ok: true } or
// { ok: false, error }. Callers decide what a failure means.
async function sendResendEmail({ to, subject, html, text }) {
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
        to: [to],
        subject,
        html,
        text,
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return { ok: false, error: 'Could not reach the email service' };
  }
  if (!res.ok) {
    let detail = '';
    try {
      const data = await res.json();
      if (data && typeof data.message === 'string') detail = data.message;
    } catch (_) {
      // ignore — fall back to the generic message below
    }
    return { ok: false, error: detail || 'Email service refused the send' };
  }
  return { ok: true };
}

// ------------------------------------------------------- 1. welcome email

const WELCOME_SUBJECT = 'Welcome to Bowlful — eat well, live more';

function welcomeBody(firstName) {
  const greeting = firstName ? `Hi ${firstName},` : 'Hi there,';
  const text =
    `${greeting}\n\n` +
    `Welcome to Bowlful — good food, without the work.\n\n` +
    `Your account is ready. Pick your meals for next week by Friday at 11:59 PM Pacific, and we will deliver them fresh, twice a week — Sunday for your Monday–Wednesday meals, Wednesday for Thursday–Friday.\n\n` +
    `No cooking, no cleanup. Just heat, eat, and get on with your day.\n\n` +
    `Questions? Email us at hello@bowlful.ca — we reply personally.\n\n` +
    `Eat well. Live more.\n\n` +
    `Bowlful Team`;
  return { text, html: textToHtml(text) };
}

// Send the welcome email once, to this email address. Safe to call again:
// a second call returns { sent: false, reason: 'already_sent' } and sends
// nothing. A failed send does NOT count as sent — its log row is removed
// so a later sign-up attempt can still send it.
async function sendWelcomeEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) {
    return { sent: false, reason: 'bad_email' };
  }
  if (!config.RESEND_API_KEY) {
    return { sent: false, reason: 'not_configured' };
  }
  // Guard 1 — check the log first: a 'sent' row means this email already
  // got its welcome; a fresh 'sending' row means one is in flight right
  // now. A stale 'sending' row (over 10 minutes old) means a crashed send,
  // so clear it and carry on.
  const already = await db.query(
    `SELECT id, status, created_at FROM email_send_log
     WHERE kind='welcome' AND email=$1 AND week_key='' LIMIT 1`,
    [clean]
  );
  if (already.rows[0]) {
    const row = already.rows[0];
    if (row.status === 'sent') return { sent: false, reason: 'already_sent' };
    const ageMs = Date.now() - new Date(row.created_at).getTime();
    if (ageMs < 10 * 60 * 1000) return { sent: false, reason: 'already_sent' };
    await db.query('DELETE FROM email_send_log WHERE id=$1', [row.id]);
  }
  // Guard 2 — claim the (welcome, email) row. 0 rows back = another send
  // claimed it at the same moment — stop here. (On real Postgres the
  // unique index makes this atomic; the SELECT above is the backstop
  // everywhere else.)
  const claimed = await db.query(
    `INSERT INTO email_send_log (kind, email, week_key, status)
     VALUES ('welcome', $1, '', 'sending')
     ON CONFLICT (kind, email, week_key) DO NOTHING RETURNING id`,
    [clean]
  );
  if (claimed.rows.length === 0) return { sent: false, reason: 'already_sent' };
  const logId = claimed.rows[0].id;
  // Friendly greeting when the account already exists (it usually does not
  // yet — verification runs before Register creates the account).
  let firstName = '';
  try {
    const found = await db.query('SELECT name FROM customers WHERE lower(email)=lower($1)', [clean]);
    if (found.rows[0] && found.rows[0].name) firstName = firstNameOf(found.rows[0].name);
  } catch (_) {
    // greeting stays generic
  }
  const body = welcomeBody(firstName);
  const result = await sendResendEmail({
    to: clean,
    subject: WELCOME_SUBJECT,
    html: body.html,
    text: body.text,
  });
  if (result.ok) {
    await db.query('UPDATE email_send_log SET status=$1 WHERE id=$2', ['sent', logId]);
    return { sent: true };
  }
  // Failed: remove the claim so a later attempt is not blocked forever.
  await db.query('DELETE FROM email_send_log WHERE id=$1', [logId]);
  return { sent: false, reason: result.error || 'send_failed' };
}

// ------------------------------------------- 2. Friday meal-pick reminder

// Built-in copy of the Friday template (data/automations.js seed). Used
// only when the email_automations row is missing; the dashboard version
// wins whenever it exists, so staff edits in the Email centre apply.
const FRIDAY_SUBJECT_FALLBACK = 'Pick your meals by Friday, 11:59 PM';
const FRIDAY_BODY_FALLBACK =
  'Hi {{firstName}},\n\n' +
  'A quick reminder: pick your meals for next week by Friday at 11:59 PM Pacific.\n\n' +
  'Sign in to your account, choose your meals for Monday to Friday, and we will take care of the rest. If you miss the deadline, we will choose for you based on what you have ordered before — but your own picks are always better.\n\n' +
  'Sunday delivery covers your Monday–Wednesday meals. Wednesday delivery covers your Thursday–Friday meals.\n\n' +
  'Questions? Email us at hello@bowlful.ca — we reply personally.\n\n' +
  'Eat well. Live more.\n\n' +
  'Bowlful Team';

async function loadFridayTemplate() {
  try {
    const res = await db.query(
      "SELECT subject_template, body_template, is_active FROM email_automations WHERE key='friday_meal_reminder' LIMIT 1"
    );
    if (res.rows[0]) return res.rows[0];
  } catch (_) {
    // fall through to the built-in copy below
  }
  return null;
}

// Send the Friday reminder to the no-picks audience only. Returns a small
// summary: { sent, failed, skipped, weekKey }. Throws when email sending
// is not configured, so the GitHub Actions run goes red and someone notices.
async function sendFridayReminder() {
  if (!config.RESEND_API_KEY) {
    throw new Error('Email sending is not set up yet (RESEND_API_KEY is missing in Render)');
  }
  // Lazy require avoids a load-time circle (actions.js requires this file).
  // eslint-disable-next-line global-require
  const { fridayNoPickCustomers } = require('./actions');
  const weekKey = mondayOfThisWeek();
  const audience = await fridayNoPickCustomers();
  const template = await loadFridayTemplate();
  if (template && template.is_active === false) {
    return { sent: 0, failed: 0, skipped: audience.length, weekKey, automationDisabled: true };
  }
  const subject = (template && template.subject_template) || FRIDAY_SUBJECT_FALLBACK;
  const bodyTemplate = (template && template.body_template) || FRIDAY_BODY_FALLBACK;
  // One campaign row so staff can see this run in the Email centre.
  // Visibility only — if it fails, the sends still go ahead.
  let campaignId = null;
  try {
    const camp = await db.query(
      `INSERT INTO email_campaigns (subject, body, audience, automation_key, promotion_id, status)
       VALUES ($1, $2, 'friday_no_picks', 'friday_meal_reminder', NULL, 'sent') RETURNING id`,
      [subject, bodyTemplate]
    );
    campaignId = camp.rows[0].id;
  } catch (_) {
    // ignore — outbox visibility is a bonus, not required
  }
  let sent = 0;
  let failed = 0;
  let skipped = 0;
  for (const c of audience) {
    const email = String(c.email || '').trim().toLowerCase();
    if (!email) {
      skipped += 1;
      continue;
    }
    // Guard 1 — check the log first (same two-layer guard as the welcome:
    // 'sent' or a fresh 'sending' row means skip; a stale 'sending' row
    // over 10 minutes old is cleared so a retry can go through).
    const already = await db.query(
      `SELECT id, status, created_at FROM email_send_log
       WHERE kind='friday_reminder' AND email=$1 AND week_key=$2 LIMIT 1`,
      [email, weekKey]
    );
    if (already.rows[0]) {
      const row = already.rows[0];
      if (row.status === 'sent') {
        skipped += 1;
        continue;
      }
      const ageMs = Date.now() - new Date(row.created_at).getTime();
      if (ageMs < 10 * 60 * 1000) {
        skipped += 1;
        continue;
      }
      await db.query('DELETE FROM email_send_log WHERE id=$1', [row.id]);
    }
    // Guard 2 — claim this week's (friday_reminder, email) row. 0 rows
    // back = another run claimed it at the same moment — skip them.
    const claimed = await db.query(
      `INSERT INTO email_send_log (kind, email, week_key, status)
       VALUES ('friday_reminder', $1, $2, 'sending')
       ON CONFLICT (kind, email, week_key) DO NOTHING RETURNING id`,
      [email, weekKey]
    );
    if (claimed.rows.length === 0) {
      skipped += 1;
      continue;
    }
    const logId = claimed.rows[0].id;
    const firstName = firstNameOf(c.name || '');
    const text = bodyTemplate.split('{{firstName}}').join(firstName || 'there');
    const result = await sendResendEmail({
      to: email,
      subject,
      html: textToHtml(text),
      text,
    });
    if (result.ok) {
      await db.query('UPDATE email_send_log SET status=$1 WHERE id=$2', ['sent', logId]);
      if (campaignId) {
        await db.query(
          "INSERT INTO email_outbox (campaign_id, customer_id, email, status) VALUES ($1, $2, $3, 'sent')",
          [campaignId, c.id, email]
        ).catch(() => {});
      }
      sent += 1;
    } else {
      // Failed: remove the claim so a re-run this week retries this person.
      await db.query('DELETE FROM email_send_log WHERE id=$1', [logId]);
      // eslint-disable-next-line no-console
      console.error(`Friday reminder failed for ${email}: ${result.error}`);
      failed += 1;
    }
  }
  return { sent, failed, skipped, weekKey };
}

module.exports = { sendWelcomeEmail, sendFridayReminder, sendResendEmail };
