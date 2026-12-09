'use strict';
/**
 * seedmenu / seedcontentblocks / automation seeding.
 *
 * seedmenu REPLACES the menu with the exact 28 dishes (24 mains + 4
 * breakfasts) from data/menu.js. It deletes dishes not in the seed, so
 * staff-added dishes are removed — same behaviour as the original.
 * Photos are not part of the seed; dishes keep no photo until one is
 * uploaded. If a seeded dish already exists by name + kind, its photo is
 * kept.
 *
 * seedcontentblocks is idempotent: it only adds blocks that are missing
 * and never overwrites staff edits.
 */
const { MENU } = require('../data/menu');
const { CONTENT_BLOCKS } = require('../data/contentblocks');
const { AUTOMATIONS } = require('../data/automations');
const db = require('./db');

async function seedMenu() {
  const existing = await db.query(
    'SELECT id, name, kind, photo_mime, photo_data FROM menu_items'
  );
  const byKey = new Map(existing.rows.map((r) => [`${r.kind}:${r.name.toLowerCase()}`, r]));

  const keepIds = [];
  for (const dish of MENU) {
    const key = `${dish.kind}:${dish.name.toLowerCase()}`;
    const old = byKey.get(key);
    if (old) {
      await db.query(
        `UPDATE menu_items SET dish_type=$1, week_number=$2, calories=$3, protein_g=$4,
          carbs_g=$5, fat_g=$6, ingredients=$7, description=$8, name_fr=$9,
          description_fr=$10, ingredients_fr=$11, notes=$12, is_active=TRUE
         WHERE id=$13`,
        [
          dish.dishType,
          dish.weekNumber,
          dish.calories,
          dish.proteinG,
          dish.carbsG,
          dish.fatG,
          dish.ingredients,
          dish.description,
          dish.nameFr || '',
          dish.descriptionFr || '',
          dish.ingredientsFr || '',
          dish.temp ? `Served ${dish.temp.toLowerCase()}.` : '',
          old.id,
        ]
      );
      keepIds.push(old.id);
    } else {
      const res = await db.query(
        `INSERT INTO menu_items
          (name, kind, dish_type, week_number, calories, protein_g, carbs_g, fat_g,
           ingredients, description, name_fr, description_fr, ingredients_fr, notes, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,TRUE) RETURNING id`,
        [
          dish.name,
          dish.kind,
          dish.dishType,
          dish.weekNumber,
          dish.calories,
          dish.proteinG,
          dish.carbsG,
          dish.fatG,
          dish.ingredients,
          dish.description,
          dish.nameFr || '',
          dish.descriptionFr || '',
          dish.ingredientsFr || '',
          dish.temp ? `Served ${dish.temp.toLowerCase()}.` : '',
        ]
      );
      keepIds.push(res.rows[0].id);
    }
  }
  // Remove dishes that are not in the seed (same replace behaviour as the original).
  if (keepIds.length > 0) {
    await db.query(
      `DELETE FROM menu_items WHERE id NOT IN (${keepIds.map((_, i) => `$${i + 1}`).join(',')})`,
      keepIds
    );
  } else {
    await db.query('DELETE FROM menu_items');
  }
  const count = await db.query('SELECT COUNT(*)::int AS n FROM menu_items');
  return count.rows[0].n;
}

async function seedContentBlocks() {
  let added = 0;
  for (const block of CONTENT_BLOCKS) {
    const res = await db.query(
      `INSERT INTO content_blocks (block_key, title, section, body, image_note, preview_area, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (block_key) DO NOTHING RETURNING id`,
      [
        block.blockKey,
        block.title,
        block.section || '',
        block.body || '',
        block.imageNote || '',
        block.previewArea || '',
        block.sortOrder || 0,
      ]
    );
    if (res.rows.length > 0) added += 1;
  }
  const total = await db.query('SELECT COUNT(*)::int AS n FROM content_blocks');
  return { added, total: total.rows[0].n };
}

async function seedAutomations() {
  let added = 0;
  for (const auto of AUTOMATIONS) {
    const res = await db.query(
      `INSERT INTO email_automations (key, subject_template, body_template, is_active)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (key) DO NOTHING RETURNING id`,
      [auto.key, auto.subjectTemplate, auto.bodyTemplate, auto.isActive !== false]
    );
    if (res.rows.length > 0) added += 1;
  }
  const total = await db.query('SELECT COUNT(*)::int AS n FROM email_automations');
  return { added, total: total.rows[0].n };
}

module.exports = { seedMenu, seedContentBlocks, seedAutomations };
