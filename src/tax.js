'use strict';
/**
 * GST via Stripe Tax (Bowlful, 2026-12-31).
 *
 * Vishav is GST-registered and added the Canada GST/HST registration in
 * Stripe Tax (Tax Basic, start collecting immediately). Bowlful's checkout
 * is a custom PaymentIntent flow, so per Stripe's docs we:
 *   1. create a Tax Calculation (stripe.tax.calculations.create) with
 *      tax-exclusive line items, then
 *   2. set hooks.inputs.tax.calculation on the PaymentIntent and its
 *      amount to calculation.amount_total. When the PaymentIntent
 *      succeeds, Stripe automatically records the tax transaction.
 * (https://docs.stripe.com/tax/payment-intent/simplified)
 *
 * Every line item carries the explicit product tax code for prepared
 * food — txcd_40060003 "Food for Immediate Consumption" (Stripe product
 * tax codes list) — so the dashboard preset category does not matter.
 * The delivery fee is taxed with the food (same code): delivery is
 * mandatory with every plan, there is no pickup option.
 *
 * FAIL CLOSED: if Stripe Tax errors, or returns zero tax for a BC
 * customer (e.g. registration missing/inactive), we throw. Callers must
 * NOT charge without GST — checkout shows an error, renewals record a
 * failed row and create no food order.
 */
const FOOD_TAX_CODE = 'txcd_40060003'; // Food for Immediate Consumption

class TaxError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TaxError';
    this.isTaxError = true;
  }
}

// lineItems: [{ reference, amountCents }] — amounts BEFORE tax.
// address: { line1, city, postalCode } — province is always BC (delivery
// areas are all in BC; the site blocks uncovered postal codes).
async function calculateTax(stripe, { lineItems, address }) {
  const items = (lineItems || []).filter((i) => i && i.amountCents > 0);
  if (!stripe) throw new TaxError('Stripe is not set up yet');
  if (items.length === 0) throw new TaxError('Nothing to calculate tax on');
  const subtotalCents = items.reduce((s, i) => s + i.amountCents, 0);
  let calculation;
  try {
    calculation = await stripe.tax.calculations.create({
      currency: 'cad',
      line_items: items.map((i) => ({
        amount: i.amountCents,
        reference: i.reference,
        tax_code: FOOD_TAX_CODE,
        tax_behavior: 'exclusive',
      })),
      customer_details: {
        address: {
          line1: (address && address.line1) || undefined,
          city: (address && address.city) || undefined,
          state: 'BC',
          postal_code: (address && address.postalCode) || undefined,
          country: 'CA',
        },
        address_source: 'shipping',
      },
    });
  } catch (err) {
    throw new TaxError(
      `Stripe Tax calculation failed: ${(err && err.message) || 'unknown error'}`
    );
  }
  const taxCents = calculation.tax_amount_exclusive || 0;
  const totalCents = calculation.amount_total;
  // BC prepared food is 5% GST. Zero (or a total that is not
  // subtotal + tax) means the registration is not active in Stripe —
  // never silently charge without GST.
  if (!taxCents || taxCents <= 0 || totalCents !== subtotalCents + taxCents) {
    throw new TaxError(
      'Stripe Tax returned no GST for a BC order — check the Canada GST/HST registration is active in Stripe Tax settings. Not charging without GST.'
    );
  }
  return {
    calculationId: calculation.id,
    subtotalCents,
    taxCents,
    totalCents,
  };
}

module.exports = { calculateTax, TaxError, FOOD_TAX_CODE };
