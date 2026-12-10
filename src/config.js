'use strict';
/**
 * Bowlful configuration — business rules that never change per deploy.
 * Prices are in cents. No secrets live here; DATABASE_URL, SESSION_SECRET
 * and any future Stripe/email keys belong in the host's environment settings.
 */

const PLANS = [
  { mealsPerWeek: 5, weeklyCents: 6999, fourWeekCents: 24999 },
  { mealsPerWeek: 10, weeklyCents: 12999, fourWeekCents: 46999 },
  { mealsPerWeek: 15, weeklyCents: 18999, fourWeekCents: 68999 },
  { mealsPerWeek: 20, weeklyCents: 24999, fourWeekCents: 89999 },
];

// Breakfast add-on: $5.99 each, 0-5 per week. (Previously "to be confirmed" —
// it is confirmed now. Never reintroduce the TBC wording.)
const BREAKFAST_CENTS_EACH = 599;
const BREAKFAST_MAX_PER_WEEK = 5;

// First-order deal (matches the website exactly): 5 meals/week only, first
// order only — weekly $60.00 (was $69.99) and 4 weeks $199.00 (was $249.99).
const FIRST_ORDER_WEEKLY_CENTS = 6000;
const FIRST_ORDER_FOUR_WEEK_CENTS = 19900;

// Delivery: flat $2.50 per delivery, every area. No free-delivery cities.
const DELIVERY_FEE_CENTS = 250;
const FREE_DELIVERY_CITIES = [];

// Kitchen delivery loop order. Deliveries are listed in this order first.
const DELIVERY_LOOP = [
  'Surrey',
  'Langley',
  'Coquitlam',
  'Burnaby',
  'New Westminster',
  'Vancouver',
  'Richmond',
  'Delta',
  'White Rock',
];

const STAFF_ROLES = ['owner', 'admin', 'kitchen', 'driver', 'support'];
const SUBSCRIPTION_CYCLES = ['weekly', '4weeks'];
const SUBSCRIPTION_STATUSES = ['active', 'paused', 'cancelled'];
const ORDER_STATUSES = ['new', 'confirmed', 'in_kitchen', 'out_for_delivery', 'delivered', 'cancelled'];
const ORDER_BATCHES = ['sunday', 'wednesday'];
const DELIVERY_STATUSES = ['scheduled', 'out', 'delivered', 'missed'];
const PAYMENT_METHODS = ['etransfer', 'stripe', 'cash', 'other'];
const PAYMENT_STATUSES = ['pending', 'received', 'refunded'];
const PROMOTION_TYPES = ['percent', 'fixed', 'free_delivery', 'other'];
const EMAIL_AUDIENCES = ['all_customers', 'active_subscribers', 'friday_no_picks'];
const DISH_TYPES = ['Chicken', 'Beef', 'Fish & seafood', 'Vegetarian', 'Vegan', 'High protein', 'Other'];
const DISH_KINDS = ['main', 'breakfast'];
const PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_PHOTO_BASE64 = 14000000;

function planFor(mealsPerWeek, cycle) {
  const plan = PLANS.find((p) => p.mealsPerWeek === mealsPerWeek);
  if (!plan) return null;
  return {
    mealsPerWeek: plan.mealsPerWeek,
    weeklyCents: plan.weeklyCents,
    fourWeekCents: plan.fourWeekCents,
    priceCents: cycle === '4weeks' ? plan.fourWeekCents : plan.weeklyCents,
  };
}

function env(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

module.exports = {
  PLANS,
  BREAKFAST_CENTS_EACH,
  BREAKFAST_MAX_PER_WEEK,
  FIRST_ORDER_WEEKLY_CENTS,
  FIRST_ORDER_FOUR_WEEK_CENTS,
  DELIVERY_FEE_CENTS,
  FREE_DELIVERY_CITIES,
  DELIVERY_LOOP,
  STAFF_ROLES,
  SUBSCRIPTION_CYCLES,
  SUBSCRIPTION_STATUSES,
  ORDER_STATUSES,
  ORDER_BATCHES,
  DELIVERY_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  PROMOTION_TYPES,
  EMAIL_AUDIENCES,
  DISH_TYPES,
  DISH_KINDS,
  PHOTO_MIME_TYPES,
  MAX_PHOTO_BASE64,
  planFor,
  env,
  PORT: parseInt(env('PORT', '3000'), 10),
  NODE_ENV: env('NODE_ENV', 'development'),
  DATABASE_URL: env('DATABASE_URL', ''),
  SESSION_SECRET: env('SESSION_SECRET', ''),
  CORS_ORIGINS: env('CORS_ORIGINS', 'https://bowlful.ca,https://www.bowlful.ca')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Stripe (test mode first). Keys live in the host environment only — never
  // in code, chat or email.
  STRIPE_SECRET_KEY: env('STRIPE_SECRET_KEY', ''),
  STRIPE_WEBHOOK_SECRET: env('STRIPE_WEBHOOK_SECRET', ''),
  // Resend (email verification codes). Free tier, API key from resend.com.
  // The key lives in the host environment only — never in code, chat or email.
  // Without it, sendverificationcode answers "email sending is not set up yet".
  RESEND_API_KEY: env('RESEND_API_KEY', ''),
  // Friday reminder cron secret. GitHub Actions sends this in the
  // x-cron-secret header when it calls /api/friday-reminder. The value
  // lives in the host environment (and as a GitHub repo secret) only —
  // never in code, chat or email. Without it, the endpoint answers 503.
  FRIDAY_CRON_SECRET: env('FRIDAY_CRON_SECRET', ''),
  APP_BASE_URL: env('APP_BASE_URL', ''),
  USE_PG_MEM: env('USE_PG_MEM', '') === '1',
};
