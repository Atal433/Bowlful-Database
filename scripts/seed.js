'use strict';
/**
 * CLI seed runner: `npm run seed`
 *
 * Creates the schema if needed, then loads the exact 28-dish menu, the 11
 * website content blocks (only missing ones) and the 3 email automations.
 * Safe to run more than once. Uses DATABASE_URL (or USE_PG_MEM=1 locally).
 */
const db = require('../src/db');
const seed = require('../src/seed');

async function main() {
  await db.initSchema();
  const menuItems = await seed.seedMenu();
  const blocks = await seed.seedContentBlocks();
  const autos = await seed.seedAutomations();
  // eslint-disable-next-line no-console
  console.log(`Seed done: ${menuItems} menu items, ${blocks.total} content blocks (${blocks.added} added), ${autos.total} automations (${autos.added} added).`);
  await db.close();
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error('Seed failed:', e.message);
  process.exit(1);
});
