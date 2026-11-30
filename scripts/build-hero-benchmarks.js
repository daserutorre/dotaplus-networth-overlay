'use strict';

/**
 * Builds data/hero-benchmarks.json: for every hero, the average K/D/A,
 * last hits, denies and net worth that players on that hero have at each
 * minute of a public match. The overlay uses it for the Dota+ style "Goal"
 * column.
 *
 *   node scripts/build-hero-benchmarks.js                 collect + aggregate
 *   node scripts/build-hero-benchmarks.js --max 300       fetch at most 300 matches
 *   node scripts/build-hero-benchmarks.js --aggregate-only
 *
 * Source: OpenDota.
 *   1. /api/parsedMatches            recently parsed public match ids (100/page)
 *   2. /api/explorer (public_matches) one SQL query per page to drop Turbo,
 *                                     event modes and short games BEFORE
 *                                     spending a request on each match
 *   3. /api/matches/{id}             per-minute gold_t / lh_t / dn_t, kill and
 *                                     death logs
 *
 * The free tier allows ~60 requests/min and 2000/day, so collection is slow
 * on purpose and resumable: every player sample is appended to
 * data/cache/samples.jsonl and checked match ids are remembered, so running
 * this on several days keeps growing the sample. Set OPENDOTA_API_KEY to use
 * a key.
 */

const fs = require('node:fs');
const path = require('node:path');

/* --------------------------------- options -------------------------------- */

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? Number(args[i + 1]) : fallback;
};

/* Match fetches per run. Pages + explorer queries add ~5% on top. */
const MAX_FETCHES = option('--max', 1500);
/* Only samples this recent are averaged, so old patches age out. */
const WINDOW_DAYS = option('--days', 60);
/* A minute needs at least this many games on the hero to get a goal. */
const MIN_SAMPLES = option('--min-samples', 15);
const AGGREGATE_ONLY = flag('--aggregate-only');

const MAX_MINUTE = 60;
const TRIM = 0.1; // 10% trimmed mean: drops feeders and stomps on both ends
const REQUEST_GAP_MS = 1100;
const STARTING_GOLD = 600;

/*
 * Real matchmaking modes: All Pick, Captains Mode, Random Draft, Single Draft,
 * All Random, Captains Draft, Ranked All Pick. Turbo (23) is excluded - its
 * gold and XP are inflated and would make every goal unreachable.
 */
const GAME_MODES = [1, 2, 3, 4, 5, 16, 22];
const MIN_DURATION = 15 * 60;

const API = 'https://api.opendota.com/api';
const API_KEY = process.env.OPENDOTA_API_KEY || '';

const ROOT = path.join(__dirname, '..');
const CACHE_DIR = path.join(ROOT, 'data', 'cache');
const SAMPLES_PATH = path.join(CACHE_DIR, 'samples.jsonl');
const STATE_PATH = path.join(CACHE_DIR, 'state.json');
const OUT = path.join(ROOT, 'data', 'hero-benchmarks.json');

/* ---------------------------------- http ---------------------------------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let requests = 0;
let lastRequestAt = 0;

/** Rate-limited GET with backoff on 429/5xx. Returns parsed JSON. */
async function get(url, params = {}) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  if (API_KEY) u.searchParams.set('api_key', API_KEY);

  for (let attempt = 0; attempt < 6; attempt++) {
    const wait = lastRequestAt + REQUEST_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    requests++;

    let res;
    try {
      res = await fetch(u, { signal: AbortSignal.timeout(90_000) });
    } catch (err) {
      console.warn(`  network error (${err.message}), retrying`);
      await sleep(5000 * (attempt + 1));
      continue;
    }

    if (res.status === 429 || res.status >= 500) {
      const backoff = 15_000 * (attempt + 1);
      console.warn(`  HTTP ${res.status}, waiting ${backoff / 1000}s`);
      await sleep(backoff);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${u.pathname}`);
    return res.json();
  }
  throw new Error(`Gave up on ${u.pathname}`);
}

/* --------------------------------- state ---------------------------------- */

/**
 * newest/oldest bound the contiguous range of parsed-match ids already
 * walked. A run first walks down from the newest id to `newest`, then jumps
 * to `oldest` and continues downward, so no page is read twice.
 */
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return { newest: null, oldest: null, fetched: 0, kept: 0 };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

/* ------------------------------- collection ------------------------------- */

/** Of these ids, which are real-mode public games long enough to be useful. */
async function filterPage(ids) {
  const sql =
    `SELECT match_id, avg_rank_tier FROM public_matches ` +
    `WHERE match_id IN (${ids.map(Number).join(',')}) ` +
    `AND game_mode IN (${GAME_MODES.join(',')}) ` +
    `AND duration >= ${MIN_DURATION}`;

  try {
    const result = await get(`${API}/explorer`, { sql });
    if (result.err) throw new Error(result.err);
    return new Map(result.rows.map((r) => [Number(r.match_id), r.avg_rank_tier ?? null]));
  } catch (err) {
    /* Explorer down: fall back to fetching everything and filtering after. */
    console.warn(`  explorer unavailable (${err.message}) - filtering after fetch`);
    return new Map(ids.map((id) => [Number(id), null]));
  }
}

/** Compact per-player records from one /api/matches/{id} response. */
function samplesFromMatch(match, rank) {
  if (!GAME_MODES.includes(match.game_mode)) return [];
  if (!(match.duration >= MIN_DURATION)) return [];
  if (!Array.isArray(match.players) || match.players.length !== 10) return [];

  const out = [];
  for (const p of match.players) {
    if (p.leaver_status !== 0) continue;
    if (!Array.isArray(p.gold_t) || p.gold_t.length < 2) continue;
    if (!Array.isArray(p.lh_t) || !Array.isArray(p.dn_t)) continue;

    /*
     * gold_t is gold EARNED, not net worth: it starts at 0, ignores the
     * starting gold, and never drops for gold lost on death or consumables
     * used. Keep the end-of-game gap so aggregation can correct for it.
     */
    const endGap =
      typeof p.net_worth === 'number' && typeof p.total_gold === 'number'
        ? p.net_worth - p.total_gold
        : null;

    out.push({
      m: match.match_id,
      t: match.start_time,
      r: rank,
      h: p.hero_id,
      dur: match.duration,
      g: p.gold_t,
      l: p.lh_t,
      n: p.dn_t,
      gap: endGap,
      k: (p.kills_log || []).map((e) => e.time),
      d: (p.deaths_log || []).map((e) => e.time),
      a: p.assists || 0,
    });
  }
  return out;
}

async function collect() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const state = loadState();
  const startFetched = state.fetched || 0;
  const startKept = state.kept || 0;
  let fetched = 0;
  let kept = 0;
  let cursor = null; // null = start from the newest parsed match
  let jumped = false;
  let runNewest = null;

  console.log(`Collecting up to ${MAX_FETCHES} matches (Ctrl+C is safe - progress is kept)`);

  while (fetched < MAX_FETCHES) {
    const page = await get(`${API}/parsedMatches`, cursor ? { less_than_match_id: cursor } : {});
    if (!Array.isArray(page) || page.length === 0) {
      console.log('No more parsed matches.');
      break;
    }

    let ids = page.map((r) => Number(r.match_id));
    if (runNewest === null) runNewest = ids[0];

    /* Reached the range a previous run already covered: skip past it. */
    if (!jumped && state.newest !== null && ids.some((id) => id <= state.newest)) {
      ids = ids.filter((id) => id > state.newest);
      jumped = true;
      cursor = state.oldest;
      if (ids.length === 0) continue;
    } else {
      cursor = ids[ids.length - 1];
    }

    const wanted = await filterPage(ids);

    for (const id of ids) {
      if (fetched >= MAX_FETCHES) break;
      if (!wanted.has(id)) continue;

      let match;
      try {
        match = await get(`${API}/matches/${id}`);
      } catch (err) {
        console.warn(`  match ${id}: ${err.message}`);
        continue;
      }
      fetched++;

      const samples = samplesFromMatch(match, wanted.get(id));
      if (samples.length) {
        fs.appendFileSync(SAMPLES_PATH, samples.map((s) => JSON.stringify(s)).join('\n') + '\n');
        kept++;
      }

      if (fetched % 25 === 0) {
        console.log(`  ${fetched} fetched, ${kept} kept, ${requests} requests`);
      }
    }

    /*
     * Persist the walked range after every page so Ctrl+C loses nothing.
     * (A run stopped before it reaches the previous range leaves a gap of
     * unread ids - harmless, it is only a sample.)
     */
    state.newest = Math.max(state.newest ?? 0, runNewest);
    const pageOldest = ids[ids.length - 1];
    state.oldest = state.oldest === null ? pageOldest : Math.min(state.oldest, pageOldest);
    saveState({ ...state, fetched: startFetched + fetched, kept: startKept + kept });
  }

  console.log(`Collected ${kept} usable matches from ${fetched} fetched (${requests} requests).`);
}

/* ------------------------------- aggregation ------------------------------ */

function trimmedMean(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const cut = sorted.length >= 10 ? Math.floor(sorted.length * TRIM) : 0;
  const kept = sorted.slice(cut, sorted.length - cut);
  return kept.reduce((sum, v) => sum + v, 0) / kept.length;
}

const round1 = (v) => (v === null ? null : Math.round(v * 10) / 10);

function readSamples() {
  if (!fs.existsSync(SAMPLES_PATH)) return [];
  const cutoff = Date.now() / 1000 - WINDOW_DAYS * 86400;
  const seen = new Set();
  const out = [];

  for (const line of fs.readFileSync(SAMPLES_PATH, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let s;
    try {
      s = JSON.parse(line);
    } catch {
      continue;
    }
    if (s.t < cutoff) continue;
    const key = `${s.m}:${s.h}`;
    if (seen.has(key)) continue; // a match fetched twice must not count twice
    seen.add(key);
    out.push(s);
  }
  return out;
}

/** Net worth estimate at minute m from the earned-gold timeline. */
function netWorthAt(s, m) {
  /*
   * At the horn net worth is the 600 starting gold; at the end it is
   * total_gold + gap (gap = consumables used, gold lost on death, ...).
   * Fade linearly between the two.
   */
  const endGap = typeof s.gap === 'number' ? s.gap : 0;
  const progress = Math.min(1, (m * 60) / s.dur);
  return s.g[m] + STARTING_GOLD + (endGap - STARTING_GOLD) * progress;
}

function aggregate() {
  const samples = readSamples();
  const byHero = new Map();
  for (const s of samples) {
    if (!byHero.has(s.h)) byHero.set(s.h, []);
    byHero.get(s.h).push(s);
  }

  const heroes = {};
  for (const [heroId, list] of [...byHero.entries()].sort((a, b) => a[0] - b[0])) {
    const series = { nw: [], lh: [], dn: [], k: [], d: [], a: [], cnt: [] };

    for (let m = 0; m <= MAX_MINUTE; m++) {
      const alive = list.filter((s) => s.g.length > m && s.l.length > m && s.n.length > m);
      if (alive.length < MIN_SAMPLES) break; // later minutes are only long games

      const t = m * 60;
      series.nw.push(Math.round(trimmedMean(alive.map((s) => netWorthAt(s, m)))));
      series.lh.push(round1(trimmedMean(alive.map((s) => s.l[m]))));
      series.dn.push(round1(trimmedMean(alive.map((s) => s.n[m]))));
      series.k.push(round1(trimmedMean(alive.map((s) => s.k.filter((x) => x <= t).length))));
      series.d.push(round1(trimmedMean(alive.map((s) => s.d.filter((x) => x <= t).length))));
      /* Assists are not timed in the API, so spread them over the game. */
      series.a.push(round1(trimmedMean(alive.map((s) => s.a * Math.min(1, t / s.dur)))));
      series.cnt.push(alive.length);
    }

    if (series.cnt.length > 0) heroes[heroId] = { n: list.length, ...series };
  }

  const matches = new Set(samples.map((s) => s.m)).size;
  const result = {
    generated: new Date().toISOString(),
    source: 'OpenDota parsed public matches',
    days: WINDOW_DAYS,
    minSamples: MIN_SAMPLES,
    matches,
    heroes,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `${JSON.stringify(result)}\n`);

  const heroCount = Object.keys(heroes).length;
  const size = fs.statSync(OUT).size;
  console.log(`Wrote ${OUT}`);
  console.log(`  ${matches} matches, ${samples.length} player samples, ${heroCount} heroes, ${(size / 1024).toFixed(1)} KB`);

  const thin = [...byHero.entries()].filter(([, l]) => l.length < MIN_SAMPLES).length;
  if (thin) console.log(`  ${thin} heroes have fewer than ${MIN_SAMPLES} games - run again to grow the sample`);
}

/* ---------------------------------- main ---------------------------------- */

async function main() {
  if (!AGGREGATE_ONLY) await collect();
  aggregate();
}

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exit(1);
});
