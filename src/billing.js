'use strict';
/**
 * Automatic renewal billing (Bowlful).
 *
 * Called by GitHub Actions every day at 00:30 Pacific (08:30 UTC in
 * winter, 01:30 Pacific in summer — GitHub cron does not shift for DST)
 * through POST /api/auto-billing in server.js. The endpoint is protected
 * by the same FRIDAY_CRON_SECRET as the Friday reminder, so there is no
 * new secret to set up.
 *
 * Atal's billing rules (2026-12-11):
 * - WEEKLY plans: charged at signup for the first week, then charged
 *   every FRIDAY for the next week, whatever day they signed up. The
 *   Friday charge runs at 00:30 Pacific early Saturday, right after
 *   the Friday 11:59 PM meal-pick deadline, so nobody is charged and
 *   then pauses before the deadline. (The charge therefore lands in
 *   the first half hour of Saturday Pacific — see README.) This is
 *   implemented by making a weekly charge due only when its Friday
 *   charge date is strictly BEFORE today (timing fix 2026-12-11;
 *   before that, a plain <= fired on Friday's own 00:30 run, about
 *   23.5 hours before the deadline).
 * - MONTHLY (4-week) plans: charged on the same day of the month
 *   minus one day. Paid December 11 -> next charge January 10, then
 *   February 10, March 10, and so on (the anchor is the day of the
 *   FIRST payment; it does not drift earlier every month). Month-end
 *   rule: the charge day is min(anchor day, days in that month) - 1,
 *   so paid January 31 -> February 27 (the day before Feb 28), then
 *   March 30, April 29.
 * - Paused and cancelled subscriptions are skipped entirely.
 * - Full plan price every renewal (the first-order deal is first
 *   order only) + delivery ($5/week, $20 per 4 weeks) + breakfast
 *   add-on ($5.99 each) when the plan has it.
 * - Decline: recorded as a failed payment in the dashboard, NO food
 *   order is created, next_billing_date does not move. One attempt
 *   per run; a failed period is retried on a later run (not sooner
 *   than 20 hours after the last attempt, unless a single-subscription
 *   manual run asks for it).
 *
 * No double-charge, ever — three layers:
 *   1. billing_charges has UNIQUE (subscription_id, period_start):
 *      one row per subscription per billing period, claimed BEFORE
 *      Stripe is called.
 *   2. The Stripe PaymentIntent is created with an idempotency key
 *      of bowlful-auto-billing-<subscriptionId>-<periodStart>, so
 *      even a crash-and-retry cannot create a second charge.
 *   3. If an order for that week already has a received payment
 *      (customer paid at checkout), the subscription is skipped and
 *      its next billing date is moved past that week.
 *
 * Saved cards: checkout (createpaymentintent in src/actions.js) now
 * creates a Stripe Customer and sets setup_future_usage, so the card
 * is saved for off-session renewal charges. Customers who paid BEFORE
 * this change have no saved card on file — they are reported as
 * no_saved_card and skipped, never charged. They get a saved card
 * the next time they check out on the website.
 *
 * Dry run: runAutoBilling({ dryRun: true }) reports exactly who
 * would be charged, their plan type, charge date and amount, and
 * writes NOTHING (no charges, no database rows).
 */
const config = require('./config');
const db = require('./db');
const { getStripe } = require('./stripe');
const { calculateTax, TaxError } = require('./tax');

// ---------------------------------------------------------------- dates
// All billing dates are Pacific calendar dates (YYYY-MM-DD), because
// that is the customer's day. Render servers run in UTC, so "today"
// must be computed in America/Vancouver, never from the server clock.
function pacificToday(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Vancouver',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now || new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function parseDate(s) {
  const [y, m, d] = String(s).split('-').map(Number);
  return { y, m, d };
}
function fmtDate(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function addDays(dateStr, days) {
  const { y, m, d } = parseDate(dateStr);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return fmtDate(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// Monthly rule: same day next month minus one day, anchored on the
// first payment's day of month. Paid Dec 11 -> Jan 10 -> Feb 10.
// Paid Jan 31 -> Feb 27 -> Mar 30 -> Apr 29.
function nextMonthlyChargeDate(fromDateStr, anchorDay) {
  const { y, m } = parseDate(fromDateStr);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const day = Math.min(anchorDay, daysInMonth(ny, nm)) - 1;
  return fmtDate(ny, nm, Math.max(day, 1));
}

// Weekly rule: the charge lands on the Friday before the Monday the
// food week starts (period Monday - 3 days).
function fridayBeforeMonday(periodMonday) {
  return addDays(periodMonday, -3);
}

// What the next charge is, given a period that has just been paid for.
// Used at first checkout (src/actions.js) and after every renewal.
function nextBillingAfterPaidPeriod({ cycle, paidPeriodMonday, paymentDatePacific, anchorDay }) {
  if (cycle === '4weeks') {
    return {
      nextPeriodStart: addDays(paidPeriodMonday, 28),
      nextBillingDate: nextMonthlyChargeDate(paymentDatePacific, anchorDay),
      billingAnchorDay: anchorDay,
    };
  }
  const nextPeriodStart = addDays(paidPeriodMonday, 7);
  return {
    nextPeriodStart,
    nextBillingDate: fridayBeforeMonday(nextPeriodStart),
    billingAnchorDay: anchorDay || null,
  };
}

function renewalTotalCents(subscription) {
  const plan = config.planFor(subscription.meals_per_week, subscription.cycle);
  if (!plan) return null;
  const weeks = subscription.cycle === '4weeks' ? 4 : 1;
  const planCents = plan.priceCents; // full price — deal is first order only
  const breakfastCents =
    (subscription.breakfast_per_week || 0) * config.BREAKFAST_CENTS_EACH * weeks;
  const deliveryCents = config.DELIVERY_FEE_CENTS * 2 * weeks;
  return {
    amountCents: planCents + breakfastCents + deliveryCents,
    planCents,
    breakfastCents,
    deliveryCents,
  };
}

function genOrderRef() {
  return `BWL-${1000 + Math.floor(Math.random() * 9000)}`;
}

// ------------------------------------------------- due-date derivation
// Subscriptions created before auto-billing have no next_billing_date.
// Derive it from their payment history: the latest received payment
// tells us the last paid period; the earliest tells us the monthly
// anchor day. A subscription that has never paid is never charged
// here — its first charge happens at website checkout.
async function deriveNextBilling(subscription) {
  const res = await db.query(
    `SELECT p.paid_date, o.week_start_date
       FROM payments p
       LEFT JOIN orders o ON o.id = p.order_id
      WHERE p.customer_id = $1 AND p.status = 'received'
        AND o.subscription_id = $2
      ORDER BY p.id ASC`,
    [subscription.customer_id, subscription.id]
  );
  const paid = res.rows.filter((r) => r.week_start_date);
  if (paid.length === 0) return null;
  const first = paid[0];
  const last = paid[paid.length - 1];
  const anchorDay =
    subscription.billing_anchor_day ||
    (first.paid_date ? parseDate(first.paid_date).d : null);
  // Walk forward from the first paid period, one cycle per received
  // payment, so the next period is the first unpaid one.
  let periodMonday = first.week_start_date;
  let chargeDate = first.paid_date || first.week_start_date;
  for (let i = 0; i < paid.length; i += 1) {
    const next = nextBillingAfterPaidPeriod({
      cycle: subscription.cycle,
      paidPeriodMonday: periodMonday,
      paymentDatePacific: chargeDate,
      anchorDay,
    });
    periodMonday = next.nextPeriodStart;
    chargeDate = next.nextBillingDate;
  }
  void last;
  return {
    nextPeriodStart: periodMonday,
    nextBillingDate: chargeDate,
    billingAnchorDay: anchorDay,
    derived: true,
  };
}

async function nextBillingFor(subscription) {
  if (subscription.next_billing_date && subscription.next_period_start) {
    return {
      nextPeriodStart: subscription.next_period_start,
      nextBillingDate: subscription.next_billing_date,
      billingAnchorDay: subscription.billing_anchor_day || null,
      derived: false,
    };
  }
  return deriveNextBilling(subscription);
}

// ------------------------------------------------------------- recording
async function findOrCreateRenewalOrder(subscription, periodStart) {
  const existing = await db.query(
    `SELECT * FROM orders
      WHERE subscription_id = $1 AND week_start_date = $2
      ORDER BY id ASC LIMIT 1`,
    [subscription.id, periodStart]
  );
  if (existing.rows[0]) return existing.rows[0];
  const weeksLabel = subscription.cycle === '4weeks' ? '4-week plan' : 'weekly plan';
  const res = await db.query(
    `INSERT INTO orders (customer_id, subscription_id, week_start_date, status, notes, order_ref)
     VALUES ($1,$2,$3,'confirmed',$4,$5) RETURNING *`,
    [
      subscription.customer_id,
      subscription.id,
      periodStart,
      `Automatic renewal — ${weeksLabel}, week of ${periodStart}`,
      genOrderRef(),
    ]
  );
  return res.rows[0];
}

async function ensureDeliveries(subscription, customer, order, periodStart) {
  const weeks = subscription.cycle === '4weeks' ? 4 : 1;
  for (let w = 0; w < weeks; w += 1) {
    const monday = addDays(periodStart, w * 7);
    const drops = [
      { batch: 'sunday', date: addDays(monday, -1) }, // Sunday evening
      { batch: 'wednesday', date: addDays(monday, 2) }, // Wednesday early morning
    ];
    for (const drop of drops) {
      const existing = await db.query(
        `SELECT id FROM deliveries
          WHERE customer_id = $1 AND delivery_date = $2 AND batch = $3
          LIMIT 1`,
        [subscription.customer_id, drop.date, drop.batch]
      );
      if (existing.rows[0]) continue;
      await db.query(
        `INSERT INTO deliveries
           (customer_id, order_id, delivery_date, batch, address, city, status, delivery_fee_cents, notes)
         VALUES ($1,$2,$3,$4,$5,$6,'scheduled',$7,$8)`,
        [
          subscription.customer_id,
          order.id,
          drop.date,
          drop.batch,
          customer.address || '',
          customer.city || '',
          config.DELIVERY_FEE_CENTS,
          'Automatic renewal delivery',
        ]
      );
    }
  }
}

async function recordRenewalSuccess({ subscription, customer, periodStart, amountCents, intent, tax }) {
  const order = await findOrCreateRenewalOrder(subscription, periodStart);
  let cardFingerprint = null;
  const charge =
    intent.charges && intent.charges.data && intent.charges.data[0];
  if (charge && charge.payment_method_details && charge.payment_method_details.card) {
    cardFingerprint = charge.payment_method_details.card.fingerprint || null;
  }
  const existingPayment = await db.query(
    'SELECT id FROM payments WHERE stripe_payment_intent_id = $1',
    [intent.id]
  );
  if (!existingPayment.rows[0]) {
    await db.query(
      `INSERT INTO payments
         (customer_id, amount_cents, method, status, paid_date, notes,
          stripe_payment_intent_id, order_id, card_fingerprint, was_first_order,
          subtotal_cents, tax_cents, tax_calculation_id)
       VALUES ($1,$2,'stripe','received',$3,$4,$5,$6,$7,FALSE,$8,$9,$10)`,
      [
        subscription.customer_id,
        amountCents,
        pacificToday(),
        `Automatic renewal for order #${order.order_ref || order.id} (week of ${periodStart})`,
        intent.id,
        order.id,
        cardFingerprint,
        tax ? tax.subtotalCents : null,
        tax ? tax.taxCents : null,
        tax ? tax.calculationId : null,
      ]
    );
  }
  await db.query(`UPDATE orders SET status = 'confirmed' WHERE id = $1`, [order.id]);
  await ensureDeliveries(subscription, customer, order, periodStart);
  return order;
}

async function recordRenewalFailure({ subscription, periodStart, amountCents, intentId, errorMessage }) {
  // A failed payment row is how the decline shows in the dashboard
  // Money section. No order is created — no food until payment clears.
  if (intentId) {
    const existing = await db.query(
      'SELECT id FROM payments WHERE stripe_payment_intent_id = $1',
      [intentId]
    );
    if (existing.rows[0]) return;
  }
  await db.query(
    `INSERT INTO payments
       (customer_id, amount_cents, method, status, paid_date, notes,
        stripe_payment_intent_id, order_id, was_first_order)
     VALUES ($1,$2,'stripe','failed',$3,$4,$5,NULL,FALSE)`,
    [
      subscription.customer_id,
      amountCents,
      pacificToday(),
      `Automatic renewal DECLINED (week of ${periodStart}): ${errorMessage}`,
      intentId || null,
    ]
  );
}

async function advanceNextBilling(subscription, periodStart, chargeDate, anchorDay) {
  const next = nextBillingAfterPaidPeriod({
    cycle: subscription.cycle,
    paidPeriodMonday: periodStart,
    paymentDatePacific: chargeDate,
    anchorDay,
  });
  await db.query(
    `UPDATE subscriptions
        SET next_billing_date = $1, next_period_start = $2,
            billing_anchor_day = COALESCE(billing_anchor_day, $3)
      WHERE id = $4`,
    [next.nextBillingDate, next.nextPeriodStart, next.billingAnchorDay, subscription.id]
  );
  return next;
}

// Is a renewal charge due on today's run? `today` and `chargeDate`
// are Pacific calendar dates (YYYY-MM-DD), so plain string comparison
// is exact and DST-proof (the daily run is 00:30 Pacific in winter,
// 01:30 in summer — same Pacific calendar day either way).
// - MONTHLY (4-week): due on the charge date's own run (paid Dec 11
//   -> charged on the Jan 10 run). Unchanged.
// - WEEKLY: the charge date is a Friday, but the money must not move
//   until that Friday is fully over — midnight at the end of Friday,
//   after the 11:59 PM meal-pick deadline (Atal, 2026-12-11). So a
//   weekly charge is due only when its charge date is strictly
//   BEFORE today: Friday's 00:30 run skips it, Saturday's 00:30 run
//   charges it. If Saturday's run is missed, Sunday's (or any later)
//   run still charges it, and a declined charge stays due for its
//   retry on later runs.
// - A manual single-subscription run may charge early on purpose
//   (that is how Atal tests one real charge) — the scheduled run
//   never does.
function isChargeDue({ cycle, chargeDate, today, onlySubscriptionId }) {
  if (onlySubscriptionId) return true;
  return cycle === '4weeks' ? chargeDate <= today : chargeDate < today;
}

// ------------------------------------------------------------------ run
async function runAutoBilling(options) {
  const opts = options || {};
  const dryRun = !!opts.dryRun;
  const onlySubscriptionId = opts.onlySubscriptionId
    ? Number(opts.onlySubscriptionId)
    : null;
  const today = pacificToday();
  const stripe = getStripe();
  if (!dryRun && !stripe) {
    return { ok: false, error: 'Stripe is not set up yet (missing STRIPE_SECRET_KEY)' };
  }

  const subsRes = await db.query(
    `SELECT s.*, c.name AS customer_name, c.email AS customer_email,
            c.address AS customer_address, c.city AS customer_city,
            c.postal_code AS customer_postal_code,
            c.stripe_customer_id
       FROM subscriptions s
       JOIN customers c ON c.id = s.customer_id
      WHERE s.status = 'active'
      ORDER BY s.id ASC`
  );

  const summary = {
    dryRun,
    todayPacific: today,
    checked: 0,
    due: 0,
    charged: 0,
    declined: 0,
    skippedNoCard: 0,
    skippedAlreadyPaid: 0,
    skippedAlreadyAttempted: 0,
    notDue: 0,
    details: [],
  };

  for (const sub of subsRes.rows) {
    if (onlySubscriptionId && sub.id !== onlySubscriptionId) continue;
    summary.checked += 1;
    const customer = {
      id: sub.customer_id,
      name: sub.customer_name,
      email: sub.customer_email,
      address: sub.customer_address,
      city: sub.customer_city,
      postalCode: sub.customer_postal_code,
      stripe_customer_id: sub.stripe_customer_id,
    };
    const next = await nextBillingFor(sub);
    if (!next) {
      summary.notDue += 1;
      continue;
    }
    const { nextPeriodStart: periodStart, nextBillingDate: chargeDate } = next;
    // Due check — see isChargeDue above. Weekly charges wait until
    // their Friday is fully over (Saturday's run); monthly charges
    // fire on their charge date's run.
    const isDue = isChargeDue({
      cycle: sub.cycle,
      chargeDate,
      today,
      onlySubscriptionId,
    });
    if (!isDue) {
      summary.notDue += 1;
      continue;
    }
    const total = renewalTotalCents(sub);
    const detail = {
      subscriptionId: sub.id,
      customerId: sub.customer_id,
      plan: sub.cycle === '4weeks' ? 'monthly (4-week)' : 'weekly',
      mealsPerWeek: sub.meals_per_week,
      breakfastPerWeek: sub.breakfast_per_week || 0,
      chargeDate,
      periodStart,
      amountCents: total ? total.amountCents : null,
      hasSavedCard: !!(customer.stripe_customer_id && sub.stripe_payment_method_id),
    };
    if (!total) {
      detail.result = 'skipped_bad_plan';
      summary.details.push(detail);
      continue;
    }
    summary.due += 1;

    // Already paid for this period at checkout? Skip and move on.
    const paidOrder = await db.query(
      `SELECT p.id FROM payments p
         JOIN orders o ON o.id = p.order_id
        WHERE o.subscription_id = $1 AND o.week_start_date = $2
          AND p.status = 'received'
        LIMIT 1`,
      [sub.id, periodStart]
    );
    if (paidOrder.rows[0]) {
      detail.result = 'already_paid_at_checkout';
      summary.skippedAlreadyPaid += 1;
      summary.details.push(detail);
      if (!dryRun) {
        await advanceNextBilling(sub, periodStart, chargeDate, next.billingAnchorDay);
      }
      continue;
    }

    if (!detail.hasSavedCard) {
      detail.result = 'no_saved_card';
      summary.skippedNoCard += 1;
      summary.details.push(detail);
      if (!dryRun) {
        await db.query(
          `INSERT INTO billing_charges
             (subscription_id, customer_id, period_start, charge_date,
              amount_cents, status, error)
           VALUES ($1,$2,$3,$4,$5,'no_saved_card',
                   'No saved card on file — customer paid before auto-billing existed, or card was never saved')
           ON CONFLICT (subscription_id, period_start)
           DO UPDATE SET charge_date = EXCLUDED.charge_date,
                         amount_cents = EXCLUDED.amount_cents,
                         updated_at = now()
             WHERE billing_charges.status = 'no_saved_card'`,
          [sub.id, sub.customer_id, periodStart, chargeDate, total.amountCents]
        );
      }
      continue;
    }

    if (dryRun) {
      detail.result = 'would_charge';
      summary.details.push(detail);
      continue;
    }

    // Claim the period BEFORE calling Stripe. The UNIQUE key makes a
    // second run (or two runs at once) unable to charge twice.
    const claim = await db.query(
      `INSERT INTO billing_charges
         (subscription_id, customer_id, period_start, charge_date,
          amount_cents, status, attempts)
       VALUES ($1,$2,$3,$4,$5,'pending',1)
       ON CONFLICT (subscription_id, period_start) DO NOTHING
       RETURNING *`,
      [sub.id, sub.customer_id, periodStart, chargeDate, total.amountCents]
    );
    let chargeRow = claim.rows[0];
    if (!chargeRow) {
      const existing = await db.query(
        'SELECT * FROM billing_charges WHERE subscription_id = $1 AND period_start = $2',
        [sub.id, periodStart]
      );
      chargeRow = existing.rows[0];
      if (!chargeRow || chargeRow.status === 'succeeded') {
        detail.result = 'already_charged';
        summary.skippedAlreadyAttempted += 1;
        summary.details.push(detail);
        continue;
      }
      if (chargeRow.status === 'pending' && chargeRow.stripe_payment_intent_id) {
        // A previous run crashed after creating the charge. Ask Stripe
        // what actually happened instead of charging again.
        try {
          const intent = await stripe.paymentIntents.retrieve(
            chargeRow.stripe_payment_intent_id
          );
          if (intent.status === 'succeeded') {
            const meta = intent.metadata || {};
            const order = await recordRenewalSuccess({
              subscription: sub,
              customer,
              periodStart,
              amountCents: intent.amount,
              intent,
              tax: meta.taxCents ? {
                subtotalCents: Number(meta.subtotalCents) || null,
                taxCents: Number(meta.taxCents),
                calculationId: meta.taxCalculationId || null,
              } : null,
            });
            await db.query(
              `UPDATE billing_charges SET status = 'succeeded', order_id = $1,
                      updated_at = now() WHERE id = $2`,
              [order.id, chargeRow.id]
            );
            await advanceNextBilling(sub, periodStart, chargeDate, next.billingAnchorDay);
            detail.result = 'charged_reconciled';
            summary.charged += 1;
            summary.details.push(detail);
            continue;
          }
        } catch (_) {
          // Fall through to the retry rules below.
        }
      }
      // Failed (or stuck pending) — one retry per run, and not within
      // 20 hours of the last attempt unless this is a manual
      // single-subscription run.
      const lastAttempt = chargeRow.updated_at
        ? new Date(chargeRow.updated_at).getTime()
        : 0;
      const waitedLongEnough = Date.now() - lastAttempt > 20 * 60 * 60 * 1000;
      if (!waitedLongEnough && !onlySubscriptionId) {
        detail.result = 'already_attempted_recently';
        summary.skippedAlreadyAttempted += 1;
        summary.details.push(detail);
        continue;
      }
      const retry = await db.query(
        `UPDATE billing_charges
            SET status = 'pending', attempts = attempts + 1,
                charge_date = $1, amount_cents = $2, updated_at = now()
          WHERE id = $3 AND status IN ('failed', 'pending', 'no_saved_card')
          RETURNING *`,
        [chargeDate, total.amountCents, chargeRow.id]
      );
      if (!retry.rows[0]) {
        detail.result = 'already_charged';
        summary.skippedAlreadyAttempted += 1;
        summary.details.push(detail);
        continue;
      }
      chargeRow = retry.rows[0];
    }

    // GST via Stripe Tax (2026-12-31), calculated AFTER the claim so
    // the no-double-charge guard still holds. FAIL CLOSED: if tax
    // cannot be calculated (or comes back zero for BC), record a
    // failed row, create NO food order, and do not charge without GST.
    let tax = null;
    try {
      tax = await calculateTax(stripe, {
        lineItems: [
          { reference: 'plan', amountCents: total.planCents },
          { reference: 'breakfast', amountCents: total.breakfastCents },
          { reference: 'delivery', amountCents: total.deliveryCents },
        ],
        address: {
          line1: customer.address || '',
          city: customer.city || '',
          postalCode: customer.postalCode || '',
        },
      });
    } catch (err) {
      const reason = `GST calculation failed — not charged: ${(err && err.message) || 'unknown error'}`;
      await recordRenewalFailure({
        subscription: sub,
        periodStart,
        amountCents: total.amountCents,
        intentId: null,
        errorMessage: reason,
      });
      await db.query(
        `UPDATE billing_charges
            SET status = 'failed', error = $1, updated_at = now()
          WHERE id = $2`,
        [reason, chargeRow.id]
      );
      detail.result = 'tax_failed';
      detail.error = reason;
      summary.declined += 1;
      summary.details.push(detail);
      continue;
    }
    detail.subtotalCents = tax.subtotalCents;
    detail.taxCents = tax.taxCents;
    detail.amountCents = tax.totalCents;
    await db.query(
      `UPDATE billing_charges
          SET amount_cents = $1, subtotal_cents = $2, tax_cents = $3,
              tax_calculation_id = $4, updated_at = now()
        WHERE id = $5`,
      [tax.totalCents, tax.subtotalCents, tax.taxCents, tax.calculationId, chargeRow.id]
    );

    // The actual off-session charge. The idempotency key is tied to
    // subscription + period, so Stripe itself refuses a duplicate.
    // NOTE: if a previous attempt already created a PaymentIntent for
    // this period, Stripe returns that same intent for this key.
    let intent = null;
    let declineMessage = null;
    try {
      intent = await stripe.paymentIntents.create(
        {
          amount: tax.totalCents,
          hooks: { inputs: { tax: { calculation: tax.calculationId } } },
          currency: 'cad',
          customer: customer.stripe_customer_id,
          payment_method: sub.stripe_payment_method_id,
          off_session: true,
          confirm: true,
          description:
            sub.cycle === '4weeks'
              ? `Bowlful monthly plan renewal (week of ${periodStart})`
              : `Bowlful weekly plan renewal (week of ${periodStart})`,
          metadata: {
            subscriptionId: String(sub.id),
            customerId: String(sub.customer_id),
            billingPeriodStart: periodStart,
            autoBilling: '1',
            subtotalCents: String(tax.subtotalCents),
            taxCents: String(tax.taxCents),
            taxCalculationId: tax.calculationId,
          },
        },
        { idempotencyKey: `bowlful-auto-billing-${sub.id}-${periodStart}` }
      );
    } catch (err) {
      // Card declines throw, with the PaymentIntent attached.
      intent = (err && err.payment_intent) || null;
      declineMessage =
        (err && err.raw && err.raw.decline_code) ||
        (err && err.code) ||
        (err && err.message) ||
        'card declined';
    }

    if (intent && intent.status === 'succeeded') {
      const order = await recordRenewalSuccess({
        subscription: sub,
        customer,
        periodStart,
        amountCents: tax.totalCents,
        intent,
        tax,
      });
      await db.query(
        `UPDATE billing_charges
            SET status = 'succeeded', stripe_payment_intent_id = $1,
                order_id = $2, error = '', updated_at = now()
          WHERE id = $3`,
        [intent.id, order.id, chargeRow.id]
      );
      const advanced = await advanceNextBilling(
        sub,
        periodStart,
        chargeDate,
        next.billingAnchorDay
      );
      detail.result = 'charged';
      detail.orderId = order.id;
      detail.nextChargeDate = advanced.nextBillingDate;
      summary.charged += 1;
    } else {
      const reason =
        declineMessage ||
        (intent && intent.status === 'requires_action'
          ? 'authentication_required — customer must re-enter their card on the website'
          : `payment not completed (${intent ? intent.status : 'no response from Stripe'})`);
      await recordRenewalFailure({
        subscription: sub,
        periodStart,
        amountCents: tax.totalCents,
        intentId: intent ? intent.id : null,
        errorMessage: reason,
      });
      await db.query(
        `UPDATE billing_charges
            SET status = 'failed', stripe_payment_intent_id = $1,
                error = $2, updated_at = now()
          WHERE id = $3`,
        [intent ? intent.id : null, reason, chargeRow.id]
      );
      detail.result = 'declined';
      detail.error = reason;
      summary.declined += 1;
    }
    summary.details.push(detail);
  }

  return { ok: true, ...summary };
}

module.exports = {
  runAutoBilling,
  isChargeDue,
  pacificToday,
  nextMonthlyChargeDate,
  nextBillingAfterPaidPeriod,
  renewalTotalCents,
};
