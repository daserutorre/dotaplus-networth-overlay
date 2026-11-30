'use strict';

/**
 * Dota+ style "Goal" values.
 *
 * data/hero-benchmarks.json (built by scripts/build-hero-benchmarks.js) holds,
 * for each hero and each minute, the average K/D/A, last hits, denies and net
 * worth of players on that hero in public matches. This module looks up the
 * goal for the current game clock and decides which way the triangles point.
 *
 * Pure functions, no Electron - so they can be checked with plain node.
 */

const fs = require('node:fs');

/** The benchmark table, or null if it has not been built yet. */
function loadBenchmarks(filePath) {
  try {
    const table = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!table || typeof table.heroes !== 'object') throw new Error('no heroes');
    return table;
  } catch (err) {
    return null;
  }
}

const lerp = (a, b, f) => a + (b - a) * f;

/**
 * Goal values for a hero at a game clock (seconds, may be negative before
 * the horn). Interpolated between whole minutes so the goal moves smoothly,
 * like the Dota+ one does.
 *
 * Returns null when there is no data for this hero or this late in the game:
 * a goal built from a handful of long games would be misleading.
 */
function goalAt(table, heroId, clockSeconds) {
  if (!table || heroId == null || typeof clockSeconds !== 'number') return null;

  const hero = table.heroes[String(heroId)];
  if (!hero || !Array.isArray(hero.nw) || hero.nw.length === 0) return null;

  const minutes = Math.max(0, clockSeconds) / 60;
  const last = hero.nw.length - 1;
  if (minutes > last) return null;

  const i = Math.floor(minutes);
  const j = Math.min(i + 1, last);
  const f = minutes - i;
  const at = (series) => lerp(series[i], series[j], f);

  return {
    k: Math.round(at(hero.k)),
    d: Math.round(at(hero.d)),
    a: Math.round(at(hero.a)),
    lh: Math.round(at(hero.lh)),
    dn: Math.round(at(hero.dn)),
    nw: Math.round(at(hero.nw)),
  };
}

const sign = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : null);

/**
 * Triangle directions: 'up' (green), 'down' (red) or null (none).
 *
 *   LH/DN  last hits decide; denies only break a tie
 *          (154/13 vs 154/11 -> up, as in the Dota+ panel)
 *   NW     at or above the goal is up, below is down
 *   K/D/A  no triangle - Dota+ does not show one either
 */
function trend(stats, netWorth, goal) {
  if (!goal || !stats) return { lhdn: null, nw: null };

  let lhdn = null;
  if (typeof stats.lh === 'number') {
    lhdn = sign(stats.lh - goal.lh) || (typeof stats.dn === 'number' ? sign(stats.dn - goal.dn) : null);
  }

  const nw = typeof netWorth === 'number' ? (netWorth >= goal.nw ? 'up' : 'down') : null;

  return { lhdn, nw };
}

module.exports = { loadBenchmarks, goalAt, trend };
