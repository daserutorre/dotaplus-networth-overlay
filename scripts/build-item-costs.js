'use strict';

/**
 * Builds data/item-costs.json from the OpenDota item constants.
 *
 *   node scripts/build-item-costs.js
 *
 * Dota 2's Game State Integration does NOT expose net worth while playing, so
 * it has to be computed as:
 *
 *     net worth = gold + sum(cost of every item owned)
 *
 * This script produces the name -> cost lookup that calculation needs.
 * Output is intentionally tiny (name + cost only) so it can be shipped and
 * loaded in a few milliseconds.
 */

const fs = require('node:fs');
const path = require('node:path');

const SOURCE = 'https://api.opendota.com/api/constants/items';
const OUT = path.join(__dirname, '..', 'data', 'item-costs.json');

async function main() {
  console.log(`Fetching ${SOURCE} ...`);

  const res = await fetch(SOURCE);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }

  const constants = await res.json();
  const costs = {};

  for (const [key, item] of Object.entries(constants)) {
    if (!item || typeof item.cost !== 'number') continue;

    // GSI reports "item_blink"; the constants key is "blink".
    costs[key] = item.cost;

    // Recipes and upgrades resolve to their base item when referenced by name.
    if (!key.startsWith('item_')) {
      costs[`item_${key}`] = item.cost;
    }
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `${JSON.stringify(costs)}\n`);

  const size = fs.statSync(OUT).size;
  console.log(`Wrote ${OUT}`);
  console.log(`  ${Object.keys(costs).length} entries, ${(size / 1024).toFixed(1)} KB`);
  console.log(`  sanity: item_blink = ${costs.item_blink} (expected 2250)`);
}

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exit(1);
});
