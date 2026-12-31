'use strict';
/**
 * Postgres access.
 *
 * Production: DATABASE_URL must be set (Neon pooled connection string).
 * The pool forces sslmode=require unless the URL already carries sslmode.
 *
 * Local test: set USE_PG_MEM=1 to use an in-memory Postgres emulator
 * (pg-mem, devDependency). Clearly a test stand-in — never used in
 * production, and never pointed at the real Neon project.
 */
const config = require('./config');

let pool = null;
let memDb = null;

function withSsl(url) {
  if (/[?&]sslmode=/.test(url)) return url;
  return url + (url.includes('?') ? '&' : '?') + 'sslmode=require';
}

function getPool() {
  if (pool) return pool;
  if (config.USE_PG_MEM) {
    // eslint-disable-next-line global-require
    const { newDb } = require('pg-mem');
    memDb = newDb();
    const pg = memDb.adapters.createPg();
    pool = new pg.Pool();
    return pool;
  }
  if (!config.DATABASE_URL) {
    throw new Error(
      'DATABASE_URL is not set. Set it to the Neon pooled connection string ' +
        'in the host environment settings (never in code or chat). For a local ' +
        'test database, run with USE_PG_MEM=1 instead.'
    );
  }
  // eslint-disable-next-line global-require
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: withSsl(config.DATABASE_URL) });
  pool.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.error('Postgres pool error:', err.message);
  });
  return pool;
}

async function query(text, params) {
  const client = getPool();
  return client.query(text, params);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS staff (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  postal_code TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  stripe_customer_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  meals_per_week INTEGER NOT NULL,
  cycle TEXT NOT NULL DEFAULT 'weekly',
  breakfast_per_week INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  start_date TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  weekly_cents INTEGER NOT NULL DEFAULT 0,
  four_week_cents INTEGER NOT NULL DEFAULT 0,
  stripe_payment_method_id TEXT,
  next_billing_date TEXT,
  next_period_start TEXT,
  billing_anchor_day INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Automatic renewal billing log (see src/billing.js). One row per
-- subscription per billing period. The UNIQUE key is the no-double-
-- charge guard: a period can only ever be claimed once, so running
-- the billing job twice can never charge anyone twice.
CREATE TABLE IF NOT EXISTS billing_charges (
  id SERIAL PRIMARY KEY,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  period_start TEXT NOT NULL,
  charge_date TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  stripe_payment_intent_id TEXT,
  order_id INTEGER REFERENCES orders(id),
  subtotal_cents INTEGER,
  tax_cents INTEGER,
  tax_calculation_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_charges_dedupe
  ON billing_charges (subscription_id, period_start);
CREATE TABLE IF NOT EXISTS menu_items (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'main',
  dish_type TEXT NOT NULL DEFAULT '',
  week_number INTEGER,
  calories INTEGER,
  protein_g INTEGER,
  carbs_g INTEGER,
  fat_g INTEGER,
  ingredients TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  name_fr TEXT NOT NULL DEFAULT '',
  description_fr TEXT NOT NULL DEFAULT '',
  ingredients_fr TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  photo_mime TEXT,
  photo_data BYTEA,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  subscription_id INTEGER REFERENCES subscriptions(id),
  week_start_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  notes TEXT NOT NULL DEFAULT '',
  order_ref TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS order_selections (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id INTEGER NOT NULL REFERENCES menu_items(id),
  batch TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0,
  UNIQUE (order_id, menu_item_id, batch)
);
CREATE TABLE IF NOT EXISTS deliveries (
  id SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  order_id INTEGER REFERENCES orders(id),
  delivery_date TEXT NOT NULL,
  batch TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'scheduled',
  driver_staff_id INTEGER REFERENCES staff(id),
  delivery_fee_cents INTEGER NOT NULL DEFAULT 250,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  amount_cents INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT 'etransfer',
  status TEXT NOT NULL DEFAULT 'pending',
  paid_date TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  stripe_payment_intent_id TEXT,
  order_id INTEGER REFERENCES orders(id),
  card_fingerprint TEXT,
  was_first_order BOOLEAN NOT NULL DEFAULT FALSE,
  subtotal_cents INTEGER,
  tax_cents INTEGER,
  tax_calculation_id TEXT,
  tax_transaction_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS promotions (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  discount_type TEXT NOT NULL DEFAULT 'percent',
  discount_value INTEGER NOT NULL DEFAULT 0,
  start_date TEXT NOT NULL DEFAULT '',
  end_date TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS email_automations (
  id SERIAL PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  subject_template TEXT NOT NULL DEFAULT '',
  body_template TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS email_campaigns (
  id SERIAL PRIMARY KEY,
  subject TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL,
  automation_key TEXT NOT NULL DEFAULT '',
  promotion_id INTEGER REFERENCES promotions(id),
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS email_outbox (
  id SERIAL PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES email_campaigns(id) ON DELETE CASCADE,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS content_blocks (
  id SERIAL PRIMARY KEY,
  block_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  section TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  image_note TEXT NOT NULL DEFAULT '',
  preview_area TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Email verification codes (customer sign-up). Only the SHA-256 hash of a
-- code is stored, never the code itself. One row per code sent; a new code
-- does not delete the old rows (they are needed for the per-hour limit).
CREATE TABLE IF NOT EXISTS email_verification_codes (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);
-- Emails verified in the last 24 hours. The website verifies the code
-- BEFORE the customer account exists, so the verification is remembered
-- here and picked up when customerregister creates the account.
CREATE TABLE IF NOT EXISTS verified_emails (
  email TEXT PRIMARY KEY,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Log of automated emails actually sent (welcome + Friday reminder).
-- One row per email sent. The UNIQUE key is the dedupe guard: a welcome
-- is (kind='welcome', email, week_key=''), a Friday reminder is
-- (kind='friday_reminder', email, week_key=<Monday of that week>), so a
-- second send in the same week is refused by the database itself.
CREATE TABLE IF NOT EXISTS email_send_log (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  email TEXT NOT NULL,
  week_key TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'sent',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The dedupe guard, as a separate unique index (not an inline UNIQUE:
-- the local test emulator cannot parse an inline multi-column UNIQUE).
-- On real Postgres this refuses a second row for the same
-- (kind, email, week_key), so a welcome can never send twice and a
-- Friday reminder can never send twice in the same week.
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_send_log_dedupe ON email_send_log (kind, email, week_key);
CREATE INDEX IF NOT EXISTS idx_email_send_log_email ON email_send_log (lower(email), kind);
CREATE INDEX IF NOT EXISTS idx_customers_email ON customers (lower(email));
CREATE INDEX IF NOT EXISTS idx_verify_codes_email ON email_verification_codes (lower(email), created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_card_fp ON payments (card_fingerprint);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders (customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_week ON orders (week_start_date);
CREATE INDEX IF NOT EXISTS idx_selections_order ON order_selections (order_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_date ON deliveries (delivery_date);
CREATE INDEX IF NOT EXISTS idx_payments_customer ON payments (customer_id);
CREATE INDEX IF NOT EXISTS idx_outbox_campaign ON email_outbox (campaign_id);
`;

async function initSchema() {
  await query(SCHEMA_SQL);
  // Stripe columns for databases created before they existed (the live
  // database already has a payments table). Best-effort only: a failure
  // here must never stop the server from starting.
  const stripeMigrations = [
    'ALTER TABLE payments ADD COLUMN IF NOT EXISTS stripe_payment_intent_id TEXT',
    'ALTER TABLE payments ADD COLUMN IF NOT EXISTS order_id INTEGER REFERENCES orders(id)',
    'CREATE INDEX IF NOT EXISTS idx_payments_stripe_intent ON payments (stripe_payment_intent_id)',
  ];
  for (const sql of stripeMigrations) {
    try {
      await query(sql);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('Stripe migration skipped (non-fatal):', e.message);
    }
  }
  // Email verification + card-fingerprint columns for databases created
  // before they existed (same pattern as the Stripe columns above).
  const verifyMigrations = [
    'ALTER TABLE customers ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE',
    'ALTER TABLE payments ADD COLUMN IF NOT EXISTS card_fingerprint TEXT',
    'ALTER TABLE payments ADD COLUMN IF NOT EXISTS was_first_order BOOLEAN NOT NULL DEFAULT FALSE',
    'CREATE INDEX IF NOT EXISTS idx_payments_card_fp ON payments (card_fingerprint)',
    'CREATE INDEX IF NOT EXISTS idx_verify_codes_email ON email_verification_codes (lower(email), created_at DESC)',
  ];
  for (const sql of verifyMigrations) {
    try {
      await query(sql);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('Verification migration skipped (non-fatal):', e.message);
    }
  }
  // Automated-email log (welcome + Friday reminder) for databases created
  // before it existed (same pattern as the Stripe/verify columns above).
  const emailLogMigrations = [
    `CREATE TABLE IF NOT EXISTS email_send_log (
      id SERIAL PRIMARY KEY,
      kind TEXT NOT NULL,
      email TEXT NOT NULL,
      week_key TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'sent',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_email_send_log_dedupe ON email_send_log (kind, email, week_key)',
    'CREATE INDEX IF NOT EXISTS idx_email_send_log_email ON email_send_log (lower(email), kind)',
  ];
  for (const sql of emailLogMigrations) {
    try {
      await query(sql);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('Email log migration skipped (non-fatal):', e.message);
    }
  }
  // Automatic renewal billing columns/table for databases created
  // before they existed (same pattern as above). The Neon SQL file
  // in the auto-billing folder does the same thing by hand; running
  // both is safe.
  const billingMigrations = [
    'ALTER TABLE customers ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT',
    'ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS stripe_payment_method_id TEXT',
    'ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS next_billing_date TEXT',
    'ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS next_period_start TEXT',
    'ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_anchor_day INTEGER',
    `CREATE TABLE IF NOT EXISTS billing_charges (
      id SERIAL PRIMARY KEY,
      subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      period_start TEXT NOT NULL,
      charge_date TEXT NOT NULL DEFAULT '',
      amount_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      stripe_payment_intent_id TEXT,
      order_id INTEGER REFERENCES orders(id),
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_charges_dedupe ON billing_charges (subscription_id, period_start)',
  ];
  for (const sql of billingMigrations) {
    try {
      await query(sql);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('Billing migration skipped (non-fatal):', e.message);
    }
  }
  // GST / Stripe Tax columns (2026-12-31). Same pattern as above; the
  // Neon SQL file in the bowlful-gst-stripe-tax folder does the same
  // thing by hand. Running both is safe (IF NOT EXISTS everywhere).
  const taxMigrations = [
    'ALTER TABLE payments ADD COLUMN IF NOT EXISTS subtotal_cents INTEGER',
    'ALTER TABLE payments ADD COLUMN IF NOT EXISTS tax_cents INTEGER',
    'ALTER TABLE payments ADD COLUMN IF NOT EXISTS tax_calculation_id TEXT',
    'ALTER TABLE payments ADD COLUMN IF NOT EXISTS tax_transaction_id TEXT',
    'ALTER TABLE billing_charges ADD COLUMN IF NOT EXISTS subtotal_cents INTEGER',
    'ALTER TABLE billing_charges ADD COLUMN IF NOT EXISTS tax_cents INTEGER',
    'ALTER TABLE billing_charges ADD COLUMN IF NOT EXISTS tax_calculation_id TEXT',
  ];
  for (const sql of taxMigrations) {
    try {
      await query(sql);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('Tax migration skipped (non-fatal):', e.message);
    }
  }
}

async function close() {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end().catch(() => {});
  }
}

module.exports = { getPool, query, initSchema, close };
