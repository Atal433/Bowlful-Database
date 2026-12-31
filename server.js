'use strict';
/**
 * Bowlful Database â€” standalone back office server.
 *
 * Serves the staff dashboard (public/) and the API at POST /api/<action>.
 * Public read helpers for the future website wiring live under /api/public/*.
 *
 * Environment (set in the host, never in code):
 *   DATABASE_URL    Neon pooled Postgres connection string (required, prod)
 *   SESSION_SECRET  long random string for session tokens (required, prod)
 *   NODE_ENV        production | development
 *   PORT            set by Render; defaults to 3000
 *   CORS_ORIGINS    comma-separated origins allowed to call the API
 *   APP_BASE_URL    this service's own public URL
 *   FRIDAY_CRON_SECRET  shared secret for the Friday reminder cron
 *                     (same value in Render env vars and as a GitHub
 *                     repo secret); without it /api/friday-reminder 503s
 *
 * Local test: USE_PG_MEM=1 runs against an in-memory Postgres emulator
 * instead of a real database. Never used in production.
 */
const path = require('path');
const express = require('express');
const config = require('./src/config');
const db = require('./src/db');
const auth = require('./src/auth');
const { ACTIONS, PUBLIC_ACTIONS, ApiError, recordStripePayment } = require('./src/actions');
const { getStripe } = require('./src/stripe');
const { sendFridayReminder } = require('./src/emails');
const { runAutoBilling } = require('./src/billing');

const app = express();
app.disable('x-powered-by');
const jsonParser = express.json({ limit: '15mb' });
// The Stripe webhook needs its raw body to verify the signature, so the
// JSON parser must not consume it first.
app.use((req, res, next) => {
  if (req.path === '/api/stripe-webhook') return next();
  return jsonParser(req, res, next);
});

// CORS â€” only the allowed origins, with credentials (session cookie).
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && config.CORS_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

// Stripe webhook — verifies the Stripe signature with the webhook secret
// from the environment. Registered before the JSON body parser runs and
// before /api/:action, so the raw body survives for signature verification
// and the route is not swallowed by the catch-all action route.
app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const stripe = getStripe();
  const secret = config.STRIPE_WEBHOOK_SECRET;
  if (!stripe || !secret) {
    // eslint-disable-next-line no-console
    console.error('Stripe webhook is not configured (missing key or secret)');
    return res.status(400).json({ ok: false, error: 'Stripe webhook is not configured' });
  }
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      secret
    );
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('Stripe webhook signature check failed:', e.message);
    return res.status(400).json({ ok: false, error: 'Invalid webhook signature' });
  }
  try {
    if (event.type === 'payment_intent.succeeded') {
      const intent = event.data.object;
      const meta = intent.metadata || {};
      const orderId = Number(meta.orderId);
      const customerId = Number(meta.customerId);
      if (orderId && customerId) {
        // The card fingerprint lives on the charge inside the intent.
        // It may be absent (older payloads); recordStripePayment copes
        // with null, and confirmpayment can fill it in from its own lookup.
        let cardFingerprint = null;
        const charge =
          intent.charges && intent.charges.data && intent.charges.data[0];
        if (charge && charge.payment_method_details && charge.payment_method_details.card) {
          cardFingerprint = charge.payment_method_details.card.fingerprint || null;
        }
        await recordStripePayment({
          paymentIntentId: intent.id,
          orderId,
          customerId,
          amountCents: intent.amount,
          subtotalCents: meta.subtotalCents ? Number(meta.subtotalCents) : null,
          taxCents: meta.taxCents ? Number(meta.taxCents) : null,
          taxCalculationId: meta.taxCalculationId || null,
          cardFingerprint,
          stripeCustomerId:
            typeof intent.customer === 'string' ? intent.customer : null,
          stripePaymentMethodId:
            typeof intent.payment_method === 'string'
              ? intent.payment_method
              : null,
        });
      }
    }
    // payment_intent.payment_failed and anything else: nothing is saved as
    // paid. Stripe retries failed webhook deliveries on its own.
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('Stripe webhook handling failed:', e);
    return res.status(500).json({ ok: false, error: 'Webhook handling failed' });
  }
  return res.json({ received: true });
});

app.get('/health', (req, res) => res.json({ ok: true }));

// Public read helpers for the future website wiring (no auth; active
// dishes and published content blocks only).
app.get('/api/public/menu', async (req, res, next) => {
  try {
    const result = await db.query(
      `SELECT id, name, kind, dish_type, week_number, calories, protein_g, carbs_g, fat_g,
              ingredients, description, name_fr, description_fr, ingredients_fr
       FROM menu_items WHERE is_active = TRUE ORDER BY kind, week_number NULLS LAST, name`
    );
    res.json({ ok: true, menuItems: result.rows });
  } catch (e) {
    next(e);
  }
});

app.get('/api/public/content-blocks', async (req, res, next) => {
  try {
    const result = await db.query(
      'SELECT block_key, title, section, body FROM content_blocks ORDER BY sort_order, id'
    );
    res.json({ ok: true, contentBlocks: result.rows });
  } catch (e) {
    next(e);
  }
});

app.get('/api/menu-photo/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.sendStatus(400);
    const result = await db.query('SELECT photo_mime, photo_data FROM menu_items WHERE id=$1', [id]);
    const row = result.rows[0];
    if (!row || !row.photo_data) return res.sendStatus(404);
    res.setHeader('Content-Type', row.photo_mime || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(row.photo_data);
  } catch (e) {
    return next(e);
  }
});

// Session: read the cookie once per request; handlers decide what it allows.
// Sliding 14-day session (2026-12-31): every visit with a valid session
// re-issues the cookie for another 14 days, so customers/staff stay signed
// in while they keep visiting and are signed out after 14 days away.
app.use((req, res, next) => {
  req.session = auth.readSession(req) || null;
  if (req.session && req.session.kind && req.session.id) {
    const { exp, ...payload } = req.session;
    const token = auth.signToken(payload);
    res.setHeader('Set-Cookie', auth.sessionCookieHeader(token));
  }
  next();
});

function sessionFor(ctx) {
  // Handlers receive { staff, customer } resolved from the session.
  return ctx;
}

// Friday meal-pick reminder — called by GitHub Actions every Friday at
// 8:00 AM Pacific. Registered before /api/:action so the catch-all does
// not swallow it. Protected by a shared secret (FRIDAY_CRON_SECRET in
// Render + the same value as a GitHub repo secret). No session needed;
// the secret IS the auth, and it travels in the x-cron-secret header
// (a cronSecret body field works too). Never log the secret.
app.post('/api/friday-reminder', async (req, res) => {
  const secret = config.FRIDAY_CRON_SECRET;
  if (!secret) {
    return res.status(503).json({ ok: false, error: 'Friday reminder is not set up yet (missing FRIDAY_CRON_SECRET)' });
  }
  const given = req.headers['x-cron-secret'] || (req.body && req.body.cronSecret) || '';
  if (given !== secret) {
    return res.status(401).json({ ok: false, error: 'Wrong or missing reminder secret' });
  }
  try {
    const summary = await sendFridayReminder();
    return res.json({ ok: true, ...summary });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('Friday reminder failed:', e.message);
    return res.status(500).json({ ok: false, error: 'Friday reminder failed. Please try again.' });
  }
});

// Automatic renewal billing — called by GitHub Actions every day at
// 00:30 Pacific (see .github/workflows/auto-billing.yml). Weekly plans
// are charged for the next week just after the Friday 11:59 PM Pacific
// meal-pick deadline (early Saturday); monthly (4-week) plans are
// charged on their charge date (same day of the month minus one).
// Protected by the SAME secret as the Friday reminder
// (FRIDAY_CRON_SECRET in Render + GitHub repo secret) so there is no
// new secret to set up. Body: { dryRun: true } reports who would be
// charged without charging anyone; { onlySubscriptionId: 123 }
// charges just that one subscription (manual test). The response
// carries ids and amounts only — never names or emails — because
// GitHub Actions logs on a public repo are public. Never log the
// secret. Registered before /api/:action so the catch-all does not
// swallow it.
app.post('/api/auto-billing', async (req, res) => {
  const secret = config.FRIDAY_CRON_SECRET;
  if (!secret) {
    return res.status(503).json({ ok: false, error: 'Auto-billing is not set up yet (missing FRIDAY_CRON_SECRET)' });
  }
  const given = req.headers['x-cron-secret'] || (req.body && req.body.cronSecret) || '';
  if (given !== secret) {
    return res.status(401).json({ ok: false, error: 'Wrong or missing billing secret' });
  }
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const summary = await runAutoBilling({
      dryRun: body.dryRun === true || body.dry_run === true,
      onlySubscriptionId: body.onlySubscriptionId || body.only_subscription_id || null,
    });
    return res.json(summary);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('Auto-billing failed:', e.message);
    return res.status(500).json({ ok: false, error: 'Auto-billing failed. Please try again.' });
  }
});

// Sign-out MUST be registered before the /api/:action route below.
// Express matches routes in registration order, and /api/:action would
// swallow POST /api/signout first and answer 404 "Unknown action: signout".
app.post('/api/signout', (req, res) => {
  res.setHeader('Set-Cookie', auth.clearSessionCookieHeader());
  res.json({ ok: true });
});

app.post('/api/:action', async (req, res, next) => {
  const actionName = req.params.action;
  const handler = ACTIONS[actionName];
  if (!handler) return res.status(404).json({ ok: false, error: `Unknown action: ${actionName}` });
  const args = req.body && typeof req.body === 'object' ? req.body : {};
  const session = req.session;
  const ctx = {
    staff: session && session.kind === 'staff' ? { id: session.id, role: session.role, isActive: true } : null,
    customer: session && session.kind === 'customer' ? { id: session.id } : null,
  };
  // Staff role/isActive must be re-checked against the database (a role can
  // change or an account can be deactivated after sign-in).
  try {
    if (ctx.staff) {
      const row = await db.query('SELECT id, name, email, role, is_active FROM staff WHERE id=$1', [ctx.staff.id]);
      if (!row.rows[0]) {
        ctx.staff = null;
      } else {
        ctx.staff = {
          id: row.rows[0].id,
          name: row.rows[0].name,
          email: row.rows[0].email,
          role: row.rows[0].role,
          isActive: row.rows[0].is_active,
        };
      }
    }
    if (ctx.customer) {
      const row = await db.query('SELECT id, name, email FROM customers WHERE id=$1', [ctx.customer.id]);
      if (!row.rows[0]) {
        ctx.customer = null;
      } else {
        ctx.customer = { id: row.rows[0].id, name: row.rows[0].name, email: row.rows[0].email };
      }
    }

    const isPublic = PUBLIC_ACTIONS.has(actionName);
    if (!isPublic && !ctx.staff && !ctx.customer) {
      return res.status(401).json({ ok: false, error: 'Please sign in first' });
    }

    const result = await handler(args, sessionFor(ctx));

    // Issue/refresh the session cookie on sign-in endpoints.
    if (actionName === 'signin' && result && result.staff) {
      const token = auth.signToken({ kind: 'staff', id: result.staff.id, role: result.staff.role });
      res.setHeader('Set-Cookie', auth.sessionCookieHeader(token));
    }
    if (actionName === 'customersignin' && result && result.customer) {
      const token = auth.signToken({ kind: 'customer', id: result.customer.id });
      res.setHeader('Set-Cookie', auth.sessionCookieHeader(token));
    }
    if (actionName === 'customerregister' && result && result.customer) {
      const token = auth.signToken({ kind: 'customer', id: result.customer.id });
      res.setHeader('Set-Cookie', auth.sessionCookieHeader(token));
    }
    if (actionName === 'createowner' && result && result.staff) {
      const token = auth.signToken({ kind: 'staff', id: result.staff.id, role: result.staff.role });
      res.setHeader('Set-Cookie', auth.sessionCookieHeader(token));
    }
    return res.json({ ok: true, ...result });
  } catch (e) {
    return next(e);
  }
});

// Staff dashboard UI.
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Error handler â€” ApiError messages are safe to show; anything else is a 500.
app.use((err, req, res, next) => {
  void next;
  if (err instanceof ApiError) {
    return res.status(err.status || 400).json({ ok: false, error: err.message });
  }
  // eslint-disable-next-line no-console
  console.error('Unhandled error:', err);
  return res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' });
});

async function start() {
  await db.initSchema();
  // Seed the 3 email automations on first boot (idempotent, never overwrites).
  // eslint-disable-next-line global-require
  const seed = require('./src/seed');
  await seed.seedAutomations().catch((e) => {
    // eslint-disable-next-line no-console
    console.error('Automation seed failed (non-fatal):', e.message);
  });
  app.listen(config.PORT, '0.0.0.0', () => {
    // eslint-disable-next-line no-console
    console.log(`Bowlful Database listening on 0.0.0.0:${config.PORT} (${config.NODE_ENV})`);
  });
}

if (require.main === module) {
  start().catch((e) => {
    // eslint-disable-next-line no-console
    console.error('Failed to start:', e.message);
    process.exit(1);
  });
}

module.exports = { app, start };
