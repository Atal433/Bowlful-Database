'use strict';
/**
 * The 40 published actions of the Bowlful Database, rebuilt as Express
 * handlers. Every handler takes (args, ctx) where ctx = { staff, customer }
 * from the session cookie. Responses are plain data; server.js wraps them
 * in { ok: true }.
 *
 * Auth model (matches the original's actorId contract):
 * - Public (no session): getbootstrap, signin, customersignin,
 *   customerregister, createowner (only while no staff exist yet),
 *   sendverificationcode, verifyemailcode (email verification for sign-up;
 *   rate-limited, and the code is never returned or logged).
 * - Staff session required: everything else, except the website actions
 *   below, which a signed-in customer may also use for their OWN records
 *   only: createsubscription, saveorder, setselection, savedelivery,
 *   savecustomer (contact details only — never email or password),
 *   updatesubscriptionstatus (own plan only), createpaymentintent and
 *   confirmpayment (Stripe, own order only), and getcustomerportal
 *   (customer session with matching id, or any staff session).
 * - If the body carries actorId it must equal the signed-in staff id.
 * - Owner-only: createstaff of an owner, role changes on owners,
 *   finishdatabasesetup, reseteverything.
 *
 * Staff role rules (enforced server-side on EVERY action below, and
 * mirrored in the dashboard nav in public/app.js — the nav only hides
 * menu items, it is never the only protection):
 * - kitchen: Orders, Kitchen, Menu only.
 * - driver: Delivery, Orders only.
 * - support: everything except Overview, Money, Staff & Roles, Reset.
 *   Support CAN use Website Content, Promotions and Email.
 * - admin: everything except owner-only items.
 * - owner: everything.
 * Note: listcustomers and listsubscriptions stay open to all staff
 * because the Orders and Delivery screens need customer names to
 * render; the Customers section itself stays hidden for kitchen and
 * driver, and savecustomer is blocked for them.
 *
 * One deliberate deviation, documented: the original seedmenu took no
 * actorId (artifact-platform gating did that job). On a public host an
 * unauthenticated seed would wipe the menu for anyone, so seedmenu here
 * requires a staff session.
 */
const config = require('./config');
const db = require('./db');
const { hashPassword, verifyPassword } = require('./auth');
const seed = require('./seed');
const { getStripe } = require('./stripe');
const verify = require('./verify');
const emails = require('./emails');
const billing = require('./billing');
const { calculateTax, TaxError } = require('./tax');

class ApiError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
function fail(message, status) {
  throw new ApiError(message, status || 400);
}

// ---------- validation helpers (mirror the published JSON schemas) ----------
function asStr(v) {
  return v === undefined || v === null ? '' : String(v);
}
function reqStr(args, name, { max = Infinity, min = 0 } = {}) {
  const v = args[name];
  if (v === undefined || v === null || String(v).trim() === '') fail(`${name} is required`);
  const s = String(v);
  if (s.length < min) fail(`${name} is too short`);
  if (s.length > max) fail(`${name} is too long`);
  return s;
}
function optStr(args, name, { max = Infinity, def = '' } = {}) {
  const v = args[name];
  if (v === undefined || v === null) return def;
  const s = String(v);
  if (s.length > max) fail(`${name} is too long`);
  return s;
}
function reqInt(args, name, { min = -Infinity, max = Infinity } = {}) {
  const v = args[name];
  if (v === undefined || v === null || v === '') fail(`${name} is required`);
  const n = Number(v);
  if (!Number.isInteger(n)) fail(`${name} must be a whole number`);
  if (n < min) fail(`${name} is too small`);
  if (n > max) fail(`${name} is too large`);
  return n;
}
function optInt(args, name, { min = -Infinity, max = Infinity, def = null } = {}) {
  const v = args[name];
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n)) fail(`${name} must be a whole number`);
  if (n < min) fail(`${name} is too small`);
  if (n > max) fail(`${name} is too large`);
  return n;
}
function optBool(args, name, def) {
  const v = args[name];
  if (v === undefined || v === null) return def;
  return v === true || v === 'true';
}
function reqEnum(args, name, allowed) {
  const v = args[name];
  if (!allowed.includes(v)) fail(`${name} must be one of: ${allowed.join(', ')}`);
  return v;
}
function optEnum(args, name, allowed, def) {
  const v = args[name];
  if (v === undefined || v === null || v === '') return def;
  if (!allowed.includes(v)) fail(`${name} must be one of: ${allowed.join(', ')}`);
  return v;
}

// ---------- row mappers (never leak password hashes) ----------
function staffRow(r) {
  return { id: r.id, name: r.name, email: r.email, role: r.role, isActive: r.is_active };
}
function customerRow(r) {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    phone: r.phone || '',
    address: r.address || '',
    city: r.city || '',
    postalCode: r.postal_code || '',
    notes: r.notes || '',
    hasPassword: !!r.password_hash,
    emailVerified: !!r.email_verified,
    createdAt: r.created_at,
  };
}
function subscriptionRow(r) {
  return {
    id: r.id,
    customerId: r.customer_id,
    customerName: r.customer_name || undefined,
    mealsPerWeek: r.meals_per_week,
    cycle: r.cycle,
    breakfastPerWeek: r.breakfast_per_week,
    breakfastCentsEach: config.BREAKFAST_CENTS_EACH,
    status: r.status,
    startDate: r.start_date || '',
    notes: r.notes || '',
    weeklyCents: r.weekly_cents,
    fourWeekCents: r.four_week_cents,
    createdAt: r.created_at,
  };
}
function menuItemRow(r, withPhotoUrl) {
  const row = {
    id: r.id,
    name: r.name,
    kind: r.kind,
    dishType: r.dish_type || '',
    weekNumber: r.week_number,
    calories: r.calories,
    proteinG: r.protein_g,
    carbsG: r.carbs_g,
    fatG: r.fat_g,
    ingredients: r.ingredients || '',
    description: r.description || '',
    nameFr: r.name_fr || '',
    descriptionFr: r.description_fr || '',
    ingredientsFr: r.ingredients_fr || '',
    notes: r.notes || '',
    isActive: r.is_active,
    hasPhoto: !!r.photo_data,
  };
  if (withPhotoUrl && r.photo_data) row.photoUrl = `/api/menu-photo/${r.id}`;
  return row;
}
function orderRow(r) {
  return {
    id: r.id,
    customerId: r.customer_id,
    customerName: r.customer_name || undefined,
    subscriptionId: r.subscription_id,
    weekStartDate: r.week_start_date,
    status: r.status,
    notes: r.notes || '',
    orderRef: r.order_ref || '',
    createdAt: r.created_at,
  };
}
function deliveryRow(r) {
  return {
    id: r.id,
    customerId: r.customer_id,
    customerName: r.customer_name || undefined,
    orderId: r.order_id,
    deliveryDate: r.delivery_date,
    batch: r.batch,
    address: r.address || '',
    city: r.city || '',
    status: r.status,
    driverStaffId: r.driver_staff_id,
    deliveryFeeCents: r.delivery_fee_cents,
    notes: r.notes || '',
    createdAt: r.created_at,
  };
}
function paymentRow(r) {
  return {
    id: r.id,
    customerId: r.customer_id,
    customerName: r.customer_name || undefined,
    amountCents: r.amount_cents,
    method: r.method,
    status: r.status,
    paidDate: r.paid_date || '',
    notes: r.notes || '',
    cardFingerprint: r.card_fingerprint || '',
    wasFirstOrder: !!r.was_first_order,
    subtotalCents: r.subtotal_cents == null ? null : r.subtotal_cents,
    taxCents: r.tax_cents == null ? null : r.tax_cents,
    taxCalculationId: r.tax_calculation_id || '',
    createdAt: r.created_at,
  };
}
function promotionRow(r) {
  return {
    id: r.id,
    name: r.name,
    code: r.code || '',
    description: r.description || '',
    discountType: r.discount_type,
    discountValue: r.discount_value,
    startDate: r.start_date || '',
    endDate: r.end_date || '',
    isActive: r.is_active,
    createdAt: r.created_at,
  };
}
function contentBlockRow(r) {
  return {
    id: r.id,
    blockKey: r.block_key,
    title: r.title,
    section: r.section || '',
    body: r.body || '',
    imageNote: r.image_note || '',
    previewArea: r.preview_area || '',
    sortOrder: r.sort_order,
  };
}

function genOrderRef() {
  return `BWL-${1000 + Math.floor(Math.random() * 9000)}`;
}

function mondayOfThisWeek() {
  const now = new Date();
  const day = now.getUTCDay(); // 0 Sun .. 6 Sat
  const diff = (day + 6) % 7; // days since Monday
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diff));
  return monday.toISOString().slice(0, 10);
}

// Friday no-picks audience: customers with an active subscription whose
// order for the current week is missing or has no meal selections.
// Computed with simple queries + JS filtering (no correlated subqueries,
// so it works on every Postgres, including the local test emulator).
async function fridayNoPickCustomers() {
  const monday = mondayOfThisWeek();
  const subs = await db.query(
    `SELECT DISTINCT c.id, c.name, c.email FROM customers c
     JOIN subscriptions s ON s.customer_id = c.id AND s.status = 'active'
     ORDER BY c.id`
  );
  const out = [];
  for (const c of subs.rows) {
    const orders = await db.query(
      'SELECT id FROM orders WHERE customer_id=$1 AND week_start_date=$2',
      [c.id, monday]
    );
    if (orders.rows.length === 0) {
      out.push(c);
      continue;
    }
    const ids = orders.rows.map((r) => r.id);
    const sel = await db.query(
      `SELECT COUNT(*)::int AS n FROM order_selections WHERE order_id IN (${ids.map((_, i) => `$${i + 1}`).join(',')})`,
      ids
    );
    if (sel.rows[0].n === 0) out.push(c);
  }
  return out;
}

// ---------- auth guards ----------
function requireStaff(ctx, roles) {
  if (!ctx.staff) fail('Please sign in as staff first', 401);
  if (!ctx.staff.isActive) fail('This staff account is deactivated', 403);
  if (roles && !roles.includes(ctx.staff.role)) {
    fail('Your role cannot do that', 403);
  }
  return ctx.staff;
}
function checkActorId(args, ctx) {
  if (args.actorId !== undefined && args.actorId !== null && Number(args.actorId) !== ctx.staff.id) {
    fail('actorId does not match the signed-in staff member', 403);
  }
}
function requireOwner(ctx) {
  const staff = requireStaff(ctx);
  if (staff.role !== 'owner') fail('Only an owner can do that', 403);
  return staff;
}

// ---------- staff role sets (used by every handler below) ----------
const STAFF_ALL = ['owner', 'admin', 'support', 'kitchen', 'driver'];
const STAFF_MANAGE = ['owner', 'admin', 'support'];
const STAFF_ADMIN = ['owner', 'admin'];
const STAFF_KITCHEN_OK = ['owner', 'admin', 'support', 'kitchen'];
const STAFF_DRIVER_OK = ['owner', 'admin', 'support', 'driver'];

// Customer-safe guard for the actions the public website calls as a
// signed-in customer (createsubscription, saveorder, setselection,
// savedelivery, savecustomer, updatesubscriptionstatus). Staff keep full
// access, with the usual actorId check. A customer may only touch their OWN
// records: the customerId passed in (or the customer who owns the loaded
// order/subscription/delivery) must equal the signed-in customer's id.
// Anyone else gets 401 (not signed in) or 403 (someone else's record).
function requireStaffOrOwnCustomer(args, ctx, customerId, staffRoles) {
  if (ctx.staff) {
    requireStaff(ctx, staffRoles);
    checkActorId(args, ctx);
    return;
  }
  if (!ctx.customer) fail('Please sign in first', 401);
  if (ctx.customer.id !== customerId) fail('You can only change your own account', 403);
}

const PUBLIC_ACTIONS = new Set([
  'getbootstrap',
  'signin',
  'customersignin',
  'customerregister',
  'createowner',
  'sendverificationcode',
  'verifyemailcode',
]);

// ---------- Stripe payments (live) ----------
// The website's checkout calls createpaymentintent after saving the order,
// then confirmpayment after Stripe confirms the card. The webhook in
// server.js records the same payment if it arrives first — recording is
// idempotent on the Stripe payment-intent id, so a payment is never
// recorded twice and an order is never charged twice.
//
// Stripe SDK errors (bad key, network down, card problems) must reach the
// customer as a readable message, never a bare 500.
function stripeErrorToApiError(err) {
  if (err && err.type === 'StripeConnectionError') {
    return new ApiError('Could not reach the payment service. Please try again.', 502);
  }
  if (err && (err.statusCode === 401 || err.statusCode === 403)) {
    return new ApiError('Card payments are not set up correctly. Please tell Bowlful.', 500);
  }
  if (err && err.message) {
    return new ApiError(err.message, 400);
  }
  return new ApiError('Payment failed. Please try again.', 400);
}

// Amounts are computed here from the subscription in the database, never
// trusted from the browser: plan price (with the first-order deal when the
// customer has never paid before and the plan is 5 meals/week) + breakfasts
// ($5.99 each, x4 on a 4-week cycle) + delivery ($2.50 per delivery, 2 per
// week / 8 per 4 weeks). This mirrors the website's totals exactly:
// first order 5/week weekly $65.00 ($60 + $5 delivery), regular $74.99.

async function hasPriorReceivedPayment(customerId) {
  const res = await db.query(
    `SELECT COUNT(*)::int AS n FROM payments WHERE customer_id=$1 AND status='received'`,
    [customerId]
  );
  return res.rows[0].n > 0;
}

// Anti-abuse gate: has this card already received a first-order deal?
// A card fingerprint is Stripe's opaque id for one physical card — it is
// not a card number and cannot be used to charge anything. If it already
// got a first order (under any email), the deal is denied again.
async function hasFirstOrderByCard(cardFingerprint) {
  if (!cardFingerprint) return false;
  const res = await db.query(
    `SELECT COUNT(*)::int AS n FROM payments
     WHERE card_fingerprint=$1 AND status='received' AND was_first_order=TRUE`,
    [cardFingerprint]
  );
  return res.rows[0].n > 0;
}

async function computeOrderTotalCents(subscription, cardFingerprint) {
  const plan = config.planFor(subscription.meals_per_week, subscription.cycle);
  if (!plan) fail('mealsPerWeek must be 5, 10, 15 or 20', 400);
  const weeks = subscription.cycle === '4weeks' ? 4 : 1;
  let planCents = plan.priceCents;
  const firstOrder =
    subscription.meals_per_week === 5 &&
    !(await hasPriorReceivedPayment(subscription.customer_id)) &&
    !(await hasFirstOrderByCard(cardFingerprint));
  if (firstOrder) {
    planCents =
      subscription.cycle === '4weeks'
        ? config.FIRST_ORDER_FOUR_WEEK_CENTS
        : config.FIRST_ORDER_WEEKLY_CENTS;
  }
  const breakfastCents =
    (subscription.breakfast_per_week || 0) * config.BREAKFAST_CENTS_EACH * weeks;
  const deliveryCents = config.DELIVERY_FEE_CENTS * 2 * weeks;
  return {
    amountCents: planCents + breakfastCents + deliveryCents,
    firstOrder,
    planCents,
    breakfastCents,
    deliveryCents,
  };
}

async function loadOwnSubscriptionAndOrder(args, ctx) {
  const subscriptionId = reqInt(args, 'subscriptionId', { min: 1 });
  const orderId = reqInt(args, 'orderId', { min: 1 });
  const sub = await db.query('SELECT * FROM subscriptions WHERE id=$1', [subscriptionId]);
  if (!sub.rows[0]) fail('Subscription not found', 404);
  requireStaffOrOwnCustomer(args, ctx, sub.rows[0].customer_id, STAFF_MANAGE);
  const ord = await db.query('SELECT * FROM orders WHERE id=$1', [orderId]);
  if (!ord.rows[0]) fail('Order not found', 404);
  if (ord.rows[0].customer_id !== sub.rows[0].customer_id) {
    fail('Order does not belong to that subscription', 400);
  }
  if (ctx.customer && ord.rows[0].customer_id !== ctx.customer.id) {
    fail('You can only change your own account', 403);
  }
  return { subscription: sub.rows[0], order: ord.rows[0] };
}

// Record a successful Stripe payment. Idempotent: a payment intent is only
// ever recorded once, so the webhook and confirmpayment can both run safely.
// Also stores the card fingerprint (Stripe's opaque id for the physical
// card — never a card number) and whether this payment used the first-order
// deal, so the anti-abuse gate can deny the deal to the same card again
// under a different email. A unique partial index on (card_fingerprint)
// WHERE was_first_order (see migration-card-fingerprint.sql) stops two
// simultaneous first orders on the same card from both being recorded as
// first orders; the second one is stored as a regular payment instead.
async function recordStripePayment({
  paymentIntentId,
  orderId,
  customerId,
  amountCents,
  cardFingerprint,
  stripeCustomerId,
  stripePaymentMethodId,
  subtotalCents,
  taxCents,
  taxCalculationId,
}) {
  // Saved card for automatic renewals: remember which Stripe Customer
  // and PaymentMethod this payment used, so src/billing.js can charge
  // the same card off-session next period. Ids only — never card data.
  if (stripeCustomerId) {
    await db.query(
      'UPDATE customers SET stripe_customer_id = $1 WHERE id = $2',
      [stripeCustomerId, customerId]
    );
  }
  const existing = await db.query(
    'SELECT * FROM payments WHERE stripe_payment_intent_id=$1',
    [paymentIntentId]
  );
  if (existing.rows[0]) {
    // The payment is already recorded; fill in the fingerprint if this call
    // knows it and the stored row does not (webhook and confirmpayment each
    // see the card through a different Stripe object).
    if (cardFingerprint && !existing.rows[0].card_fingerprint) {
      await db.query('UPDATE payments SET card_fingerprint=$1 WHERE id=$2', [
        cardFingerprint,
        existing.rows[0].id,
      ]);
    }
    const row = await withCustomerName('payments', existing.rows[0].id);
    const ord = await db.query(
      `SELECT o.*, c.name AS customer_name FROM orders o
       JOIN customers c ON c.id = o.customer_id WHERE o.id=$1`,
      [orderId]
    );
    // Fill in the saved card if the first recorder did not know it.
    if (stripePaymentMethodId && ord.rows[0] && ord.rows[0].subscription_id) {
      await db.query(
        'UPDATE subscriptions SET stripe_payment_method_id = $1 WHERE id = $2',
        [stripePaymentMethodId, ord.rows[0].subscription_id]
      );
    }
    return { payment: paymentRow(row), order: ord.rows[0] ? orderRow(ord.rows[0]) : null };
  }
  const orderRes = await db.query(
    `SELECT o.order_ref, o.subscription_id, o.week_start_date FROM orders o WHERE o.id=$1`,
    [orderId]
  );
  const ref = orderRes.rows[0] ? orderRes.rows[0].order_ref : '';
  // Was this the customer's first received payment on a 5-meals/week plan?
  // That is exactly the first-order deal rule, so this payment is the one
  // the card-fingerprint gate must remember. A payment only counts as a
  // first order when BOTH are true: the customer has never paid before
  // AND this card has never received a first order (under any email).
  // Checking the card here is the backstop — the amount was already
  // decided when the payment intent was created, but the recorded row
  // must still tell the truth, or the gate would forget the card.
  let wasFirstOrder = false;
  const subscriptionId = orderRes.rows[0] ? orderRes.rows[0].subscription_id : null;
  if (subscriptionId) {
    const subRes = await db.query('SELECT meals_per_week FROM subscriptions WHERE id=$1', [subscriptionId]);
    if (subRes.rows[0] && subRes.rows[0].meals_per_week === 5) {
      wasFirstOrder =
        !(await hasPriorReceivedPayment(customerId)) &&
        !(await hasFirstOrderByCard(cardFingerprint));
    }
  }
  const paidDate = billing.pacificToday();
  const insertPayment = (first) =>
    db.query(
      `INSERT INTO payments (customer_id, amount_cents, method, status, paid_date, notes, stripe_payment_intent_id, order_id, card_fingerprint, was_first_order, subtotal_cents, tax_cents, tax_calculation_id)
       VALUES ($1,$2,'stripe','received',$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        customerId,
        amountCents,
        paidDate,
        ref ? `Stripe payment for order #${ref}` : 'Stripe payment',
        paymentIntentId,
        orderId,
        cardFingerprint || null,
        first,
        subtotalCents == null ? null : subtotalCents,
        taxCents == null ? null : taxCents,
        taxCalculationId || null,
      ]
    );
  let res;
  try {
    res = await insertPayment(wasFirstOrder);
  } catch (err) {
    // Two checkouts with the same card at the exact same moment: the
    // unique first-order index let the first one through and rejected
    // this one. Record this payment as a regular payment instead — the
    // money is still recorded, the deal is just not counted twice.
    if (err && err.code === '23505' && wasFirstOrder) {
      res = await insertPayment(false);
    } else {
      throw err;
    }
  }
  await db.query(`UPDATE orders SET status='confirmed' WHERE id=$1`, [orderId]);
  // Automatic renewals: save the card on the subscription and work out
  // the next charge. Weekly plans charge every Friday for the next
  // week; monthly (4-week) plans charge the same day next month minus
  // one day (paid Dec 11 -> Jan 10). Only set this when it is not set
  // yet or would move forward — a late webhook must never rewind it.
  if (subscriptionId && orderRes.rows[0]) {
    if (stripePaymentMethodId) {
      await db.query(
        'UPDATE subscriptions SET stripe_payment_method_id = $1 WHERE id = $2',
        [stripePaymentMethodId, subscriptionId]
      );
    }
    const subFull = await db.query('SELECT * FROM subscriptions WHERE id=$1', [subscriptionId]);
    if (subFull.rows[0]) {
      const sub = subFull.rows[0];
      const paymentDatePacific = billing.pacificToday();
      const anchorDay = sub.billing_anchor_day || Number(paymentDatePacific.slice(8, 10));
      const next = billing.nextBillingAfterPaidPeriod({
        cycle: sub.cycle,
        paidPeriodMonday: orderRes.rows[0].week_start_date,
        paymentDatePacific,
        anchorDay,
      });
      if (!sub.next_billing_date || next.nextBillingDate > sub.next_billing_date) {
        await db.query(
          `UPDATE subscriptions
              SET next_billing_date = $1, next_period_start = $2,
                  billing_anchor_day = COALESCE(billing_anchor_day, $3)
            WHERE id = $4`,
          [next.nextBillingDate, next.nextPeriodStart, anchorDay, subscriptionId]
        );
      }
    }
  }
  const row = await withCustomerName('payments', res.rows[0].id);
  const ord = await db.query(
    `SELECT o.*, c.name AS customer_name FROM orders o
     JOIN customers c ON c.id = o.customer_id WHERE o.id=$1`,
    [orderId]
  );
  return { payment: paymentRow(row), order: ord.rows[0] ? orderRow(ord.rows[0]) : null };
}

// ---------- handlers ----------
const ACTIONS = {
  // ----- bootstrap / setup -----
  async getbootstrap() {
    const staff = await db.query('SELECT COUNT(*)::int AS n FROM staff');
    return {
      hasStaff: staff.rows[0].n > 0,
      plans: config.PLANS.map((p) => ({
        mealsPerWeek: p.mealsPerWeek,
        weeklyCents: p.weeklyCents,
        fourWeekCents: p.fourWeekCents,
      })),
      deliveryFeeCents: config.DELIVERY_FEE_CENTS,
      deliveryLoop: [...config.DELIVERY_LOOP],
      freeDeliveryCities: [...config.FREE_DELIVERY_CITIES],
    };
  },

  async createowner(args) {
    const existing = await db.query('SELECT COUNT(*)::int AS n FROM staff');
    if (existing.rows[0].n > 0) fail('An owner already exists — sign in instead', 400);
    const name = reqStr(args, 'name', { max: 80, min: 1 });
    const email = reqStr(args, 'email', { max: 120, min: 3 });
    const password = reqStr(args, 'password', { max: 200, min: 8 });
    const res = await db.query(
      'INSERT INTO staff (name, email, password_hash, role, is_active) VALUES ($1,$2,$3,$4,TRUE) RETURNING *',
      [name, email.toLowerCase(), hashPassword(password), 'owner']
    );
    return { staff: staffRow(res.rows[0]) };
  },

  async signin(args) {
    const email = reqStr(args, 'email', { max: 120, min: 3 });
    const password = reqStr(args, 'password', { max: 200, min: 1 });
    const res = await db.query('SELECT * FROM staff WHERE lower(email)=lower($1)', [email]);
    const staff = res.rows[0];
    if (!staff || !staff.is_active || !verifyPassword(password, staff.password_hash)) {
      fail('Email or password is wrong', 401);
    }
    return { staff: staffRow(staff) };
  },

  async createstaff(args, ctx) {
    const actor = requireStaff(ctx, STAFF_ADMIN);
    checkActorId(args, ctx);
    const role = reqEnum(args, 'role', config.STAFF_ROLES);
    if (role === 'owner' && actor.role !== 'owner') {
      fail('Only an owner can create another owner', 403);
    }
    const name = reqStr(args, 'name', { max: 80, min: 1 });
    const email = reqStr(args, 'email', { max: 120, min: 3 });
    const password = reqStr(args, 'password', { max: 200, min: 8 });
    try {
      const res = await db.query(
        'INSERT INTO staff (name, email, password_hash, role, is_active) VALUES ($1,$2,$3,$4,TRUE) RETURNING *',
        [name, email.toLowerCase(), hashPassword(password), role]
      );
      return { staff: staffRow(res.rows[0]) };
    } catch (e) {
      if (e.code === '23505') fail('A staff account already uses that email', 400);
      throw e;
    }
  },

  async liststaff(args, ctx) {
    const actor = requireStaff(ctx, STAFF_ADMIN);
    checkActorId(args, ctx);
    void actor;
    const res = await db.query('SELECT * FROM staff ORDER BY id');
    return { staff: res.rows.map(staffRow) };
  },

  async updatestaff(args, ctx) {
    const actor = requireStaff(ctx, STAFF_ADMIN);
    checkActorId(args, ctx);
    const staffId = reqInt(args, 'staffId', { min: 1 });
    const target = await db.query('SELECT * FROM staff WHERE id=$1', [staffId]);
    if (!target.rows[0]) fail('Staff account not found', 404);
    const targetRow = target.rows[0];
    const newRole = args.role !== undefined && args.role !== null && args.role !== ''
      ? reqEnum(args, 'role', config.STAFF_ROLES)
      : null;
    if ((targetRow.role === 'owner' || newRole === 'owner') && actor.role !== 'owner') {
      fail('Only an owner can change a role or touch an owner account', 403);
    }
    const sets = [];
    const params = [];
    if (args.isActive !== undefined && args.isActive !== null) {
      params.push(optBool(args, 'isActive', true));
      sets.push(`is_active=$${params.length}`);
    }
    if (args.newPassword !== undefined && args.newPassword !== null && args.newPassword !== '') {
      const pw = reqStr(args, 'newPassword', { max: 200, min: 8 });
      params.push(hashPassword(pw));
      sets.push(`password_hash=$${params.length}`);
    }
    if (newRole) {
      params.push(newRole);
      sets.push(`role=$${params.length}`);
    }
    if (sets.length === 0) return { staff: staffRow(targetRow) };
    params.push(staffId);
    const res = await db.query(
      `UPDATE staff SET ${sets.join(', ')} WHERE id=$${params.length} RETURNING *`,
      params
    );
    return { staff: staffRow(res.rows[0]) };
  },

  // ----- customers -----
  async customerregister(args) {
    const name = reqStr(args, 'name', { max: 80, min: 1 });
    const email = reqStr(args, 'email', { max: 120, min: 3 });
    const password = reqStr(args, 'password', { max: 200, min: 8 });
    const address = optStr(args, 'address', { max: 200 });
    const city = optStr(args, 'city', { max: 60 });
    const phone = optStr(args, 'phone', { max: 30 });
    const postalCode = optStr(args, 'postalCode', { max: 10 });
    const existing = await db.query('SELECT * FROM customers WHERE lower(email)=lower($1)', [email]);
    if (existing.rows[0]) {
      const row = existing.rows[0];
      if (row.password_hash) fail('That email already has a login — sign in instead', 400);
      // Staff added this email without a password: claim the same record.
      const res = await db.query(
        `UPDATE customers SET name=$1, password_hash=$2, address=$3, city=$4, phone=$5, postal_code=$6
         WHERE id=$7 RETURNING *`,
        [name, hashPassword(password), address, city, phone, postalCode, row.id]
      );
      // If the website verified this email's code in the last 24 hours,
      // the new login counts as verified.
      const wasVerified = await verify.applyRecentVerification(email);
      const fresh = await db.query('SELECT * FROM customers WHERE id=$1', [res.rows[0].id]);
      // Welcome email, once per email: only for a real sign-up (Get Started)
      // whose email was just verified. Never blocks sign-up — if sending
      // fails, the account is still created and the failure is only logged.
      if (wasVerified) {
        emails.sendWelcomeEmail(email).catch((e) => {
          // eslint-disable-next-line no-console
          console.error('Welcome email failed (non-fatal):', e.message);
        });
      }
      return { customer: customerRow(fresh.rows[0]) };
    }
    const res = await db.query(
      `INSERT INTO customers (name, email, phone, address, city, postal_code, password_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [name, email.toLowerCase(), phone, address, city, postalCode, hashPassword(password)]
    );
    // If the website verified this email's code in the last 24 hours,
    // the new account counts as verified.
    const wasVerified = await verify.applyRecentVerification(email);
    const fresh = await db.query('SELECT * FROM customers WHERE id=$1', [res.rows[0].id]);
    // Welcome email, once per email: only for a real sign-up (Get Started)
    // whose email was just verified. Never blocks sign-up — if sending
    // fails, the account is still created and the failure is only logged.
    if (wasVerified) {
      emails.sendWelcomeEmail(email).catch((e) => {
        // eslint-disable-next-line no-console
        console.error('Welcome email failed (non-fatal):', e.message);
      });
    }
    return { customer: customerRow(fresh.rows[0]) };
  },

  async customersignin(args) {
    const email = reqStr(args, 'email', { max: 120, min: 3 });
    const password = reqStr(args, 'password', { max: 200, min: 1 });
    const res = await db.query('SELECT * FROM customers WHERE lower(email)=lower($1)', [email]);
    const customer = res.rows[0];
    if (!customer || !customer.password_hash || !verifyPassword(password, customer.password_hash)) {
      fail('Email or password is wrong', 401);
    }
    return { customer: customerRow(customer) };
  },

  async savecustomer(args, ctx) {
    const id = optInt(args, 'id', { min: 1 });
    // A signed-in customer may update their OWN contact details only
    // (name, phone, address, city, postal code, notes). They cannot change
    // their login email or password here, create a new customer, or touch
    // anyone else's record. Staff keep the full form (including new
    // customers and password resets).
    const isSelfCustomer = !!ctx.customer && !!id && ctx.customer.id === id;
    if (ctx.staff) {
      const actor = requireStaff(ctx, STAFF_MANAGE);
      checkActorId(args, ctx);
      void actor;
    } else if (!isSelfCustomer) {
      fail(
        ctx.customer ? 'You can only change your own account' : 'Please sign in first',
        ctx.customer ? 403 : 401
      );
    }
    const name = reqStr(args, 'name', { max: 80, min: 1 });
    const email = optStr(args, 'email', { max: 120 });
    const phone = optStr(args, 'phone', { max: 30 });
    const address = optStr(args, 'address', { max: 200 });
    const city = optStr(args, 'city', { max: 60 });
    const postalCode = optStr(args, 'postalCode', { max: 10 });
    const notes = optStr(args, 'notes', { max: 500 });
    const password = optStr(args, 'password', { max: 200 });
    if (id) {
      if (isSelfCustomer) {
        // Email and password are never touched on the customer path.
        const res = await db.query(
          `UPDATE customers SET name=$1, phone=$2, address=$3, city=$4, postal_code=$5, notes=$6
           WHERE id=$7 RETURNING *`,
          [name, phone, address, city, postalCode, notes, id]
        );
        if (!res.rows[0]) fail('Customer not found', 404);
        return { customer: customerRow(res.rows[0]) };
      }
      const sets = ['name=$1', 'email=$2', 'phone=$3', 'address=$4', 'city=$5', 'postal_code=$6', 'notes=$7'];
      const params = [name, email.toLowerCase(), phone, address, city, postalCode, notes];
      if (password) {
        params.push(hashPassword(password));
        sets.push(`password_hash=$${params.length}`);
      }
      params.push(id);
      const res = await db.query(
        `UPDATE customers SET ${sets.join(', ')} WHERE id=$${params.length} RETURNING *`,
        params
      );
      if (!res.rows[0]) fail('Customer not found', 404);
      return { customer: customerRow(res.rows[0]) };
    }
    try {
      const res = await db.query(
        `INSERT INTO customers (name, email, phone, address, city, postal_code, notes, password_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [
          name,
          email.toLowerCase(),
          phone,
          address,
          city,
          postalCode,
          notes,
          password ? hashPassword(password) : null,
        ]
      );
      return { customer: customerRow(res.rows[0]) };
    } catch (e) {
      if (e.code === '23505') fail('A customer already uses that email', 400);
      throw e;
    }
  },

  async listcustomers(args, ctx) {
    requireStaff(ctx, STAFF_ALL);
    checkActorId(args, ctx);
    const res = await db.query('SELECT * FROM customers ORDER BY id DESC');
    return { customers: res.rows.map(customerRow) };
  },

  // ----- subscriptions -----
  // ----- email verification (customer sign-up) -----
  // Public: the code step runs before the account exists, so no session.
  // The website calls sendverificationcode after the Register form, shows
  // the 6-digit code box, then verifyemailcode. The code itself is never
  // returned here and never logged (see src/verify.js).
  async sendverificationcode(args) {
    return verify.sendVerificationCode(args);
  },
  async verifyemailcode(args) {
    return verify.verifyEmailCode(args);
  },

  // ----- Stripe payments (live) -----
  async createpaymentintent(args, ctx) {
    const { subscription, order } = await loadOwnSubscriptionAndOrder(args, ctx);
    if (order.status === 'confirmed') fail('This order is already paid', 400);
    if (order.status === 'cancelled') fail('This order was cancelled', 400);
    const alreadyPaid = await db.query(
      `SELECT COUNT(*)::int AS n FROM payments
       WHERE order_id=$1 AND status='received'`,
      [order.id]
    );
    if (alreadyPaid.rows[0].n > 0) fail('This order is already paid', 400);
    const stripe = getStripe();
    if (!stripe) {
      fail('Card payments are not set up yet. Ask Bowlful to add the Stripe keys.', 503);
    }
    // Required: the website creates a Stripe payment method from the
    // card first and passes its id, so the first-order deal can be checked
    // against the card's fingerprint BEFORE the amount is fixed. Without a
    // card the deal cannot be checked, so no payment intent is created at
    // all — this stops the same card claiming the deal again under a new
    // email, even through a direct API call.
    const paymentMethodId = optStr(args, 'paymentMethodId', { max: 100 });
    if (!paymentMethodId) {
      fail('Add your card details first, then try again.', 400);
    }
    let cardFingerprint = null;
    try {
      const pm = await stripe.paymentMethods.retrieve(paymentMethodId);
      if (pm && pm.type === 'card' && pm.card && pm.card.fingerprint) {
        cardFingerprint = pm.card.fingerprint;
      }
    } catch (err) {
      throw stripeErrorToApiError(err);
    }
    if (!cardFingerprint) {
      fail('We could not read your card. Please check the card and try again.', 400);
    }
    const total = await computeOrderTotalCents(subscription, cardFingerprint);
    // Automatic renewals need the card SAVED on a Stripe Customer.
    // Before this, checkout never created one, so there was no saved
    // card to charge next week. Create (or reuse) the Stripe Customer
    // now, and setup_future_usage tells Stripe to keep the card the
    // website confirms with, for off-session renewal charges.
    let stripeCustomerId = null;
    try {
      const custRes = await db.query(
        'SELECT name, email, address, city, postal_code, stripe_customer_id FROM customers WHERE id=$1',
        [order.customer_id]
      );
      const cust = custRes.rows[0] || {};
      stripeCustomerId = cust.stripe_customer_id || null;
      if (!stripeCustomerId) {
        const stripeCustomer = await stripe.customers.create({
          email: cust.email || undefined,
          name: cust.name || undefined,
          metadata: { customerId: String(order.customer_id) },
        });
        stripeCustomerId = stripeCustomer.id;
        await db.query('UPDATE customers SET stripe_customer_id = $1 WHERE id = $2', [
          stripeCustomerId,
          order.customer_id,
        ]);
      }
    } catch (err) {
      throw stripeErrorToApiError(err);
    }
    // GST via Stripe Tax (2026-12-31). Calculate first, fail closed:
    // if Stripe Tax errors or returns zero GST for BC, no payment
    // intent is created and nothing is charged without GST.
    const custForTax = await db.query(
      'SELECT address, city, postal_code FROM customers WHERE id=$1',
      [order.customer_id]
    );
    const taxCust = custForTax.rows[0] || {};
    let tax;
    try {
      tax = await calculateTax(stripe, {
        lineItems: [
          { reference: 'plan', amountCents: total.planCents },
          { reference: 'breakfast', amountCents: total.breakfastCents },
          { reference: 'delivery', amountCents: total.deliveryCents },
        ],
        address: {
          line1: taxCust.address || '',
          city: taxCust.city || '',
          postalCode: taxCust.postal_code || '',
        },
      });
    } catch (err) {
      if (err instanceof TaxError) {
        fail('We could not calculate GST for this order, so nothing was charged. Please try again, or email hello@bowlful.ca.', 502);
      }
      throw err;
    }
    let intent;
    try {
      intent = await stripe.paymentIntents.create({
        amount: tax.totalCents,
        currency: 'cad',
        customer: stripeCustomerId,
        setup_future_usage: 'off_session',
        // Linking the calculation makes Stripe record the tax
        // transaction automatically when this payment succeeds.
        hooks: { inputs: { tax: { calculation: tax.calculationId } } },
        description: `Bowlful order #${order.order_ref || order.id}`,
        metadata: {
          orderId: String(order.id),
          subscriptionId: String(subscription.id),
          customerId: String(order.customer_id),
          subtotalCents: String(tax.subtotalCents),
          taxCents: String(tax.taxCents),
          taxCalculationId: tax.calculationId,
        },
      });
    } catch (err) {
      throw stripeErrorToApiError(err);
    }
    return {
      clientSecret: intent.client_secret,
      paymentIntentId: intent.id,
      amountCents: tax.totalCents,
      subtotalCents: tax.subtotalCents,
      taxCents: tax.taxCents,
      firstOrder: total.firstOrder,
      currency: 'cad',
    };
  },
  async confirmpayment(args, ctx) {
    const paymentIntentId = reqStr(args, 'paymentIntentId', { min: 1, max: 100 });
    const stripe = getStripe();
    if (!stripe) {
      fail('Card payments are not set up yet. Ask Bowlful to add the Stripe keys.', 503);
    }
    let intent;
    try {
      intent = await stripe.paymentIntents.retrieve(paymentIntentId);
    } catch (err) {
      throw stripeErrorToApiError(err);
    }
    if (!intent || intent.status !== 'succeeded') {
      fail('That payment has not succeeded yet', 400);
    }
    const meta = intent.metadata || {};
    const orderId = Number(meta.orderId);
    const customerId = Number(meta.customerId);
    if (!orderId || !customerId) fail('That payment is not linked to a Bowlful order', 400);
    requireStaffOrOwnCustomer(args, ctx, customerId, STAFF_MANAGE);
    const orderRes = await db.query('SELECT * FROM orders WHERE id=$1', [orderId]);
    if (!orderRes.rows[0]) fail('Order not found', 404);
    if (orderRes.rows[0].customer_id !== customerId) {
      fail('That payment does not match this order', 400);
    }
    // The card fingerprint lives on the charge, not on the payment intent.
    // A failed lookup must never block recording the payment — the webhook
    // may still capture the fingerprint from its own copy of the charge.
    let cardFingerprint = null;
    if (intent.latest_charge) {
      try {
        const charge = await stripe.charges.retrieve(intent.latest_charge);
        if (charge && charge.payment_method_details && charge.payment_method_details.card) {
          cardFingerprint = charge.payment_method_details.card.fingerprint || null;
        }
      } catch (_) {
        cardFingerprint = null;
      }
    }
    const recorded = await recordStripePayment({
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
        typeof intent.payment_method === 'string' ? intent.payment_method : null,
    });
    return { payment: recorded.payment, order: recorded.order };
  },
  // GST quote for the website order summary, BEFORE the card step, so
  // the summary shows the exact Stripe Tax amount that will be charged
  // (not a hard-coded guess). Creates a Tax Calculation only — no
  // charge, no tax transaction recorded. firstOrder is the site's
  // best knowledge at summary time; the card-fingerprint gate at
  // createpaymentintent is still the final word on the deal.
  async gettaxquote(args, ctx) {
    if (!ctx.customer && !ctx.staff) fail('Please sign in first', 401);
    const mealsPerWeek = reqInt(args, 'mealsPerWeek');
    const cycle = reqEnum(args, 'cycle', config.SUBSCRIPTION_CYCLES);
    const breakfastPerWeek = optInt(args, 'breakfastPerWeek', {
      min: 0,
      max: config.BREAKFAST_MAX_PER_WEEK,
      def: 0,
    });
    const firstOrder = optBool(args, 'firstOrder', false) && mealsPerWeek === 5;
    const postalCode = optStr(args, 'postalCode', { max: 10 });
    const city = optStr(args, 'city', { max: 80 });
    const plan = config.planFor(mealsPerWeek, cycle);
    if (!plan) fail('mealsPerWeek must be 5, 10, 15 or 20', 400);
    const stripe = getStripe();
    if (!stripe) fail('Card payments are not set up yet.', 503);
    const weeks = cycle === '4weeks' ? 4 : 1;
    const planCents = firstOrder
      ? (cycle === '4weeks'
          ? config.FIRST_ORDER_FOUR_WEEK_CENTS
          : config.FIRST_ORDER_WEEKLY_CENTS)
      : plan.priceCents;
    const breakfastCents = breakfastPerWeek * config.BREAKFAST_CENTS_EACH * weeks;
    const deliveryCents = config.DELIVERY_FEE_CENTS * 2 * weeks;
    let tax;
    try {
      tax = await calculateTax(stripe, {
        lineItems: [
          { reference: 'plan', amountCents: planCents },
          { reference: 'breakfast', amountCents: breakfastCents },
          { reference: 'delivery', amountCents: deliveryCents },
        ],
        address: { city, postalCode },
      });
    } catch (err) {
      if (err instanceof TaxError) {
        fail('We could not calculate GST for this order. Please try again, or email hello@bowlful.ca.', 502);
      }
      throw err;
    }
    return {
      subtotalCents: tax.subtotalCents,
      taxCents: tax.taxCents,
      totalCents: tax.totalCents,
      planCents,
      breakfastCents,
      deliveryCents,
      currency: 'cad',
    };
  },
  async createsubscription(args, ctx) {
    const customerId = reqInt(args, 'customerId', { min: 1 });
    // A customer may only subscribe themself; staff may subscribe anyone.
    requireStaffOrOwnCustomer(args, ctx, customerId, STAFF_MANAGE);
    const mealsPerWeek = reqInt(args, 'mealsPerWeek');
    const cycle = reqEnum(args, 'cycle', config.SUBSCRIPTION_CYCLES);
    const breakfastPerWeek = optInt(args, 'breakfastPerWeek', {
      min: 0,
      max: config.BREAKFAST_MAX_PER_WEEK,
      def: 0,
    });
    const startDate = optStr(args, 'startDate', { max: 10 });
    const notes = optStr(args, 'notes', { max: 500 });
    const plan = config.planFor(mealsPerWeek, cycle);
    if (!plan) fail('mealsPerWeek must be 5, 10, 15 or 20', 400);
    const customer = await db.query('SELECT id FROM customers WHERE id=$1', [customerId]);
    if (!customer.rows[0]) fail('Customer not found', 404);
    const res = await db.query(
      `INSERT INTO subscriptions
        (customer_id, meals_per_week, cycle, breakfast_per_week, status, start_date, notes, weekly_cents, four_week_cents)
       VALUES ($1,$2,$3,$4,'active',$5,$6,$7,$8) RETURNING *`,
      [customerId, mealsPerWeek, cycle, breakfastPerWeek, startDate, notes, plan.weeklyCents, plan.fourWeekCents]
    );
    return { subscription: subscriptionRow(res.rows[0]) };
  },

  async listsubscriptions(args, ctx) {
    requireStaff(ctx, STAFF_ALL);
    checkActorId(args, ctx);
    const res = await db.query(
      `SELECT s.*, c.name AS customer_name FROM subscriptions s
       JOIN customers c ON c.id = s.customer_id ORDER BY s.id DESC`
    );
    return { subscriptions: res.rows.map(subscriptionRow) };
  },

  async updatesubscriptionstatus(args, ctx) {
    const subscriptionId = reqInt(args, 'subscriptionId', { min: 1 });
    const status = reqEnum(args, 'status', config.SUBSCRIPTION_STATUSES);
    if (ctx.staff) {
      requireStaff(ctx, STAFF_MANAGE);
      checkActorId(args, ctx);
    } else {
      // A customer may pause / cancel / resume only their own plan.
      if (!ctx.customer) fail('Please sign in first', 401);
      const sub = await db.query('SELECT id, customer_id FROM subscriptions WHERE id=$1', [subscriptionId]);
      if (!sub.rows[0]) fail('Subscription not found', 404);
      if (sub.rows[0].customer_id !== ctx.customer.id) fail('You can only change your own account', 403);
    }
    const res = await db.query(
      'UPDATE subscriptions SET status=$1 WHERE id=$2 RETURNING *',
      [status, subscriptionId]
    );
    if (!res.rows[0]) fail('Subscription not found', 404);
    return { subscription: subscriptionRow(res.rows[0]) };
  },

  // ----- orders & selections -----
  async saveorder(args, ctx) {
    const customerId = reqInt(args, 'customerId', { min: 1 });
    const weekStartDate = reqStr(args, 'weekStartDate', { max: 10, min: 4 });
    const subscriptionId = optInt(args, 'subscriptionId', { min: 1 });
    const status = optEnum(args, 'status', config.ORDER_STATUSES, 'new');
    const notes = optStr(args, 'notes', { max: 500 });
    const id = optInt(args, 'id', { min: 1 });
    if (id) {
      // Updating an existing order: it must belong to the caller.
      const existing = await db.query('SELECT id, customer_id FROM orders WHERE id=$1', [id]);
      if (!existing.rows[0]) fail('Order not found', 404);
      requireStaffOrOwnCustomer(args, ctx, existing.rows[0].customer_id, STAFF_ALL);
      if (ctx.customer && customerId !== ctx.customer.id) {
        fail('You can only change your own account', 403);
      }
      const res = await db.query(
        'UPDATE orders SET status=$1, notes=$2 WHERE id=$3 RETURNING *',
        [status, notes, id]
      );
      if (!res.rows[0]) fail('Order not found', 404);
      const row = await db.query(
        `SELECT o.*, c.name AS customer_name FROM orders o
         JOIN customers c ON c.id = o.customer_id WHERE o.id=$1`,
        [id]
      );
      return { order: orderRow(row.rows[0]) };
    }
    requireStaffOrOwnCustomer(args, ctx, customerId, STAFF_ALL);
    if (subscriptionId) {
      // A subscription attached to a new order must belong to the same customer.
      const sub = await db.query('SELECT id, customer_id FROM subscriptions WHERE id=$1', [subscriptionId]);
      if (!sub.rows[0]) fail('Subscription not found', 404);
      if (ctx.customer && sub.rows[0].customer_id !== ctx.customer.id) {
        fail('You can only change your own account', 403);
      }
    }
    const customer = await db.query('SELECT id FROM customers WHERE id=$1', [customerId]);
    if (!customer.rows[0]) fail('Customer not found', 404);
    const res = await db.query(
      `INSERT INTO orders (customer_id, subscription_id, week_start_date, status, notes, order_ref)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [customerId, subscriptionId, weekStartDate, status, notes, genOrderRef()]
    );
    const row = await db.query(
      `SELECT o.*, c.name AS customer_name FROM orders o
       JOIN customers c ON c.id = o.customer_id WHERE o.id=$1`,
      [res.rows[0].id]
    );
    return { order: orderRow(row.rows[0]) };
  },

  async listorders(args, ctx) {
    requireStaff(ctx, STAFF_ALL);
    checkActorId(args, ctx);
    const res = await db.query(
      `SELECT o.*, c.name AS customer_name FROM orders o
       JOIN customers c ON c.id = o.customer_id
       ORDER BY o.week_start_date DESC, o.id DESC`
    );
    return { orders: res.rows.map(orderRow) };
  },

  async setselection(args, ctx) {
    const orderId = reqInt(args, 'orderId', { min: 1 });
    const menuItemId = reqInt(args, 'menuItemId', { min: 1 });
    const quantity = reqInt(args, 'quantity', { min: 0, max: 50 });
    const batch = reqEnum(args, 'batch', config.ORDER_BATCHES);
    const order = await db.query('SELECT id, customer_id FROM orders WHERE id=$1', [orderId]);
    if (!order.rows[0]) fail('Order not found', 404);
    // Meal picks belong to the order's customer only.
    requireStaffOrOwnCustomer(args, ctx, order.rows[0].customer_id, STAFF_ALL);
    const dish = await db.query('SELECT id FROM menu_items WHERE id=$1', [menuItemId]);
    if (!dish.rows[0]) fail('Dish not found', 404);
    if (quantity === 0) {
      await db.query(
        'DELETE FROM order_selections WHERE order_id=$1 AND menu_item_id=$2 AND batch=$3',
        [orderId, menuItemId, batch]
      );
      return { selection: null };
    }
    const res = await db.query(
      `INSERT INTO order_selections (order_id, menu_item_id, batch, quantity)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (order_id, menu_item_id, batch) DO UPDATE SET quantity=EXCLUDED.quantity
       RETURNING *`,
      [orderId, menuItemId, batch, quantity]
    );
    return {
      selection: {
        id: res.rows[0].id,
        orderId,
        menuItemId,
        batch,
        quantity,
      },
    };
  },

  async listselections(args, ctx) {
    requireStaff(ctx, STAFF_ALL);
    checkActorId(args, ctx);
    const orderId = reqInt(args, 'orderId', { min: 1 });
    const res = await db.query(
      `SELECT s.*, m.name AS dish_name FROM order_selections s
       JOIN menu_items m ON m.id = s.menu_item_id
       WHERE s.order_id=$1 ORDER BY s.batch, m.name`,
      [orderId]
    );
    return {
      selections: res.rows.map((r) => ({
        id: r.id,
        orderId: r.order_id,
        menuItemId: r.menu_item_id,
        dishName: r.dish_name,
        batch: r.batch,
        quantity: r.quantity,
      })),
    };
  },

  async getproduction(args, ctx) {
    requireStaff(ctx, STAFF_KITCHEN_OK);
    checkActorId(args, ctx);
    const res = await db.query(
      `SELECT s.batch, m.id AS menu_item_id, m.name, SUM(s.quantity)::int AS quantity
       FROM order_selections s
       JOIN orders o ON o.id = s.order_id
       JOIN menu_items m ON m.id = s.menu_item_id
       WHERE o.status IN ('new','confirmed','in_kitchen')
       GROUP BY s.batch, m.id, m.name ORDER BY m.name`
    );
    const batches = { sunday: [], wednesday: [] };
    for (const r of res.rows) {
      batches[r.batch].push({ menuItemId: r.menu_item_id, name: r.name, quantity: r.quantity });
    }
    return { batches };
  },

  // ----- deliveries -----
  async savedelivery(args, ctx) {
    const customerId = reqInt(args, 'customerId', { min: 1 });
    // A customer may only create deliveries for themself.
    requireStaffOrOwnCustomer(args, ctx, customerId, STAFF_DRIVER_OK);
    const deliveryDate = reqStr(args, 'deliveryDate', { max: 10, min: 4 });
    const batch = reqEnum(args, 'batch', config.ORDER_BATCHES);
    const address = optStr(args, 'address', { max: 200 });
    const city = optStr(args, 'city', { max: 60 });
    const orderId = optInt(args, 'orderId', { min: 1 });
    const status = optEnum(args, 'status', config.DELIVERY_STATUSES, 'scheduled');
    const driverStaffId = optInt(args, 'driverStaffId', { min: 1 });
    const deliveryFeeCents = optInt(args, 'deliveryFeeCents', { min: 0, max: 100000, def: null });
    const notes = optStr(args, 'notes', { max: 500 });
    const id = optInt(args, 'id', { min: 1 });
    const customer = await db.query('SELECT id FROM customers WHERE id=$1', [customerId]);
    if (!customer.rows[0]) fail('Customer not found', 404);
    if (orderId) {
      // A delivery attached to an order must be for the caller's own order.
      const ord = await db.query('SELECT id, customer_id FROM orders WHERE id=$1', [orderId]);
      if (!ord.rows[0]) fail('Order not found', 404);
      if (ctx.customer && ord.rows[0].customer_id !== ctx.customer.id) {
        fail('You can only change your own account', 403);
      }
    }
    const fee = deliveryFeeCents === null ? config.DELIVERY_FEE_CENTS : deliveryFeeCents;
    if (id) {
      // Updating an existing delivery: it must belong to the caller.
      const existing = await db.query('SELECT id, customer_id FROM deliveries WHERE id=$1', [id]);
      if (!existing.rows[0]) fail('Delivery not found', 404);
      if (ctx.customer && existing.rows[0].customer_id !== ctx.customer.id) {
        fail('You can only change your own account', 403);
      }
      const res = await db.query(
        `UPDATE deliveries SET customer_id=$1, delivery_date=$2, batch=$3, address=$4, city=$5,
          order_id=$6, status=$7, driver_staff_id=$8, delivery_fee_cents=$9, notes=$10
         WHERE id=$11 RETURNING *`,
        [customerId, deliveryDate, batch, address, city, orderId, status, driverStaffId, fee, notes, id]
      );
      if (!res.rows[0]) fail('Delivery not found', 404);
      const row = await withCustomerName('deliveries', res.rows[0].id);
      return { delivery: deliveryRow(row) };
    }
    const res = await db.query(
      `INSERT INTO deliveries
        (customer_id, order_id, delivery_date, batch, address, city, status, driver_staff_id, delivery_fee_cents, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [customerId, orderId, deliveryDate, batch, address, city, status, driverStaffId, fee, notes]
    );
    const row = await withCustomerName('deliveries', res.rows[0].id);
    return { delivery: deliveryRow(row) };
  },

  async listdeliveries(args, ctx) {
    requireStaff(ctx, STAFF_DRIVER_OK);
    checkActorId(args, ctx);
    const res = await db.query(
      `SELECT d.*, c.name AS customer_name FROM deliveries d
       JOIN customers c ON c.id = d.customer_id
       ORDER BY d.delivery_date, d.id`
    );
    const loopIndex = (city) => {
      const i = config.DELIVERY_LOOP.findIndex((c) => c.toLowerCase() === String(city || '').toLowerCase());
      return i === -1 ? config.DELIVERY_LOOP.length : i;
    };
    const rows = res.rows.sort(
      (a, b) => loopIndex(a.city) - loopIndex(b.city) || String(a.delivery_date).localeCompare(String(b.delivery_date))
    );
    return { deliveries: rows.map(deliveryRow) };
  },

  // ----- payments & overview -----
  async savepayment(args, ctx) {
    requireStaff(ctx, STAFF_ADMIN);
    checkActorId(args, ctx);
    const customerId = reqInt(args, 'customerId', { min: 1 });
    const amountCents = reqInt(args, 'amountCents', { min: 1, max: 100000000 });
    const method = reqEnum(args, 'method', config.PAYMENT_METHODS);
    const status = optEnum(args, 'status', config.PAYMENT_STATUSES, 'pending');
    const paidDate = optStr(args, 'paidDate', { max: 10 });
    const notes = optStr(args, 'notes', { max: 500 });
    const id = optInt(args, 'id', { min: 1 });
    const customer = await db.query('SELECT id FROM customers WHERE id=$1', [customerId]);
    if (!customer.rows[0]) fail('Customer not found', 404);
    if (id) {
      const res = await db.query(
        'UPDATE payments SET status=$1 WHERE id=$2 RETURNING *',
        [status, id]
      );
      if (!res.rows[0]) fail('Payment not found', 404);
      const row = await withCustomerName('payments', res.rows[0].id);
      return { payment: paymentRow(row) };
    }
    const res = await db.query(
      `INSERT INTO payments (customer_id, amount_cents, method, status, paid_date, notes)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [customerId, amountCents, method, status, paidDate, notes]
    );
    const row = await withCustomerName('payments', res.rows[0].id);
    return { payment: paymentRow(row) };
  },

  async listpayments(args, ctx) {
    requireStaff(ctx, STAFF_ADMIN);
    checkActorId(args, ctx);
    const res = await db.query(
      `SELECT p.*, c.name AS customer_name FROM payments p
       JOIN customers c ON c.id = p.customer_id ORDER BY p.id DESC`
    );
    return { payments: res.rows.map(paymentRow) };
  },

  async getoverview(args, ctx) {
    requireStaff(ctx, STAFF_ADMIN);
    checkActorId(args, ctx);
    const [customers, subs, orders, deliveries, money] = await Promise.all([
      db.query('SELECT COUNT(*)::int AS n FROM customers'),
      db.query("SELECT COUNT(*)::int AS n FROM subscriptions WHERE status='active'"),
      db.query('SELECT COUNT(*)::int AS n FROM orders'),
      db.query("SELECT COUNT(*)::int AS n FROM deliveries WHERE status IN ('scheduled','out')"),
      db.query("SELECT COALESCE(SUM(amount_cents),0)::int AS n FROM payments WHERE status='received'"),
    ]);
    // GST collected (for Vishav's remittance): all-time + this Pacific
    // calendar month. Only received payments with recorded tax count.
    const monthStart = billing.pacificToday().slice(0, 8) + '01';
    const [gstAll, gstMonth] = await Promise.all([
      db.query("SELECT COALESCE(SUM(tax_cents),0)::int AS n FROM payments WHERE status='received' AND tax_cents IS NOT NULL"),
      db.query("SELECT COALESCE(SUM(tax_cents),0)::int AS n FROM payments WHERE status='received' AND tax_cents IS NOT NULL AND paid_date >= $1", [monthStart]),
    ]);
    return {
      customers: customers.rows[0].n,
      activeSubscriptions: subs.rows[0].n,
      orders: orders.rows[0].n,
      upcomingDeliveries: deliveries.rows[0].n,
      moneyReceivedCents: money.rows[0].n,
      gstCollectedCents: gstAll.rows[0].n,
      gstCollectedThisMonthCents: gstMonth.rows[0].n,
    };
  },

  async getcustomerportal(args, ctx) {
    const customerId = reqInt(args, 'customerId', { min: 1 });
    if (ctx.customer) {
      if (ctx.customer.id !== customerId) fail('You can only see your own account', 403);
    } else if (ctx.staff) {
      // Staff (e.g. support) may view a customer portal.
      requireStaff(ctx, STAFF_MANAGE);
    } else {
      fail('Please sign in first', 401);
    }
    const customer = await db.query('SELECT * FROM customers WHERE id=$1', [customerId]);
    if (!customer.rows[0]) fail('Customer not found', 404);
    const [subs, orders, deliveries] = await Promise.all([
      db.query('SELECT * FROM subscriptions WHERE customer_id=$1 ORDER BY id DESC', [customerId]),
      db.query(
        `SELECT o.*, c.name AS customer_name FROM orders o
         JOIN customers c ON c.id = o.customer_id
         WHERE o.customer_id=$1 ORDER BY o.week_start_date DESC, o.id DESC`,
        [customerId]
      ),
      db.query(
        `SELECT d.*, c.name AS customer_name FROM deliveries d
         JOIN customers c ON c.id = d.customer_id
         WHERE d.customer_id=$1 ORDER BY d.delivery_date DESC, d.id DESC`,
        [customerId]
      ),
    ]);
    return {
      customer: customerRow(customer.rows[0]),
      subscriptions: subs.rows.map(subscriptionRow),
      orders: orders.rows.map(orderRow),
      deliveries: deliveries.rows.map(deliveryRow),
    };
  },

  // ----- setup & seeds -----
  async finishdatabasesetup(args, ctx) {
    const actor = requireOwner(ctx);
    checkActorId(args, ctx);
    const newPassword = reqStr(args, 'newPassword', { max: 200, min: 8 });
    await db.query('UPDATE staff SET password_hash=$1 WHERE id=$2', [hashPassword(newPassword), actor.id]);
    const menuItems = await seed.seedMenu();
    await seed.seedAutomations();
    return { ok: true, menuItems };
  },

  async seedmenu(args, ctx) {
    requireStaff(ctx, STAFF_KITCHEN_OK);
    checkActorId(args, ctx);
    const menuItems = await seed.seedMenu();
    return { menuItems };
  },

  async seedcontentblocks(args, ctx) {
    requireStaff(ctx, STAFF_MANAGE);
    checkActorId(args, ctx);
    const { added, total } = await seed.seedContentBlocks();
    await seed.seedAutomations();
    return { added, contentBlocks: total };
  },

  // ----- menu -----
  async listmenuitems(args, ctx) {
    requireStaff(ctx, STAFF_KITCHEN_OK);
    checkActorId(args, ctx);
    const res = await db.query('SELECT * FROM menu_items ORDER BY kind, week_number NULLS LAST, name');
    return { menuItems: res.rows.map((r) => menuItemRow(r, true)) };
  },

  async savemenuitem(args, ctx) {
    requireStaff(ctx, STAFF_KITCHEN_OK);
    checkActorId(args, ctx);
    const name = reqStr(args, 'name', { max: 120, min: 1 });
    const kind = reqEnum(args, 'kind', config.DISH_KINDS);
    const dishType = optStr(args, 'dishType', { max: 40 });
    if (dishType && !config.DISH_TYPES.includes(dishType)) {
      fail(`dishType must be one of: ${config.DISH_TYPES.join(', ')}`, 400);
    }
    const weekNumber = optInt(args, 'weekNumber', { min: 1, max: 4 });
    const calories = optInt(args, 'calories', { min: 0, max: 5000 });
    const proteinG = optInt(args, 'proteinG', { min: 0, max: 500 });
    const carbsG = optInt(args, 'carbsG', { min: 0, max: 500 });
    const fatG = optInt(args, 'fatG', { min: 0, max: 500 });
    const ingredients = optStr(args, 'ingredients', { max: 2000 });
    const notes = optStr(args, 'notes', { max: 500 });
    const isActive = optBool(args, 'isActive', true);
    const removePhoto = optBool(args, 'removePhoto', false);
    const id = optInt(args, 'id', { min: 1 });

    let photoMime = null;
    let photoData = null;
    let photoTouched = false;
    if (args.photo !== undefined && args.photo !== null) {
      const photo = args.photo;
      if (typeof photo !== 'object' || typeof photo.dataBase64 !== 'string' || typeof photo.mimeType !== 'string') {
        fail('photo must be { dataBase64, mimeType }', 400);
      }
      if (!config.PHOTO_MIME_TYPES.includes(photo.mimeType)) {
        fail('Photo must be JPEG, PNG or WebP', 400);
      }
      if (photo.dataBase64.length > config.MAX_PHOTO_BASE64) fail('Photo is too large', 400);
      photoMime = photo.mimeType;
      photoData = Buffer.from(photo.dataBase64, 'base64');
      photoTouched = true;
    }

    if (id) {
      const sets = [
        'name=$1', 'kind=$2', 'dish_type=$3', 'week_number=$4', 'calories=$5',
        'protein_g=$6', 'carbs_g=$7', 'fat_g=$8', 'ingredients=$9', 'notes=$10', 'is_active=$11',
      ];
      const params = [name, kind, dishType, weekNumber, calories, proteinG, carbsG, fatG, ingredients, notes, isActive];
      if (removePhoto) {
        sets.push('photo_mime=NULL', 'photo_data=NULL');
      } else if (photoTouched) {
        params.push(photoMime, photoData);
        sets.push(`photo_mime=$${params.length - 1}`, `photo_data=$${params.length}`);
      }
      params.push(id);
      const res = await db.query(
        `UPDATE menu_items SET ${sets.join(', ')} WHERE id=$${params.length} RETURNING *`,
        params
      );
      if (!res.rows[0]) fail('Dish not found', 404);
      return { menuItem: menuItemRow(res.rows[0], true) };
    }
    const res = await db.query(
      `INSERT INTO menu_items
        (name, kind, dish_type, week_number, calories, protein_g, carbs_g, fat_g,
         ingredients, notes, photo_mime, photo_data, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [name, kind, dishType, weekNumber, calories, proteinG, carbsG, fatG, ingredients, notes, photoMime, photoData, isActive]
    );
    return { menuItem: menuItemRow(res.rows[0], true) };
  },

  // ----- website content blocks -----
  async listcontentblocks(args, ctx) {
    requireStaff(ctx, STAFF_MANAGE);
    checkActorId(args, ctx);
    const res = await db.query('SELECT * FROM content_blocks ORDER BY sort_order, id');
    return { contentBlocks: res.rows.map(contentBlockRow) };
  },

  async savecontentblock(args, ctx) {
    requireStaff(ctx, STAFF_MANAGE);
    checkActorId(args, ctx);
    const blockKey = reqStr(args, 'blockKey', { max: 60, min: 1 });
    const title = reqStr(args, 'title', { max: 120, min: 1 });
    const body = optStr(args, 'body', { max: 4000 });
    const section = optStr(args, 'section', { max: 80 });
    const imageNote = optStr(args, 'imageNote', { max: 1000 });
    const previewArea = optStr(args, 'previewArea', { max: 20 });
    const sortOrder = optInt(args, 'sortOrder', { min: 0, max: 9999, def: 0 });
    const id = optInt(args, 'id', { min: 1 });
    if (id) {
      const res = await db.query(
        `UPDATE content_blocks SET block_key=$1, title=$2, body=$3, section=$4,
          image_note=$5, preview_area=$6, sort_order=$7 WHERE id=$8 RETURNING *`,
        [blockKey, title, body, section, imageNote, previewArea, sortOrder, id]
      );
      if (!res.rows[0]) fail('Content block not found', 404);
      return { contentBlock: contentBlockRow(res.rows[0]) };
    }
    const res = await db.query(
      `INSERT INTO content_blocks (block_key, title, body, section, image_note, preview_area, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (block_key) DO UPDATE SET title=EXCLUDED.title, body=EXCLUDED.body,
         section=EXCLUDED.section, image_note=EXCLUDED.image_note,
         preview_area=EXCLUDED.preview_area, sort_order=EXCLUDED.sort_order
       RETURNING *`,
      [blockKey, title, body, section, imageNote, previewArea, sortOrder]
    );
    return { contentBlock: contentBlockRow(res.rows[0]) };
  },

  // ----- promotions -----
  async listpromotions(args, ctx) {
    requireStaff(ctx, STAFF_MANAGE);
    checkActorId(args, ctx);
    const res = await db.query('SELECT * FROM promotions ORDER BY id DESC');
    return { promotions: res.rows.map(promotionRow) };
  },

  async savepromotion(args, ctx) {
    requireStaff(ctx, STAFF_MANAGE);
    checkActorId(args, ctx);
    const name = reqStr(args, 'name', { max: 120, min: 1 });
    const code = optStr(args, 'code', { max: 40 });
    const description = optStr(args, 'description', { max: 1000 });
    const discountType = optEnum(args, 'discountType', config.PROMOTION_TYPES, 'percent');
    const discountValue = optInt(args, 'discountValue', { min: 0, max: 1000000, def: 0 });
    const startDate = optStr(args, 'startDate', { max: 10 });
    const endDate = optStr(args, 'endDate', { max: 10 });
    const isActive = optBool(args, 'isActive', true);
    const id = optInt(args, 'id', { min: 1 });
    if (id) {
      const res = await db.query(
        `UPDATE promotions SET name=$1, code=$2, description=$3, discount_type=$4,
          discount_value=$5, start_date=$6, end_date=$7, is_active=$8 WHERE id=$9 RETURNING *`,
        [name, code, description, discountType, discountValue, startDate, endDate, isActive, id]
      );
      if (!res.rows[0]) fail('Promotion not found', 404);
      return { promotion: promotionRow(res.rows[0]) };
    }
    const res = await db.query(
      `INSERT INTO promotions (name, code, description, discount_type, discount_value, start_date, end_date, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [name, code, description, discountType, discountValue, startDate, endDate, isActive]
    );
    return { promotion: promotionRow(res.rows[0]) };
  },

  async setpromotionactive(args, ctx) {
    requireStaff(ctx, STAFF_MANAGE);
    checkActorId(args, ctx);
    const promotionId = reqInt(args, 'promotionId', { min: 1 });
    const isActive = args.isActive === true || args.isActive === 'true';
    if (args.isActive === undefined || args.isActive === null) fail('isActive is required', 400);
    const res = await db.query(
      'UPDATE promotions SET is_active=$1 WHERE id=$2 RETURNING *',
      [isActive, promotionId]
    );
    if (!res.rows[0]) fail('Promotion not found', 404);
    return { promotion: promotionRow(res.rows[0]) };
  },

  // ----- email centre (queued only — nothing ever sends from this app) -----
  async getemailcenter(args, ctx) {
    requireStaff(ctx, STAFF_MANAGE);
    checkActorId(args, ctx);
    const [autos, campaigns, outbox] = await Promise.all([
      db.query('SELECT * FROM email_automations ORDER BY id'),
      db.query('SELECT * FROM email_campaigns ORDER BY id DESC'),
      db.query('SELECT * FROM email_outbox ORDER BY id DESC LIMIT 200'),
    ]);
    // Friday no-picks audience: customers with an active subscription whose
    // order for the current week is missing or has no meal selections.
    const noPicks = await fridayNoPickCustomers();
    return {
      automations: autos.rows.map((r) => ({
        id: r.id,
        key: r.key,
        subjectTemplate: r.subject_template,
        bodyTemplate: r.body_template,
        isActive: r.is_active,
      })),
      campaigns: campaigns.rows.map((r) => ({
        id: r.id,
        subject: r.subject,
        body: r.body,
        audience: r.audience,
        automationKey: r.automation_key || '',
        promotionId: r.promotion_id,
        status: r.status,
        createdAt: r.created_at,
      })),
      outbox: outbox.rows.map((r) => ({
        id: r.id,
        campaignId: r.campaign_id,
        customerId: r.customer_id,
        email: r.email,
        status: r.status,
      })),
      fridayNoPicks: noPicks.map(customerRow),
    };
  },

  async queuecampaign(args, ctx) {
    requireStaff(ctx, STAFF_MANAGE);
    checkActorId(args, ctx);
    const subject = reqStr(args, 'subject', { max: 200, min: 1 });
    const audience = reqEnum(args, 'audience', config.EMAIL_AUDIENCES);
    const body = optStr(args, 'body', { max: 4000 });
    const automationKey = optStr(args, 'automationKey', { max: 60 });
    const promotionId = optInt(args, 'promotionId', { min: 1 });
    let recipients;
    if (audience === 'all_customers') {
      recipients = await db.query("SELECT id, email FROM customers WHERE email <> '' ORDER BY id");
    } else if (audience === 'active_subscribers') {
      recipients = await db.query(
        `SELECT DISTINCT c.id, c.email FROM customers c
         JOIN subscriptions s ON s.customer_id = c.id AND s.status = 'active'
         WHERE c.email <> '' ORDER BY c.id`
      );
    } else {
      const noPicks = await fridayNoPickCustomers();
      recipients = { rows: noPicks.filter((c) => c.email && c.email !== '') };
    }
    const campaign = await db.query(
      `INSERT INTO email_campaigns (subject, body, audience, automation_key, promotion_id, status)
       VALUES ($1,$2,$3,$4,$5,'queued') RETURNING *`,
      [subject, body, audience, automationKey, promotionId]
    );
    const campaignId = campaign.rows[0].id;
    for (const r of recipients.rows) {
      await db.query(
        'INSERT INTO email_outbox (campaign_id, customer_id, email, status) VALUES ($1,$2,$3,\'queued\')',
        [campaignId, r.id, r.email]
      );
    }
    return {
      campaign: {
        id: campaignId,
        subject,
        body,
        audience,
        automationKey,
        promotionId,
        status: 'queued',
      },
      queued: recipients.rows.length,
    };
  },

  async saveautomation(args, ctx) {
    requireStaff(ctx, STAFF_MANAGE);
    checkActorId(args, ctx);
    const id = reqInt(args, 'id', { min: 1 });
    const subjectTemplate = reqStr(args, 'subjectTemplate', { max: 200, min: 1 });
    const bodyTemplate = optStr(args, 'bodyTemplate', { max: 4000 });
    const isActive = optBool(args, 'isActive', true);
    const res = await db.query(
      `UPDATE email_automations SET subject_template=$1, body_template=$2, is_active=$3
       WHERE id=$4 RETURNING *`,
      [subjectTemplate, bodyTemplate, isActive, id]
    );
    if (!res.rows[0]) fail('Automation not found', 404);
    return {
      automation: {
        id: res.rows[0].id,
        key: res.rows[0].key,
        subjectTemplate: res.rows[0].subject_template,
        bodyTemplate: res.rows[0].body_template,
        isActive: res.rows[0].is_active,
      },
    };
  },

  // ----- factory reset -----
  async reseteverything(args, ctx) {
    const actor = requireOwner(ctx);
    checkActorId(args, ctx);
    const confirmText = reqStr(args, 'confirmText', { max: 50, min: 1 });
    if (confirmText !== 'RESET EVERYTHING') {
      fail('Type RESET EVERYTHING to confirm the reset', 400);
    }
    void actor;
    // One TRUNCATE per table (a single multi-table TRUNCATE is valid
    // Postgres, but per-table keeps the local test emulator happy too).
    const tables = [
      'billing_charges',
      'email_verification_codes',
      'verified_emails',
      'email_send_log',
      'email_outbox',
      'email_campaigns',
      'email_automations',
      'content_blocks',
      'promotions',
      'payments',
      'deliveries',
      'order_selections',
      'orders',
      'subscriptions',
      'menu_items',
      'customers',
      'staff',
    ];
    for (const table of tables) {
      await db.query(`TRUNCATE ${table} RESTART IDENTITY CASCADE`);
    }
    return { ok: true };
  },
};

async function withCustomerName(table, id) {
  const alias = table === 'deliveries' ? 'd' : 'p';
  const res = await db.query(
    `SELECT ${alias}.*, c.name AS customer_name FROM ${table} ${alias}
     JOIN customers c ON c.id = ${alias}.customer_id WHERE ${alias}.id=$1`,
    [id]
  );
  return res.rows[0];
}

module.exports = { ACTIONS, PUBLIC_ACTIONS, ApiError, recordStripePayment, computeOrderTotalCents, fridayNoPickCustomers };
