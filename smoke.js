'use strict';
/**
 * Local smoke test: `npm test`
 *
 * Boots the server against an in-memory Postgres emulator (USE_PG_MEM=1)
 * and walks the main flows end to end. No real database, no secrets, no
 * network calls outside localhost. Exits 0 when every check passes.
 */
const { spawn } = require('child_process');
const path = require('path');

const PORT = 3101;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
function check(name, cond, extra) {
  if (cond) {
    // eslint-disable-next-line no-console
    console.log(`  ok - ${name}`);
  } else {
    failures += 1;
    // eslint-disable-next-line no-console
    console.error(`  FAIL - ${name}${extra ? ` (${extra})` : ''}`);
  }
}

let cookie = '';
async function call(action, body, { auth = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth && cookie) headers.Cookie = cookie;
  const res = await fetch(`${BASE}/api/${action}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body || {}),
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function waitForHealth(server) {
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch (_) {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error('server did not come up in time');
    await new Promise((r) => setTimeout(r, 300));
    if (server.exitCode !== null) throw new Error('server exited early');
  }
}

async function main() {
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, USE_PG_MEM: '1', PORT: String(PORT), NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
  server.stderr.on('data', (d) => process.stderr.write(`[server:err] ${d}`));
  try {
    await waitForHealth(server);

    // Bootstrap: no staff yet, real prices.
    let r = await call('getbootstrap', {}, { auth: false });
    check('bootstrap hasStaff=false', r.data.hasStaff === false);
    check('bootstrap plans', Array.isArray(r.data.plans) && r.data.plans.length === 4);
    check('bootstrap 5/week is $69.99', r.data.plans[0].weeklyCents === 6999);
    check('bootstrap delivery $2.50', r.data.deliveryFeeCents === 250);
    check('bootstrap loop starts Surrey', r.data.deliveryLoop && r.data.deliveryLoop[0] === 'Surrey');

    // First-run owner setup + sign-in.
    r = await call('createowner', { name: 'Test Owner', email: 'owner@test.local', password: 'password123' }, { auth: false });
    check('createowner works', r.status === 200 && r.data.staff && r.data.staff.role === 'owner', JSON.stringify(r.data));
    const ownerId = r.data.staff.id;
    r = await call('createowner', { name: 'Second', email: 'x@test.local', password: 'password123' }, { auth: false });
    check('second createowner is refused', r.status === 400 || r.data.ok === false);
    r = await call('signin', { email: 'owner@test.local', password: 'wrongpass' }, { auth: false });
    check('wrong password is refused', r.status === 401);
    r = await call('signin', { email: 'owner@test.local', password: 'password123' }, { auth: false });
    check('staff signin works', r.status === 200 && r.data.staff && r.data.staff.id === ownerId);

    // Seed the menu: exactly 28 dishes.
    r = await call('seedmenu', { actorId: ownerId });
    check('seedmenu loads 28 dishes', r.data.menuItems === 28, JSON.stringify(r.data));
    r = await call('listmenuitems', { actorId: ownerId });
    check('listmenuitems returns 28', Array.isArray(r.data.menuItems) && r.data.menuItems.length === 28);
    check('menu has 24 mains', r.data.menuItems.filter((d) => d.kind === 'main').length === 24);
    check('menu has 4 breakfasts', r.data.menuItems.filter((d) => d.kind === 'breakfast').length === 4);
    check('no dish says to be confirmed', !JSON.stringify(r.data.menuItems).toLowerCase().includes('to be confirmed'));
    const garlic = r.data.menuItems.find((d) => d.name === 'Roasted Garlic & Parmesan Chicken');
    check('garlic chicken 520/48/42/18', garlic && garlic.calories === 520 && garlic.proteinG === 48 && garlic.carbsG === 42 && garlic.fatG === 18);
    check('garlic chicken has ingredients with grams', garlic && /215g/.test(garlic.ingredients));

    // Content blocks + automations.
    r = await call('seedcontentblocks', { actorId: ownerId });
    check('seedcontentblocks adds 11', r.data.contentBlocks === 11, JSON.stringify(r.data));
    r = await call('listcontentblocks', { actorId: ownerId });
    check('listcontentblocks returns 11', Array.isArray(r.data.contentBlocks) && r.data.contentBlocks.length === 11);
    r = await call('getemailcenter', { actorId: ownerId });
    check('email centre has 3 automations', Array.isArray(r.data.automations) && r.data.automations.length === 3);
    check('email outbox starts empty', Array.isArray(r.data.outbox) && r.data.outbox.length === 0);

    // Customer + subscription (breakfast $5.99 each, never TBC).
    r = await call('savecustomer', { actorId: ownerId, name: 'Jamie Smith', email: 'jamie@test.local', address: 'Unit 204, 123 Example Street', city: 'Surrey', postalCode: 'V3T 1A1' });
    check('savecustomer works', r.status === 200 && r.data.customer && r.data.customer.id, JSON.stringify(r.data));
    const customerId = r.data.customer.id;
    r = await call('createsubscription', { actorId: ownerId, customerId, mealsPerWeek: 5, cycle: 'weekly', breakfastPerWeek: 2 });
    check('subscription 5/week weekly is $69.99', r.data.subscription && r.data.subscription.weeklyCents === 6999, JSON.stringify(r.data));
    check('breakfast is $5.99 each', r.data.subscription && r.data.subscription.breakfastCentsEach === 599);
    const subscriptionId = r.data.subscription.id;

    // Order + selections + production.
    r = await call('saveorder', { actorId: ownerId, customerId, subscriptionId, weekStartDate: '2026-12-14' });
    check('saveorder works + BWL-#### ref', r.data.order && /^BWL-\d{4}$/.test(r.data.order.orderRef), JSON.stringify(r.data));
    const orderId = r.data.order.id;
    const dishId = garlic.id;
    r = await call('setselection', { actorId: ownerId, orderId, menuItemId: dishId, quantity: 2, batch: 'sunday' });
    check('setselection works', r.status === 200 && r.data.selection && r.data.selection.quantity === 2);
    r = await call('getproduction', { actorId: ownerId });
    const sunday = (r.data.batches && r.data.batches.sunday) || [];
    check('production counts the dish', sunday.some((s) => s.menuItemId === dishId && s.quantity === 2), JSON.stringify(r.data));

    // Delivery (flat $2.50) + payment + portal.
    r = await call('savedelivery', { actorId: ownerId, customerId, orderId, deliveryDate: '2026-12-14', batch: 'sunday', address: 'Unit 204, 123 Example Street', city: 'Surrey', notes: 'Leave at unit door' });
    check('delivery fee defaults to $2.50', r.data.delivery && r.data.delivery.deliveryFeeCents === 250, JSON.stringify(r.data));
    r = await call('savepayment', { actorId: ownerId, customerId, amountCents: 6500, method: 'etransfer', status: 'received' });
    check('savepayment works', r.status === 200 && r.data.payment && r.data.payment.amountCents === 6500);
    r = await call('getoverview', { actorId: ownerId });
    check('overview counts 1 customer', r.data.customers === 1, JSON.stringify(r.data));
    check('overview money $65.00', r.data.moneyReceivedCents === 6500, JSON.stringify(r.data));
    r = await call('getcustomerportal', { customerId });
    check('portal shows the order', Array.isArray(r.data.orders) && r.data.orders.length === 1);

    // Customer login: claim + sign in.
    cookie = '';
    r = await call('customerregister', { name: 'Jamie Smith', email: 'jamie@test.local', password: 'password123' }, { auth: false });
    check('customerregister claims staff-added record', r.status === 200 && r.data.customer && r.data.customer.id === customerId, JSON.stringify(r.data));
    r = await call('customersignin', { email: 'jamie@test.local', password: 'password123' }, { auth: false });
    check('customer signin works', r.status === 200 && r.data.customer && r.data.customer.id === customerId);

    // Email campaign queues but never sends.
    cookie = '';
    r = await call('signin', { email: 'owner@test.local', password: 'password123' }, { auth: false });
    r = await call('queuecampaign', { actorId: ownerId, subject: 'Test campaign', audience: 'all_customers', body: 'Hello!' });
    check('campaign queues 1 recipient', r.data.queued === 1, JSON.stringify(r.data));
    r = await call('getemailcenter', { actorId: ownerId });
    check('outbox has 1 queued row, none sent', r.data.outbox.length === 1 && r.data.outbox[0].status === 'queued');

    // Reset guard + reset.
    r = await call('reseteverything', { actorId: ownerId, confirmText: 'nope' });
    check('reset needs exact confirmation', r.status === 400 || r.data.ok === false);
    r = await call('reseteverything', { actorId: ownerId, confirmText: 'RESET EVERYTHING' });
    check('reset works', r.status === 200 && r.data.ok === true);
    r = await call('getbootstrap', {}, { auth: false });
    check('after reset hasStaff=false', r.data.hasStaff === false);
  } finally {
    server.kill('SIGTERM');
  }
  // eslint-disable-next-line no-console
  console.log(failures === 0 ? '\nSMOKE TEST PASSED' : `\nSMOKE TEST FAILED (${failures} checks)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error('Smoke test crashed:', e);
  process.exit(1);
});
