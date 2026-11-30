'use strict';

/**
 * Builds the item tables from the OpenDota item constants.
 *
 *   node scripts/build-item-costs.js
 *
 * Dota 2's Game State Integration does NOT expose net worth while playing, so
 * it has to be computed (see networth.js):
 *
 *     net worth = gold + items on the hero + items off-screen (courier, ground)
 *
 * Two files come out of this:
 *
 *   data/item-costs.json  name -> cost
 *   data/item-meta.json   which items get used up, and what each item is
 *                         built from, so the tracker can tell "used",
 *                         "combined" and "on the courier" apart.
 */

const fs = require('node:fs');
const path = require('node:path');

const SOURCE = 'https://api.opendota.com/api/constants/items';
const OUT = path.join(__dirname, '..', 'data', 'item-costs.json');
const META_OUT = path.join(__dirname, '..', 'data', 'item-meta.json');

/** GSI reports "item_blink"; the constants key is "blink". */
const gsiName = (key) => (key.startsWith('item_') ? key : `item_${key}`);

function buildCosts(constants) {
  const costs = {};

  for (const [key, item] of Object.entries(constants)) {
    if (!item || typeof item.cost !== 'number') continue;

    costs[key] = item.cost;

    // Recipes and upgrades resolve to their base item when referenced by name.
    if (!key.startsWith('item_')) {
      costs[`item_${key}`] = item.cost;
    }
  }

  return costs;
}

/**
 * consumable: item -> charges it is bought with (0 = no charges). A stack is
 *             worth cost / charges per charge, and the item is gone for good
 *             once used up.
 * components: item -> what it is combined from, recipe included. Levelled
 *             items the constants leave without components (dagon_2..5) are
 *             built from the previous level plus the recipe.
 */
function buildMeta(constants) {
  const consumable = {};
  const components = {};

  for (const [key, item] of Object.entries(constants)) {
    if (!item || key.startsWith('recipe_')) continue;

    const quals = typeof item.qual === 'string' ? item.qual.split(';') : [];
    if (quals.includes('consumable')) {
      consumable[gsiName(key)] = typeof item.charges === 'number' ? item.charges : 0;
    }

    let parts = Array.isArray(item.components) ? item.components.slice() : null;
    let base = key;

    const level = /^(.+)_(\d+)$/.exec(key);
    if (!parts && level) {
      const n = Number(level[2]);
      const previous = n > 2 ? `${level[1]}_${n - 1}` : level[1];
      if (constants[previous]) {
        parts = [previous];
        base = level[1];
      }
    }
    if (!parts || parts.length === 0) continue;

    for (const recipe of [`recipe_${key}`, `recipe_${base}`]) {
      if (constants[recipe] && !parts.includes(recipe)) {
        parts.push(recipe);
        break;
      }
    }

    components[gsiName(key)] = parts.map(gsiName);
  }

  return { consumable, components };
}

async function main() {
  console.log(`Fetching ${SOURCE} ...`);

  const res = await fetch(SOURCE);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }

  const constants = await res.json();
  const costs = buildCosts(constants);
  const meta = buildMeta(constants);

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `${JSON.stringify(costs)}\n`);
  fs.writeFileSync(META_OUT, `${JSON.stringify(meta)}\n`);

  const kb = (file) => (fs.statSync(file).size / 1024).toFixed(1);
  console.log(`Wrote ${OUT}`);
  console.log(`  ${Object.keys(costs).length} entries, ${kb(OUT)} KB`);
  console.log(`  sanity: item_blink = ${costs.item_blink} (expected 2250)`);
  console.log(`Wrote ${META_OUT}`);
  console.log(
    `  ${Object.keys(meta.consumable).length} consumables, ` +
      `${Object.keys(meta.components).length} combinable items, ${kb(META_OUT)} KB`
  );
  console.log(`  sanity: item_tango charges = ${meta.consumable.item_tango} (expected 3)`);
  console.log(`  sanity: item_yasha = ${meta.components.item_yasha}`);
  console.log(`  sanity: item_dagon_2 = ${meta.components.item_dagon_2}`);
}

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exit(1);
});
