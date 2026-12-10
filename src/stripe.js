'use strict';
/**
 * Stripe client (test mode first).
 *
 * The secret key comes from the host environment only (STRIPE_SECRET_KEY).
 * getStripe() returns null when no key is configured, so the API can answer
 * with a clear "payments are not set up yet" error instead of crashing.
 * The client is created once and reused; the key is never logged.
 */
const config = require('./config');

let stripeClient = null;

function getStripe() {
  if (stripeClient) return stripeClient;
  const key = config.STRIPE_SECRET_KEY;
  if (!key) return null;
  // eslint-disable-next-line global-require
  stripeClient = require('stripe')(key);
  return stripeClient;
}

module.exports = { getStripe };
