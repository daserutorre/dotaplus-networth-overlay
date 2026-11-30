'use strict';

/**
 * Scenario tests for networth.js: synthetic GSI payload sequences, each
 * checked against what the game's own net worth would be.
 *
 *   npm run test:nw
 */

const assert = require('node:assert/strict');
const { createNetWorthTracker } = require('../networth');
const costs = require('../data/item-costs.json');
const meta = require('../data/item-meta.json');

const cost = (name) => {
  const value = costs[name];
  assert.equal(typeof value, 'number', `no cost for ${name}`);
  return value;
};

const SLOTS = [
  ...Array.from({ length: 9 }, (_, i) => `slot${i}`),
  ...Array.from({ length: 6 }, (_, i) => `stash${i}`),
  'teleport0',
  'neutral0',
  'neutral1',
];

/** Player IDs: 0-4 Radiant, 5-9 Dire. */
const allyOf = (id) => id - (id % 5) + (((id % 5) + 1) % 5);
const enemyOf = (id) => (id + 5) % 10;

/**
 * A tiny game: mutate `s`, then tick() to send a payload.
 *
 *   team, slot  what player.team_name / team_slot say
 *   id          the player ID GSI puts on our items (normally slot, +5 on Dire)
 *   couriers    send the couriers block (our courier plus an ally's)
 *   ownCourier  false: the block holds only the ally's courier
 *   groundMs    the tracker option (default 30 s)
 */
function game({ gold = 600, team = 'radiant', slot = 0, id, couriers = false, ownCourier = true, groundMs } = {}) {
  const events = [];
  const tracker = createNetWorthTracker({ costs, meta, groundMs, log: (message) => events.push(message) });
  const me = id ?? (team === 'dire' ? 5 : 0) + slot;
  const s = {
    matchid: '8000000001',
    heroId: 1,
    gold,
    income: 0,
    deaths: 0,
    alive: true,
    bb: 0,
    shard: false,
    scepter: false,
    items: {},
    courier: couriers ? [] : null, // [{ name, owner }]
  };
  let now = 1_000_000;
  let last = null;

  const g = {
    s,
    me,
    ally: allyOf(me),
    enemy: enemyOf(me),
    events,
    tracker,
    tick(...omit) {
      now += 100;
      const payload = {
        map: { matchid: s.matchid, game_state: 'DOTA_GAMERULES_STATE_GAME_IN_PROGRESS', clock_time: 600 },
        player: {
          team_name: team,
          team_slot: slot,
          gold: s.gold,
          deaths: s.deaths,
          gold_from_hero_kills: 0,
          gold_from_creep_kills: s.income,
          gold_from_summon_kills: 0,
          gold_from_income: 0,
          gold_from_shared: 0,
        },
        hero: {
          id: s.heroId,
          alive: s.alive,
          buyback_cooldown: s.bb,
          aghanims_shard: s.shard,
          aghanims_scepter: s.scepter,
        },
        items: Object.fromEntries(
          SLOTS.map((key) => {
            const item = s.items[key];
            if (!item) return [key, { name: 'empty' }];
            const out = { name: item.name, purchaser: item.purchaser };
            if (item.charges !== undefined) out.charges = item.charges;
            return [key, out];
          })
        ),
      };
      if (s.courier) {
        const items = (list, owner) =>
          Object.fromEntries(list.map((item, i) => [`item${i}`, { name: item.name, owner: item.owner ?? owner }]));
        payload.couriers = {
          ...(ownCourier ? { courier0: { owner: me, alive: true, items: items(s.courier, me) } } : {}),
          courier1: { owner: g.ally, alive: true, items: items([{ name: 'item_blink' }], g.ally) },
        };
      }
      for (const block of omit) delete payload[block];
      last = tracker.update(payload, now);
      return last.total;
    },
    wait(ms) {
      now += ms;
    },
    nw() {
      return last.total;
    },
    earn(amount) {
      s.gold += amount;
      s.income += amount;
    },
    put(key, name, charges, purchaser = me) {
      s.items[key] = { name, charges, purchaser };
    },
    take(key) {
      const item = s.items[key];
      delete s.items[key];
      return item;
    },
    /** Buy into a slot: gold and item change in the same payload. */
    buy(key, name, charges) {
      s.gold -= cost(name);
      g.put(key, name, charges);
    },
    /** Onto our courier (needs `couriers`). */
    courier(name, owner) {
      s.courier.push({ name, owner });
    },
    uncourier(name) {
      const i = s.courier.findIndex((item) => item.name === name);
      assert.ok(i >= 0, `${name} not on the courier`);
      s.courier.splice(i, 1);
    },
    pool() {
      return tracker.summary(now);
    },
  };
  return g;
}

/** Nothing left in the ledger. */
function clean(g) {
  const { offscreen, credit } = g.pool();
  assert.deepEqual({ offscreen, credit }, { offscreen: [], credit: 0 }, 'ledger should be empty');
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/* ------------------------------------------------- courier, drops, buys */

test('dropping an item and picking it up keeps net worth', () => {
  const g = game();
  g.put('slot0', 'item_blink');
  const base = g.tick();
  assert.equal(base, 600 + cost('item_blink'));

  g.take('slot0');
  assert.equal(g.tick(), base, 'after drop');
  g.wait(30000);
  g.put('slot3', 'item_blink');
  assert.equal(g.tick(), base, 'after pickup');
  clean(g);
});

test('without courier data a dropped item keeps counting', () => {
  const g = game();
  g.put('slot0', 'item_blink');
  const base = g.tick();
  g.take('slot0');
  g.tick();
  g.wait(120000);
  assert.equal(g.tick(), base, 'could be on the courier, so still counted');
  assert.equal(g.pool().courierData, false);
});

test('stash -> courier -> inventory keeps net worth', () => {
  const g = game({ gold: 3000 });
  const base = g.tick();
  g.buy('stash0', 'item_blade_of_alacrity');
  assert.equal(g.tick(), base, 'bought to stash');
  g.take('stash0');
  assert.equal(g.tick(), base, 'courier picked it up');
  g.wait(40000);
  g.put('slot1', 'item_blade_of_alacrity');
  assert.equal(g.tick(), base, 'delivered');
  clean(g);
});

test('bought straight into the courier, then delivered', () => {
  const g = game({ gold: 2000 });
  const base = g.tick();
  g.s.gold -= cost('item_ring_of_health');
  assert.equal(g.tick(), base, 'gold spent, nothing in view');
  assert.equal(g.pool().credit, cost('item_ring_of_health'));
  g.wait(50000);
  g.put('slot0', 'item_ring_of_health');
  assert.equal(g.tick(), base, 'delivered');
  assert.equal(g.pool().credit, 0);
});

test('gold and item arriving in different payloads', () => {
  const g = game({ gold: 3000 });
  const base = g.tick();
  g.s.gold -= cost('item_broadsword');
  assert.equal(g.tick('items'), base, 'gold first');
  g.put('stash0', 'item_broadsword');
  assert.equal(g.tick('player'), base, 'item next payload');
  clean(g);
});

test('selling refunds half', () => {
  const g = game();
  g.put('slot0', 'item_blink');
  const base = g.tick();
  g.take('slot0');
  g.s.gold += cost('item_blink') / 2;
  assert.equal(g.tick(), base - cost('item_blink') / 2);
  clean(g);
});

test('selling with the refund one payload later', () => {
  const g = game();
  g.put('stash0', 'item_blink');
  const base = g.tick();
  g.take('stash0');
  g.tick();
  g.s.gold += cost('item_blink') / 2;
  assert.equal(g.tick(), base - cost('item_blink') / 2);
  clean(g);
});

test('selling within 10 s refunds everything', () => {
  const g = game({ gold: 3000 });
  const base = g.tick();
  g.buy('slot0', 'item_blink');
  g.tick();
  g.take('slot0');
  g.s.gold += cost('item_blink');
  assert.equal(g.tick(), base);
});

/* ---------------------------------------------------------- consumables */

test('buying a tango lowers net worth by its cost', () => {
  const g = game();
  const base = g.tick();
  g.buy('slot0', 'item_tango', 3);
  assert.equal(g.tick(), base - cost('item_tango'));
  clean(g);
});

test('buying a mango and a salve into the stash lowers net worth', () => {
  const g = game();
  const base = g.tick();
  g.buy('stash0', 'item_enchanted_mango', 1);
  g.buy('stash1', 'item_flask', 1);
  assert.equal(g.tick(), base - cost('item_enchanted_mango') - cost('item_flask'));
  clean(g);
});

test('using tango charges changes nothing', () => {
  const g = game();
  g.put('slot0', 'item_tango', 3);
  const base = g.tick();
  assert.equal(base, 600, 'tangos are not counted');
  g.put('slot0', 'item_tango', 2);
  assert.equal(g.tick(), base);
  g.put('slot0', 'item_tango', 1);
  assert.equal(g.tick(), base);
  g.take('slot0');
  assert.equal(g.tick(), base, 'last charge used');
  clean(g);
});

test('buying onto a stack lowers net worth by the cost', () => {
  const g = game();
  g.put('slot1', 'item_clarity', 1);
  const base = g.tick();
  g.s.gold -= cost('item_clarity');
  g.put('slot1', 'item_clarity', 2);
  assert.equal(g.tick(), base - cost('item_clarity'));
  clean(g);
});

test('selling a consumable raises net worth by the refund', () => {
  const g = game();
  g.put('slot0', 'item_tango', 3);
  const base = g.tick();
  g.take('slot0');
  g.s.gold += cost('item_tango') / 2;
  assert.equal(g.tick(), base + cost('item_tango') / 2);
  clean(g);
});

test('a clarity on the courier is not taken for a purchase when it comes back', () => {
  const g = game();
  const base = g.tick();
  g.buy('stash2', 'item_clarity', 1);
  assert.equal(g.tick(), base - cost('item_clarity'));
  g.take('stash2');
  assert.equal(g.tick(), base - cost('item_clarity'), 'on the courier');
  g.wait(30000);
  g.put('slot2', 'item_clarity', 1);
  assert.equal(g.tick(), base - cost('item_clarity'), 'delivered');
  clean(g);
});

test('courier merging tangos into a stack keeps net worth', () => {
  const g = game();
  g.put('slot0', 'item_tango', 2);
  g.put('stash0', 'item_tango', 3);
  const base = g.tick();
  g.take('stash0');
  assert.equal(g.tick(), base, 'on courier');
  g.put('slot0', 'item_tango', 5);
  assert.equal(g.tick(), base, 'merged');
  clean(g);
});

test('TP scroll is not counted, buying one costs its price', () => {
  const g = game();
  g.put('teleport0', 'item_tpscroll', 1);
  const base = g.tick();
  g.take('teleport0');
  assert.equal(g.tick(), base, 'last charge used');
  g.buy('teleport0', 'item_tpscroll', 1);
  assert.equal(g.tick(), base - cost('item_tpscroll'));
  clean(g);
});

test('consumable bought into the courier, no courier data: cost leaves on delivery', () => {
  const g = game();
  const base = g.tick();
  g.s.gold -= cost('item_tango');
  assert.equal(g.tick(), base, 'could be anything on the courier');
  g.wait(40000);
  g.put('slot0', 'item_tango', 3);
  assert.equal(g.tick(), base - cost('item_tango'), 'delivered');
  clean(g);
});

test('consumable bought into the courier, with courier data: cost leaves at once', () => {
  const g = game({ couriers: true });
  const base = g.tick();
  g.s.gold -= cost('item_tango');
  g.courier('item_tango');
  assert.equal(g.tick(), base - cost('item_tango'));
  g.wait(40000);
  g.uncourier('item_tango');
  g.put('slot0', 'item_tango', 3);
  assert.equal(g.tick(), base - cost('item_tango'), 'delivered');
  clean(g);
});

/* ------------------------------------------- with courier data: 30-s rule */

test('a dropped item counts for 30 s, then not, and again once picked up', () => {
  const g = game({ couriers: true });
  g.put('slot0', 'item_blink');
  const base = g.tick();
  assert.equal(g.pool().courierData, true);

  g.take('slot0');
  assert.equal(g.tick(), base, 'just dropped');
  assert.equal(g.pool().offscreen[0].where, 'ground');
  g.wait(29000);
  assert.equal(g.tick(), base, 'at 29 s');
  g.wait(2000);
  assert.equal(g.tick(), base - cost('item_blink'), 'at 31 s: taken as destroyed');
  clean(g);

  g.wait(10000);
  g.put('slot1', 'item_blink');
  assert.equal(g.tick(), base, 'picked up again');
  clean(g);
});

test('a dropped item picked up within 30 s just keeps counting', () => {
  const g = game({ couriers: true });
  g.put('slot0', 'item_blink');
  const base = g.tick();
  g.take('slot0');
  g.tick();
  g.wait(20000);
  g.put('slot0', 'item_blink');
  assert.equal(g.tick(), base);
  clean(g);
  g.wait(20000);
  assert.equal(g.tick(), base, 'no expiry left behind');
});

test('a courier item held 2 min stays counted', () => {
  const g = game({ couriers: true });
  g.put('slot0', 'item_blink');
  const base = g.tick();
  g.take('slot0');
  g.courier('item_blink');
  assert.equal(g.tick(), base, 'onto the courier');
  clean(g);
  g.wait(120000);
  assert.equal(g.tick(), base, 'two minutes later');
  g.uncourier('item_blink');
  g.put('slot2', 'item_blink');
  assert.equal(g.tick(), base, 'delivered');
  clean(g);
});

test('bought into the courier with courier data, delivered 2 min later', () => {
  const g = game({ gold: 3000, couriers: true });
  const base = g.tick();
  g.s.gold -= cost('item_blink');
  g.courier('item_blink');
  assert.equal(g.tick(), base);
  clean(g);
  g.wait(120000);
  assert.equal(g.tick(), base);
  g.uncourier('item_blink');
  g.put('slot0', 'item_blink');
  assert.equal(g.tick(), base, 'delivered');
});

test('courier data showing up mid-game does not double count', () => {
  const g = game();
  g.put('stash0', 'item_blink');
  const base = g.tick();
  g.take('stash0');
  assert.equal(g.tick(), base, 'out of view');
  g.s.courier = [{ name: 'item_blink' }];
  assert.equal(g.tick(), base, 'now seen on the courier');
  clean(g);
  g.wait(60000);
  assert.equal(g.tick(), base);
});

test('a courier block without our courier does not start the 30-s rule', () => {
  const g = game({ couriers: true, ownCourier: false });
  g.put('slot0', 'item_blink');
  const base = g.tick();
  assert.equal(g.pool().courierData, false);
  g.take('slot0');
  g.tick();
  g.wait(60000);
  assert.equal(g.tick(), base, 'could be on the courier, so still counted');
});

test('droppedItemSeconds 0 keeps dropped items counted', () => {
  const g = game({ couriers: true, groundMs: 0 });
  g.put('slot0', 'item_blink');
  const base = g.tick();
  g.take('slot0');
  g.tick();
  g.wait(120000);
  assert.equal(g.tick(), base);
});

/* ------------------------------------------------------------ combining */

test('combining with a recipe keeps net worth', () => {
  const g = game({ gold: 1000 });
  g.put('slot0', 'item_blade_of_alacrity');
  g.put('slot1', 'item_boots_of_elves');
  const base = g.tick();
  g.take('slot0');
  g.take('slot1');
  g.s.gold -= cost('item_recipe_yasha');
  g.put('slot0', 'item_yasha');
  assert.equal(g.tick(), base);
  clean(g);
});

test('buying the rest of an item keeps net worth', () => {
  const g = game({ gold: 2000 });
  g.put('slot2', 'item_blade_of_alacrity');
  const base = g.tick();
  g.take('slot2');
  g.buy('slot2', 'item_yasha');
  g.s.gold += cost('item_blade_of_alacrity');
  assert.equal(g.tick(), base);
  clean(g);
});

test('dagon upgrade keeps net worth', () => {
  const g = game({ gold: 2000 });
  g.put('slot0', 'item_dagon');
  const base = g.tick();
  g.take('slot0');
  g.s.gold -= cost('item_recipe_dagon');
  g.put('slot0', 'item_dagon_2');
  assert.equal(cost('item_dagon_2'), cost('item_dagon') + cost('item_recipe_dagon'));
  assert.equal(g.tick(), base);
  clean(g);
});

test('combining on the courier keeps net worth', () => {
  const g = game({ gold: 2000 });
  g.put('stash0', 'item_blade_of_alacrity');
  const base = g.tick();
  g.take('stash0');
  assert.equal(g.tick(), base, 'blade on courier');
  g.s.gold -= cost('item_boots_of_elves') + cost('item_recipe_yasha');
  assert.equal(g.tick(), base, 'rest bought into the courier');
  g.wait(40000);
  g.put('slot0', 'item_yasha');
  assert.equal(g.tick(), base, 'delivered combined');
  clean(g);
});

test('combining on the courier with courier data keeps net worth', () => {
  const g = game({ gold: 2000, couriers: true });
  g.put('slot0', 'item_blade_of_alacrity');
  const base = g.tick();
  g.take('slot0');
  g.courier('item_blade_of_alacrity');
  assert.equal(g.tick(), base, 'blade on courier');
  g.s.gold -= cost('item_boots_of_elves') + cost('item_recipe_yasha');
  g.uncourier('item_blade_of_alacrity');
  g.courier('item_yasha');
  assert.equal(g.tick(), base, 'combined on the courier');
  clean(g);
});

test('disassembling keeps net worth', () => {
  const g = game();
  g.put('slot0', 'item_yasha');
  const base = g.tick();
  g.put('slot0', 'item_blade_of_alacrity');
  g.put('slot1', 'item_boots_of_elves');
  g.put('slot2', 'item_recipe_yasha');
  assert.equal(g.tick(), base);
  clean(g);
});

/* ------------------------------------------------------ death, buyback */

test('death loses only the gold', () => {
  const g = game({ gold: 1500 });
  g.put('slot0', 'item_blink');
  const base = g.tick();
  g.s.deaths++;
  g.s.alive = false;
  g.s.gold -= 230;
  assert.equal(g.tick(), base - 230);
  assert.equal(g.pool().credit, 0);
});

test('death gold lost a payload before the death shows up', () => {
  const g = game({ gold: 1500 });
  const base = g.tick();
  g.s.gold -= 230;
  g.tick();
  g.s.deaths++;
  g.s.alive = false;
  assert.equal(g.tick(), base - 230);
  assert.equal(g.pool().credit, 0);
});

test('gem is lost on death', () => {
  const g = game({ gold: 1500 });
  g.put('slot0', 'item_gem');
  const base = g.tick();
  g.take('slot0');
  g.s.deaths++;
  g.s.alive = false;
  g.s.gold -= 100;
  assert.equal(g.tick(), base - cost('item_gem') - 100);
});

test('buyback costs its gold', () => {
  const g = game({ gold: 3000 });
  g.s.alive = false;
  const base = g.tick();
  g.s.alive = true;
  g.s.bb = 480;
  g.s.gold -= 1200;
  assert.equal(g.tick(), base - 1200);
  assert.equal(g.pool().credit, 0);
});

/* ------------------------------------------- consumed but still counted */

test('Aghanim\'s Shard used on purchase keeps net worth', () => {
  const g = game({ gold: 2000 });
  const base = g.tick();
  g.s.gold -= cost('item_aghanims_shard');
  assert.equal(g.tick(), base);
  g.wait(600000);
  assert.equal(g.tick(), base, 'still counted much later');
});

test('Shard bought with courier data stays counted and is not spent on pickups', () => {
  const g = game({ gold: 2000, couriers: true });
  g.put('slot0', 'item_blink');
  const base = g.tick();
  g.s.gold -= cost('item_aghanims_shard');
  g.s.shard = true;
  assert.equal(g.tick(), base);
  assert.equal(g.pool().credit, 0, 'credit became the Shard');
  assert.deepEqual(
    g.pool().offscreen.map((e) => [e.name, e.where]),
    [['item_aghanims_shard', 'consumed']]
  );
  // A drop that expires, then a pickup: the Shard must not pay for it.
  g.take('slot0');
  g.tick();
  g.wait(31000);
  assert.equal(g.tick(), base - cost('item_blink'));
  g.put('slot0', 'item_blink');
  assert.equal(g.tick(), base);
  g.wait(600000);
  assert.equal(g.tick(), base, 'still counted much later');
});

test('Shard already owned when the overlay starts does not eat later credit', () => {
  const g = game({ gold: 3000 });
  g.s.shard = true;
  const base = g.tick();
  g.s.gold -= cost('item_blink');
  assert.equal(g.tick(), base, 'bought into the courier');
  g.wait(30000);
  g.put('slot0', 'item_blink');
  assert.equal(g.tick(), base, 'delivered');
  clean(g);
});

test('moon shard consumed still counts', () => {
  const g = game({ couriers: true });
  g.put('slot0', 'item_moon_shard');
  const base = g.tick();
  g.take('slot0');
  assert.equal(g.tick(), base);
  g.wait(120000);
  assert.equal(g.tick(), base, 'not a ground item');
});

/* --------------------------------------------------------------- Rapier */

test('Rapier dropped stops counting, picked up counts again', () => {
  const g = game();
  g.put('slot0', 'item_rapier');
  const base = g.tick();
  g.take('slot0');
  assert.equal(g.tick(), base - cost('item_rapier'), 'dropped');
  clean(g);
  g.wait(5000);
  g.put('slot0', 'item_rapier');
  assert.equal(g.tick(), base, 'picked up');
  clean(g);
});

test('Rapier lost on death', () => {
  const g = game({ gold: 1500 });
  g.put('slot0', 'item_rapier');
  const base = g.tick();
  g.take('slot0');
  g.s.deaths++;
  g.s.alive = false;
  g.s.gold -= 300;
  assert.equal(g.tick(), base - cost('item_rapier') - 300);
  clean(g);
});

test('Rapier bought keeps net worth', () => {
  const g = game({ gold: 6000 });
  const base = g.tick();
  g.buy('slot0', 'item_rapier');
  assert.equal(g.tick(), base);
  clean(g);
});

test('Rapier combined from Relic and Demon Edge keeps net worth', () => {
  const g = game();
  g.put('slot0', 'item_relic');
  g.put('slot1', 'item_demon_edge');
  const base = g.tick();
  assert.equal(cost('item_rapier'), cost('item_relic') + cost('item_demon_edge'));
  g.take('slot0');
  g.take('slot1');
  g.put('slot0', 'item_rapier');
  assert.equal(g.tick(), base);
  clean(g);
});

test('Rapier picked up does not take credit for an item on the courier', () => {
  const g = game({ gold: 3000 });
  g.put('slot0', 'item_rapier');
  const base = g.tick();
  g.take('slot0');
  assert.equal(g.tick(), base - cost('item_rapier'), 'dropped');
  g.s.gold -= cost('item_blink');
  g.tick();
  g.wait(10000);
  g.put('slot0', 'item_rapier');
  assert.equal(g.tick(), base, 'picked up');
  g.put('slot1', 'item_blink');
  assert.equal(g.tick(), base, 'courier delivered');
  clean(g);
});

/* -------------------------------------------------- other players' items */

test('an ally\'s item picked up does not count', () => {
  const g = game();
  const base = g.tick();
  g.put('slot2', 'item_blink', undefined, g.ally);
  assert.equal(g.tick(), base);
  g.take('slot2');
  assert.equal(g.tick(), base, 'dropped again');
  clean(g);
});

test('an enemy\'s item (not Rapier) does not count', () => {
  const g = game();
  const base = g.tick();
  g.put('slot2', 'item_gem', undefined, g.enemy);
  assert.equal(g.tick(), base);
});

test('an ally\'s Rapier does not count', () => {
  const g = game();
  const base = g.tick();
  g.put('slot1', 'item_rapier', undefined, g.ally);
  assert.equal(g.tick(), base);
});

test('an enemy\'s Rapier counts while held', () => {
  const g = game();
  const base = g.tick();
  g.put('slot1', 'item_rapier', undefined, g.enemy);
  assert.equal(g.tick(), base + cost('item_rapier'), 'picked up');
  g.take('slot1');
  assert.equal(g.tick(), base, 'dropped');
});

test('Dire: own ID is team slot + 5', () => {
  const g = game({ team: 'dire', slot: 2 });
  assert.equal(g.me, 7);
  const base = g.tick();
  g.put('slot0', 'item_blink');
  assert.equal(g.tick(), base + cost('item_blink'), 'own item');
  g.put('slot1', 'item_rapier', undefined, 5);
  assert.equal(g.tick(), base + cost('item_blink'), 'ally Rapier');
  g.put('slot2', 'item_rapier', undefined, 1);
  assert.equal(g.tick(), base + cost('item_blink') + cost('item_rapier'), 'enemy Rapier');
  assert.equal(g.pool().selfId, 7);
});

test('an ally\'s items on our courier or their own are ignored', () => {
  const g = game({ couriers: true });
  const base = g.tick();
  assert.equal(base, 600, 'ally courier carries a blink');
  g.courier('item_blink', g.ally);
  assert.equal(g.tick(), base, 'ally item on our courier');
});

test('player ID is learned from the first purchase', () => {
  const g = game({ gold: 3000, slot: 0, id: 3 });
  const base = g.tick();
  g.buy('slot0', 'item_blink');
  assert.equal(g.tick(), base, 'bought');
  assert.equal(g.pool().selfId, 3);
  g.put('slot1', 'item_blink', undefined, 0);
  assert.equal(g.tick(), base, 'player 0 is an ally now');
  clean(g);
});

/* ------------------------------------------------------------- plumbing */

test('income does not disturb the ledger', () => {
  const g = game();
  g.put('slot0', 'item_blink');
  const base = g.tick();
  g.take('slot0');
  g.earn(45);
  assert.equal(g.tick(), base + 45, 'drop while a creep dies');
  g.earn(120);
  assert.equal(g.tick(), base + 165);
  assert.equal(g.pool().offscreen.length, 1);
});

test('income fields a payload behind gold do not become credit', () => {
  const g = game();
  const base = g.tick();
  g.s.gold += 45; // gold first ...
  g.tick();
  g.s.income += 45; // ... the gold_from_* field next payload
  assert.equal(g.tick(), base + 45);
  assert.equal(g.pool().credit, 0);
});

test('income fields a payload ahead of gold do not become credit', () => {
  const g = game();
  const base = g.tick();
  g.s.income += 45; // gold_from_* first ...
  g.tick();
  g.s.gold += 45; // ... gold next payload
  assert.equal(g.tick(), base + 45);
  assert.equal(g.pool().credit, 0);
});

test('income lost to the 99,999 gold cap is not credit (Hero Demo)', () => {
  const g = game({ gold: 99990 });
  g.put('slot0', 'item_blink');
  g.tick();
  g.s.income += 40; // only 9 of it fits under the cap
  g.s.gold = 99999;
  const capped = 99999 + cost('item_blink');
  assert.equal(g.tick(), capped);
  for (let i = 0; i < 20; i++) {
    g.s.income += 40; // creep kills and passive gold, but gold stays capped
    assert.equal(g.tick(), capped, `tick ${i}`);
  }
  assert.equal(g.pool().credit, 0);
});

test('buying at the gold cap still costs its price', () => {
  const g = game({ gold: 99999 });
  const base = g.tick();
  g.buy('slot0', 'item_blink');
  assert.equal(g.tick(), base, 'gold became the item');
  g.s.income += 40;
  g.s.gold += 40;
  assert.equal(g.tick(), base + 40);
  clean(g);
});

test('a new match starts a new ledger', () => {
  const g = game();
  g.put('slot0', 'item_blink');
  g.tick();
  g.take('slot0');
  g.tick();
  assert.equal(g.pool().offscreen.length, 1);
  g.s.matchid = '8000000002';
  g.s.gold = 600;
  g.s.income = 0;
  assert.equal(g.tick(), 600);
  clean(g);
});

test('missing blocks reuse the last values', () => {
  const g = game({ couriers: true });
  g.put('slot0', 'item_blink');
  g.courier('item_broadsword');
  const base = g.tick();
  assert.equal(base, 600 + cost('item_blink') + cost('item_broadsword'));
  assert.equal(g.tick('items'), base);
  assert.equal(g.tick('couriers'), base);
  assert.equal(g.tick('player', 'hero'), base);
});

/* ----------------------------------------------------------------- run */

let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`  ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${err.message.split('\n').join('\n        ')}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
