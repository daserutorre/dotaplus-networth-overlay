'use strict';

/* ==================================================================
 * Net worth from GSI, the way the game counts it.
 *
 * GSI has no net worth for the local player, so it is rebuilt:
 *
 *     net worth = gold + own items in view (hero, stash, courier) + ledger
 *
 * The game's rules, as followed here:
 *
 *   - Consumables (tango, salve, mango, wards, TP...) don't count: buying
 *     one lowers net worth by its cost. Moon Shard, Aghanim's Shard and
 *     Blessing do count, also once consumed.
 *   - Only your own items count, going by the `purchaser` GSI puts on each
 *     item. The exception is an enemy's Divine Rapier taken after a kill.
 *   - A Divine Rapier only counts while you hold it.
 *   - Items on the courier count. With GSI's `couriers` block they are in
 *     view; without it they sit in the ledger below.
 *   - A dropped item counts until it is destroyed. GSI doesn't show the
 *     ground, so after `groundMs` (30 s) it is taken as destroyed, and it
 *     counts again if picked up. This needs the courier data to tell the
 *     ground from the courier; without it dropped items keep counting.
 *
 * Each payload is compared with the previous one:
 *
 *   - An item that leaves view goes into the ledger, unless it was sold
 *     (gold came back for it), used up, or is a Rapier.
 *   - Gold spent pays for what appeared, at purchase price. Gold spent with
 *     nothing appearing (bought into an unseen courier, Shard consumed on
 *     purchase) is kept as credit.
 *   - An item that comes into view without being paid for is taken back out
 *     of the ledger: from the courier, off the ground, or combined there.
 *     If the ledger has nothing for it, it is new value (picked up).
 *   - Death and buyback gold is a real loss and never becomes credit.
 *
 * No Electron dependency, so scripts/test-networth.js can run it in node.
 * ================================================================== */

/** Slots whose items can be used. Backpack, stash and courier items can't. */
const ACTIVE_SLOT = /^(slot[0-5]|teleport\d|neutral\d)$/;

const INCOME_KEYS = [
  'gold_from_hero_kills',
  'gold_from_creep_kills',
  'gold_from_summon_kills',
  'gold_from_income',
  'gold_from_shared',
];

/** Consumed, but the game keeps counting them. */
const KEEP_WHEN_CONSUMED = new Set(['item_moon_shard', 'item_aghanims_shard', 'item_ultimate_scepter_2']);

/** Consumables that have no charges in the item data. */
const EXTRA_CONSUMABLES = ['item_ward_dispenser'];

/** Not consumables, but destroyed when their charges run out. */
const BREAKS_WHEN_EMPTY = new Set(['item_infused_raindrop']);

/** Dropped on death and usually taken by the enemy. */
const LOST_ON_DEATH = new Set(['item_gem']);

/** Counts only while held: on the ground it belongs to whoever picks it up. */
const RAPIER = 'item_rapier';

/** Bought and consumed at once, so never seen: the hero flag that shows them. */
const BOUGHT_AS_BUFF = [
  { name: 'item_aghanims_shard', flag: 'shard', holding: ['item_aghanims_shard'] },
  { name: 'item_ultimate_scepter_2', flag: 'scepter', holding: ['item_ultimate_scepter', 'item_ultimate_scepter_2'] },
];

/** Player IDs 0-4 are Radiant, 5-9 Dire. */
const TEAM_SIZE = 5;

/** Ledger entries this young may pay for any item (combines, upgrades). */
const RECENT_MS = 3000;

/** Gold that comes and goes within this window nets out (GSI fields update a tick apart). */
const WINDOW_MS = 2000;

/** How long a dropped item counts before it is taken as destroyed. */
const GROUND_MS = 30000;

/** Gold can't go higher (Hero Demo starts there); income past it is lost, not spent. */
const GOLD_CAP = 99999;

const num = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const isObject = (value) => Boolean(value) && typeof value === 'object';

const sum = (list, key = 'value') => list.reduce((total, entry) => total + entry[key], 0);

/** Equal within rounding: 3 gold or 3%. */
const near = (a, b) => Math.abs(a - b) <= Math.max(3, 0.03 * b);

/** A player ID, or null when absent (-1 is "nobody"). */
const playerId = (value) => {
  const n = num(value);
  return n !== null && n >= 0 ? n : null;
};

const teamOf = (id) => (id < TEAM_SIZE ? 'radiant' : 'dire');

function createNetWorthTracker({ costs = {}, meta = {}, groundMs = GROUND_MS, log = () => {} } = {}) {
  const baseCharges = meta.consumable || {};
  const components = meta.components || {};
  const consumables = new Set([
    ...Object.keys(baseCharges).filter((name) => baseCharges[name] >= 1 && !KEEP_WHEN_CONSUMED.has(name)),
    ...EXTRA_CONSUMABLES,
  ]);

  let matchId = null;
  let heroId = null;
  let team = null; // 'radiant' | 'dire'
  let selfId = null; // our player ID: the purchaser on our own items
  let learnedSelf = false; // selfId came from a purchase, not the team slot
  let courierData = false; // GSI sends the courier's contents
  let prev = null; // last known state, see snapshot()
  let pool = []; // [{ name, value, price, at, ground, kept }] own items out of view
  let away = []; // [{ name, price }] consumables out of view: worth 0, matched when back
  let credit = []; // [{ value, at }] gold spent on items not seen yet
  let residue = []; // [{ value, at }] unexplained gold gains, netted against spending
  let expired = new Set(); // names that timed out on the ground, for the log
  let buffOn = {}; // hero flag -> when it turned on (Shard, Blessing)

  function reset(reason) {
    if (prev && (pool.length || credit.length)) log(`ledger reset (${reason})`);
    prev = null;
    pool = [];
    away = [];
    credit = [];
    residue = [];
    expired = new Set();
    buffOn = {};
    learnedSelf = false;
    courierData = false;
  }

  function groundLimit() {
    const ms = typeof groundMs === 'function' ? groundMs() : groundMs;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  /* ---------------------------------------------------------- reading items */

  /** `price` is what buying it costs; `value` is what it adds to net worth. */
  function readItem(item) {
    if (!isObject(item) || typeof item.name !== 'string' || !item.name || item.name === 'empty') return null;
    const name = item.name;
    const cost = costs[name];
    if (typeof cost !== 'number' || cost <= 0) return null;

    const charges = num(item.charges) ?? num(item.item_charges);
    const consumable = consumables.has(name);
    const base = baseCharges[name];
    const price = consumable && base > 0 && charges !== null && charges >= 0 ? (cost / base) * charges : cost;
    return { name, charges, price, value: consumable ? 0 : price };
  }

  /** Someone else's item doesn't count, unless it is an enemy's Rapier we now hold. */
  function counts(owner, name) {
    if (owner === null || selfId === null || owner === selfId) return true;
    return name === RAPIER && team !== null && teamOf(owner) !== team;
  }

  /** Own items by slot (courier ones as "courier0.item1"), and the others' items on the hero. */
  function readAll(raw) {
    const items = {};
    const foreign = [];

    for (const [slot, item] of Object.entries(raw.items)) {
      const entry = readItem(item);
      if (!entry) continue;
      const owner = playerId(item.purchaser);
      if (counts(owner, entry.name)) items[slot] = entry;
      else foreign.push({ slot, owner, ...entry });
    }

    for (const [key, courier] of ownCouriers(raw.couriers)) {
      for (const [slot, item] of Object.entries(courier.items)) {
        const entry = readItem(item);
        if (!entry) continue;
        const owner = playerId(item.owner) ?? playerId(item.purchaser) ?? playerId(courier.owner);
        if (owner === null || owner === selfId) items[`${key}.${slot}`] = entry;
      }
    }

    return { items, foreign };
  }

  /** Our courier(s) with their contents. Without a player ID there is no telling whose is whose. */
  function ownCouriers(couriers) {
    if (selfId === null || !isObject(couriers)) return [];
    return Object.entries(couriers).filter(
      ([, courier]) => isObject(courier) && isObject(courier.items) && playerId(courier.owner) === selfId
    );
  }

  function snapshot(payload) {
    const player = payload.player || {};
    const hero = payload.hero || {};

    const teamName = typeof player.team_name === 'string' ? player.team_name.toLowerCase() : null;
    if (teamName === 'radiant' || teamName === 'dire') team = teamName;
    const teamSlot = num(player.team_slot);
    if (!learnedSelf && team && teamSlot !== null && teamSlot >= 0) {
      selfId = (team === 'dire' ? TEAM_SIZE : 0) + teamSlot;
    }

    // Only once our own courier's contents show is the ground told apart from the courier.
    if (!courierData && ownCouriers(payload.couriers).length) {
      courierData = true;
      log('courier contents in view: dropped items count for a limited time');
    }

    const raw = {
      items: isObject(payload.items) ? payload.items : prev ? prev.raw.items : {},
      couriers: isObject(payload.couriers) ? payload.couriers : prev ? prev.raw.couriers : {},
    };

    const incomeKeys = INCOME_KEYS.filter((key) => num(player[key]) !== null);
    const income = incomeKeys.length
      ? incomeKeys.reduce((total, key) => total + num(player[key]), 0)
      : prev
        ? prev.income
        : 0;
    const flag = (value, key, fallback) => (typeof value === 'boolean' ? value : prev ? prev[key] : fallback);

    return {
      gold: num(player.gold) ?? (prev ? prev.gold : null),
      income,
      deaths: num(player.deaths) ?? (prev ? prev.deaths : 0),
      alive: flag(hero.alive, 'alive', true),
      buybackCd: num(hero.buyback_cooldown) ?? (prev ? prev.buybackCd : 0),
      shard: flag(hero.aghanims_shard, 'shard', false),
      scepter: flag(hero.aghanims_scepter, 'scepter', false),
      raw,
      ...readAll(raw),
    };
  }

  /**
   * What we just bought is ours, so if it shows another purchaser than the
   * team slot suggested, that purchaser is our ID. Both states are re-read
   * under it, so the correction itself changes nothing.
   */
  function learnSelf(cur, spent) {
    if (learnedSelf) return;
    const fresh = cur.foreign.filter((f) => !prev.foreign.some((p) => p.slot === f.slot && p.name === f.name));
    const bought = fresh.find((f) => near(spent, f.price));
    if (!bought) return;

    selfId = bought.owner;
    learnedSelf = true;
    if (!team) team = teamOf(selfId);
    log(`player id is ${selfId} (bought ${bought.name})`);
    Object.assign(prev, readAll(prev.raw));
    Object.assign(cur, readAll(cur.raw));
  }

  /* ----------------------------------------------------------- the ledger */

  /** Take up to `need` gold from pool entries that pass `accept`. Returns what is still needed. */
  function takeFromPool(need, accept, taken) {
    for (const entry of pool) {
      if (need <= 0.5) break;
      if (entry.value <= 0 || !accept(entry)) continue;
      const take = Math.min(need, entry.value);
      entry.value -= take;
      need -= take;
      taken.push(entry.name);
    }
    pool = pool.filter((entry) => entry.value > 0.5);
    return need;
  }

  /** Newest credit first. Older than WINDOW_MS only with `allowOld`. */
  function takeFromCredit(need, allowOld, now) {
    for (let i = credit.length - 1; i >= 0 && need > 0.5; i--) {
      const entry = credit[i];
      if (!allowOld && now - entry.at > WINDOW_MS) continue;
      const take = Math.min(need, entry.value);
      entry.value -= take;
      need -= take;
    }
    credit = credit.filter((entry) => entry.value > 0.5);
    return need;
  }

  function takeAway(name, need) {
    for (const entry of away) {
      if (need <= 0.5) break;
      if (entry.name !== name) continue;
      const take = Math.min(need, entry.price);
      entry.price -= take;
      need -= take;
    }
    away = away.filter((entry) => entry.price > 0.5);
    return need;
  }

  /** Net a recent amount from `list` (newest first). Returns what is left of `amount`. */
  function netAgainst(list, amount, now) {
    for (let i = list.length - 1; i >= 0 && amount > 0.5; i--) {
      const entry = list[i];
      if (now - entry.at > WINDOW_MS) break;
      const take = Math.min(amount, entry.value);
      entry.value -= take;
      amount -= take;
    }
    return amount;
  }

  function expireGround(now) {
    const limit = groundLimit();
    if (!limit) return;
    pool = pool.filter((entry) => {
      if (!entry.ground || now - entry.at <= limit) return true;
      expired.add(entry.name);
      log(
        `${entry.name} on the ground ${Math.round(limit / 1000)} s, taken as destroyed (-${Math.round(entry.value)})`
      );
      return false;
    });
  }

  /** Used from an active slot: a consumable's last charge, or an item that breaks when empty. */
  function isUsedUp(item) {
    if (!consumables.has(item.name) && !BREAKS_WHEN_EMPTY.has(item.name)) return false;
    if (!ACTIVE_SLOT.test(item.slot)) return false;
    return item.charges === null || item.charges <= 1;
  }

  /**
   * Shard or Blessing bought and consumed at once: the credit spent on it is
   * the item, counted for good. Only right after the hero flag turns on, so
   * other credit is never taken for one bought before the overlay started.
   */
  function keepBoughtBuffs(cur, now) {
    for (const { name, flag, holding } of BOUGHT_AS_BUFF) {
      if (cur[flag] && !prev[flag]) buffOn[flag] = now;
      if (!cur[flag] || !(now - (buffOn[flag] ?? -Infinity) <= RECENT_MS)) continue;
      if (pool.some((entry) => entry.kept && entry.name === name)) continue;
      if (Object.values(cur.items).some((item) => holding.includes(item.name))) continue;
      const cost = costs[name];
      if (!(cost > 0) || sum(credit) < cost - Math.max(3, 0.03 * cost)) continue;
      const left = takeFromCredit(cost, true, now);
      pool.push({ name, value: cost - left, price: cost, at: now, ground: false, kept: true });
      log(`${name} consumed on purchase, still counted`);
    }
  }

  /**
   * Items that left or came into view, by name, so moving an item between
   * slots (or onto the courier, when it is in view) is no change. A stack
   * that grew (bought onto it, or the courier merged into it) is a gain too.
   * A stack that shrank was used, and the visible total already shows that.
   */
  function diffItems(before, after) {
    const group = (items) => {
      const byName = new Map();
      for (const [slot, item] of Object.entries(items)) {
        if (!byName.has(item.name)) byName.set(item.name, []);
        byName.get(item.name).push({ slot, ...item });
      }
      return byName;
    };
    // Prefer instances whose slot no longer (or did not yet) hold the same item.
    const pick = (list, other, name, n) =>
      [...list]
        .sort((x, y) => Number(other[x.slot]?.name === name) - Number(other[y.slot]?.name === name))
        .slice(0, n);

    const was = group(before);
    const now = group(after);
    const vanished = [];
    const gains = [];

    for (const name of new Set([...was.keys(), ...now.keys()])) {
      const a = was.get(name) || [];
      const b = now.get(name) || [];
      const gone = a.length > b.length ? pick(a, after, name, a.length - b.length) : [];
      const came = b.length > a.length ? pick(b, before, name, b.length - a.length) : [];

      vanished.push(...gone);
      for (const item of came) gains.push({ name, price: item.price, value: item.value, paid: 0 });

      const growth = (key) => sum(b, key) - sum(came, key) - (sum(a, key) - sum(gone, key));
      const price = growth('price');
      if (price > 0.5) gains.push({ name, price, value: Math.max(0, growth('value')), paid: 0 });
    }

    return { vanished, gains };
  }

  /**
   * Gold came back that income doesn't explain: find what was sold. Normal
   * sells refund half; within 10 s of buying it is the full price.
   */
  function matchSale(refund, vanished, now) {
    const sells = (price, recent) => near(refund, price / 2) || (recent && near(refund, price));

    const hit = vanished.find((item) => !item.sold && sells(item.price, true));
    if (hit) {
      hit.sold = true;
      log(`${hit.name} sold (+${Math.round(refund)} gold)`);
      return true;
    }

    const unsold = vanished.filter((item) => !item.sold);
    if (unsold.length > 1 && near(refund, sum(unsold, 'price') / 2)) {
      for (const item of unsold) item.sold = true;
      log(`${unsold.map((item) => item.name).join(', ')} sold (+${Math.round(refund)} gold)`);
      return true;
    }

    const entry = pool.find((e) => !e.kept && sells(e.price, now - e.at <= RECENT_MS));
    if (entry) {
      pool = pool.filter((e) => e !== entry);
      log(`${entry.name} sold off-screen (+${Math.round(refund)} gold)`);
      return true;
    }

    return false;
  }

  function result(state) {
    if (!state || state.gold === null) return { total: null, source: 'none' };
    const all = Object.entries(state.items);
    const counted = all.filter(([, item]) => item.value > 0);
    const onCourier = counted.filter(([slot]) => slot.includes('.'));
    const visible = sum(counted.map(([, item]) => item));
    const courier = sum(onCourier.map(([, item]) => item));
    const offscreen = sum(pool);
    const credited = sum(credit);
    return {
      total: Math.round(state.gold + visible + offscreen + credited),
      gold: state.gold,
      items: Math.round(visible - courier),
      count: counted.length - onCourier.length,
      courier: Math.round(courier),
      offscreen: Math.round(offscreen),
      credit: Math.round(credited),
      source: 'computed',
    };
  }

  /* --------------------------------------------------------------- update */

  function update(payload, now = Date.now()) {
    if (!isObject(payload)) return result(prev);

    /* A new match or a different hero starts a new ledger. */
    const map = payload.map || {};
    const hero = payload.hero || {};
    const nextMatch = map.matchid !== undefined && map.matchid !== null ? String(map.matchid) : matchId;
    const nextHero = num(hero.id) > 0 ? num(hero.id) : heroId;
    if (prev && (nextMatch !== matchId || nextHero !== heroId)) {
      reset(nextMatch !== matchId ? 'new match' : 'new hero');
    }
    matchId = nextMatch;
    heroId = nextHero;

    const cur = snapshot(payload);
    if (cur.gold === null) return result(null);

    if (prev && cur.income < prev.income - 1) reset('income went back');
    if (!prev) {
      prev = cur;
      return result(cur);
    }

    expireGround(now);
    residue = residue.filter((entry) => now - entry.at <= WINDOW_MS && entry.value > 0.5);

    const died = cur.deaths > prev.deaths || (prev.alive && !cur.alive);
    const boughtBack = cur.buybackCd > prev.buybackCd + 1;
    if (died || boughtBack) {
      // Gold lost a tick before the death showed up is not a purchase either.
      const before = sum(credit);
      credit = credit.filter((entry) => now - entry.at > WINDOW_MS);
      const undone = before - sum(credit);
      if (undone > 0.5) log(`credit -${Math.round(undone)} (was ${died ? 'death' : 'buyback'} gold)`);
    }

    let other = cur.gold - prev.gold - (cur.income - prev.income);
    // At the cap, the income that didn't land was lost to it. Buying drops gold below it.
    if (cur.gold >= GOLD_CAP && other < 0) other = 0;
    if (other < -0.5 && !died && !boughtBack) learnSelf(cur, -other);
    const { vanished, gains } = diffItems(prev.items, cur.items);

    /* 1. Gold back: something was sold. Otherwise keep it to net against spending. */
    if (other > 0.5 && !matchSale(other, vanished, now)) {
      const left = netAgainst(credit, other, now);
      credit = credit.filter((entry) => entry.value > 0.5);
      if (left > 0.5) residue.push({ value: left, at: now });
    }

    /* 2. Items gone from view: sold, used up, lost, or into the ledger. */
    for (const item of vanished) {
      if (item.sold) continue;
      if (item.value <= 0) {
        // A consumable, worth nothing: only remember it so its return isn't taken for a purchase.
        if (!isUsedUp(item)) away.push({ name: item.name, price: item.price });
      } else if (item.name === RAPIER) {
        log(`${item.name} left the hero, not counted until it is back (-${Math.round(item.value)})`);
      } else if (died && LOST_ON_DEATH.has(item.name)) {
        log(`${item.name} dropped on death`);
      } else if (KEEP_WHEN_CONSUMED.has(item.name) && ACTIVE_SLOT.test(item.slot)) {
        pool.push({ name: item.name, value: item.value, price: item.price, at: now, ground: false, kept: true });
        log(`${item.name} consumed, still counted`);
      } else if (isUsedUp(item)) {
        log(`${item.name} used up`);
      } else {
        const limit = groundLimit();
        pool.push({ name: item.name, value: item.value, price: item.price, at: now, ground: courierData, kept: false });
        log(
          courierData
            ? `${item.name} dropped, ${limit ? `counted for ${Math.round(limit / 1000)} s` : 'still counted'}`
            : `${item.name} off-screen (courier/ground), ${Math.round(item.value)}`
        );
      }
    }

    /* 3. Gold spent pays for what appeared; what is left was bought out of view. */
    let spent = other < -0.5 ? -other : 0;
    if (spent && (died || boughtBack)) {
      log(`gold -${Math.round(spent)} (${died ? 'death' : 'buyback'})`);
      spent = 0;
    }
    if (spent) {
      const returning = (gain) =>
        Number(pool.some((e) => e.name === gain.name && !e.kept) || away.some((e) => e.name === gain.name));
      // Pay for new purchases before items that may be coming back from the courier.
      for (const gain of [...gains].sort((x, y) => returning(x) - returning(y))) {
        gain.paid = Math.min(spent, gain.price);
        spent -= gain.paid;
      }
      spent = netAgainst(residue, spent, now);
      if (spent > 0.5) {
        credit.push({ value: spent, at: now });
        log(`credit +${Math.round(spent)} (bought out of view)`);
      }
    }
    keepBoughtBuffs(cur, now);

    /* 4. What appeared without being paid for comes out of the ledger. */
    for (const gain of gains) {
      let need = gain.price - gain.paid;
      if (need <= 0.5) continue;

      if (gain.value <= 0) {
        // A consumable back in view, or bought where it wasn't seen (then its cost leaves now).
        need = takeAway(gain.name, need);
        const before = need;
        need = takeFromCredit(need, !courierData, now);
        if (need < before) log(`${gain.name} bought out of view (-${Math.round(before - need)})`);
        continue;
      }

      const taken = [];
      const parts = components[gain.name] || [];
      if (gain.name === RAPIER) {
        // Only a combine pays for it; otherwise it was picked up.
        need = takeFromPool(need, (e) => !e.kept && parts.includes(e.name) && now - e.at <= RECENT_MS, taken);
      } else {
        need = takeFromPool(need, (e) => !e.kept && e.name === gain.name, taken);
        need = takeFromPool(need, (e) => e.kept && e.name === gain.name, taken);
        need = takeFromPool(need, (e) => !e.kept && parts.includes(e.name), taken);
        need = takeFromPool(need, (e) => !e.kept && now - e.at <= RECENT_MS, taken);
      }

      // Old credit is an item still on an unseen courier, which a Rapier can't be.
      const beforeCredit = need;
      need = takeFromCredit(need, !courierData && gain.name !== RAPIER, now);
      if (need < beforeCredit) taken.push('credit');

      if (taken.length) log(`${gain.name} back in view (from ${[...new Set(taken)].join(', ')})`);
      if (need > 0.5) {
        log(`${gain.name} +${Math.round(need)} ${expired.has(gain.name) ? 'picked up again' : 'new value'}`);
      }
    }

    prev = cur;
    return result(cur);
  }

  function summary(now = Date.now()) {
    const limit = groundLimit();
    return {
      selfId,
      courierData,
      offscreen: pool.map((entry) => ({
        name: entry.name,
        value: Math.round(entry.value),
        where: entry.kept ? 'consumed' : entry.ground ? 'ground' : 'courier/ground',
        ...(entry.ground && limit ? { expiresIn: Math.max(0, Math.round((limit - (now - entry.at)) / 1000)) } : {}),
      })),
      credit: Math.round(sum(credit)),
    };
  }

  return { update, summary, reset: () => reset('manual') };
}

module.exports = { createNetWorthTracker };
