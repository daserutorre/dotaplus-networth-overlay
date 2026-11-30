'use strict';

/**
 * Tests for hudcheck.js on synthetic grayscale frames: a few white "label"
 * glyphs on a game-like mid-gray background, then covered the way the
 * scoreboard (dark panel) and dashboard (black) cover them.
 *
 *   npm run test:hud
 */

const assert = require('node:assert/strict');
const { createHudCheck } = require('../hudcheck');

const W = 80;
const H = 48;

/* Glyph strokes: two "label rows", like У / С / П over ДК / НО. */
const GLYPHS = [
  [10, 8, 3, 12],
  [16, 8, 3, 12],
  [24, 8, 10, 3],
  [40, 8, 3, 12],
  [12, 30, 12, 3],
  [30, 28, 3, 12],
  [44, 28, 10, 3],
  [44, 36, 10, 3],
];

/** A frame: background luma `bg` with optional noise, glyphs at `glyph`. */
function frame({ bg = 90, glyph = 230, noise = 0, seed = 1, glyphs = GLYPHS } = {}) {
  let s = seed;
  const rand = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  const gray = new Uint8Array(W * H);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = Math.max(0, Math.min(255, Math.round(bg + (rand() - 0.5) * 2 * noise)));
  }
  for (const [x0, y0, w, h] of glyphs) {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) gray[y * W + x] = glyph;
  }
  return gray;
}

const glyphPixels = GLYPHS.reduce((sum, [, , w, h]) => sum + w * h, 0);

/** Learn from `count` frames 500 ms apart, made by `make(i)`. */
function learn(hud, make, count = 40) {
  let result = null;
  for (let i = 0; i < count; i++) result = hud.learnFrame(make(i), W, H, i * 500);
  return result;
}

const visibleFrame = (i) => frame({ noise: 25, seed: i + 1 });
const scoreboard = () => frame({ bg: 60, glyphs: [] });
const dashboard = () => frame({ bg: 5, glyphs: [] });

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/* --------------------------------------------------------------- learn */

test('learns the glyphs as the template', () => {
  const hud = createHudCheck();
  const result = learn(hud, visibleFrame);
  assert.equal(result.state, 'ready');
  assert.equal(result.pixels, glyphPixels);
  assert.ok(result.contrast > 100, `contrast ${result.contrast}`);
  assert.equal(hud.ready, true);
  assert.equal(hud.status().template, 'ready');
});

test('reports progress while learning', () => {
  const hud = createHudCheck();
  const result = learn(hud, visibleFrame, 10);
  assert.equal(result.state, 'learning');
  assert.equal(result.frames, 10);
  assert.equal(hud.status().template, 'learning 10/40');
  assert.equal(hud.ready, false);
});

test('frames closer than 500 ms are skipped', () => {
  const hud = createHudCheck();
  hud.learnFrame(visibleFrame(0), W, H, 1000);
  const result = hud.learnFrame(visibleFrame(1), W, H, 1200);
  assert.equal(result.state, 'skipped');
  assert.equal(result.frames, 1);
});

test('black and blank frames are not learned from', () => {
  const hud = createHudCheck();
  assert.equal(hud.learnFrame(dashboard(), W, H, 0).state, 'skipped');
  assert.equal(hud.learnFrame(scoreboard(), W, H, 1000).state, 'skipped');
  assert.equal(hud.status().template, 'learning 0/40');
});

test('a briefly bright spot is not part of the template', () => {
  const hud = createHudCheck();
  // A spell effect over (60..70, 10..20) in 10 of the 40 frames.
  const result = learn(hud, (i) => {
    const gray = visibleFrame(i);
    if (i % 4 === 0) {
      for (let y = 10; y < 20; y++) for (let x = 60; x < 70; x++) gray[y * W + x] = 250;
    }
    return gray;
  });
  assert.equal(result.state, 'ready');
  assert.equal(result.pixels, glyphPixels);
});

test('a glyph missing in a few frames is still learned (95% rule)', () => {
  const hud = createHudCheck();
  const result = learn(hud, (i) => {
    const gray = visibleFrame(i);
    if (i === 7) for (let x = 10; x < 13; x++) gray[8 * W + x] = 90;
    return gray;
  });
  assert.equal(result.state, 'ready');
  assert.equal(result.pixels, glyphPixels);
});

test('rejects too few steady bright pixels', () => {
  const hud = createHudCheck();
  // Bright enough to be learned from, but different every frame.
  const result = learn(hud, (i) => frame({ glyphs: [[(i * 9) % 64, (i * 5) % 32, 8, 8]] }));
  assert.equal(result.state, 'rejected');
  assert.match(result.reason, /too few/);
  assert.equal(hud.ready, false);
});

test('rejects a template that covers most of the strip', () => {
  const hud = createHudCheck({ maxFrameBright: 1 });
  const result = learn(hud, () => frame({ glyphs: [[0, 0, W, 30]] }));
  assert.equal(result.state, 'rejected');
  assert.match(result.reason, /too many/);
});

test('rejects labels that barely stand out', () => {
  const hud = createHudCheck();
  const result = learn(hud, () => frame({ bg: 160, glyph: 180 }));
  assert.equal(result.state, 'rejected');
  assert.match(result.reason, /stand out/);
});

test('learning starts over after a rejection', () => {
  const hud = createHudCheck();
  learn(hud, () => frame({ bg: 160, glyph: 180 }));
  const result = hud.learnFrame(visibleFrame(0), W, H, 100000);
  assert.equal(result.state, 'learning');
  assert.equal(result.frames, 1);
});

/* --------------------------------------------------------------- score */

function readyHud(options) {
  const hud = createHudCheck(options);
  assert.equal(learn(hud, visibleFrame).state, 'ready');
  return hud;
}

test('normal play scores as visible', () => {
  const hud = readyHud();
  for (let i = 0; i < 20; i++) {
    const s = hud.score(frame({ noise: 40, seed: 100 + i }), W, H);
    assert.equal(s.covered, false);
    assert.equal(s.match, 1);
  }
});

test('labels over a bright background still match', () => {
  const hud = readyHud();
  const s = hud.score(frame({ bg: 150 }), W, H);
  assert.equal(s.covered, false);
});

test('the scoreboard and the dashboard score as covered', () => {
  const hud = readyHud();
  const board = hud.score(scoreboard(), W, H);
  assert.equal(board.covered, true);
  assert.equal(board.match, 0);
  const dash = hud.score(dashboard(), W, H);
  assert.equal(dash.covered, true);
});

test('a bright cover over the labels is covered (contrast)', () => {
  const hud = readyHud();
  // Everything white: every glyph pixel is bright, but so is the ring.
  const s = hud.score(frame({ bg: 240, glyph: 240 }), W, H);
  assert.equal(s.match, 1);
  assert.equal(s.covered, true);
});

test('half of the glyphs gone is covered', () => {
  const hud = readyHud();
  const s = hud.score(frame({ glyphs: GLYPHS.slice(0, 3) }), W, H);
  assert.ok(s.match < 0.45, `match ${s.match}`);
  assert.equal(s.covered, true);
});

test('a frame of another size is not scored', () => {
  const hud = readyHud();
  assert.equal(hud.score(new Uint8Array(10 * 10), 10, 10), null);
  const fed = hud.feed(new Uint8Array(10 * 10), 10, 10);
  assert.equal(fed.changed, false);
  assert.equal(fed.match, null);
});

test('no template: nothing is covered', () => {
  const hud = createHudCheck();
  assert.equal(hud.score(scoreboard(), W, H), null);
  assert.equal(hud.feed(scoreboard(), W, H).covered, false);
});

/* ------------------------------------------------------------ debounce */

test('one covered frame does not hide, two do', () => {
  const hud = readyHud();
  let r = hud.feed(scoreboard(), W, H);
  assert.deepEqual([r.covered, r.changed], [false, false]);
  r = hud.feed(scoreboard(), W, H);
  assert.deepEqual([r.covered, r.changed], [true, true]);
  r = hud.feed(scoreboard(), W, H);
  assert.deepEqual([r.covered, r.changed], [true, false]);
});

test('one visible frame does not show, two do', () => {
  const hud = readyHud();
  hud.feed(dashboard(), W, H);
  hud.feed(dashboard(), W, H);
  assert.equal(hud.covered, true);
  let r = hud.feed(visibleFrame(1), W, H);
  assert.deepEqual([r.covered, r.changed], [true, false]);
  r = hud.feed(visibleFrame(2), W, H);
  assert.deepEqual([r.covered, r.changed], [false, true]);
});

test('a single flicker frame never switches', () => {
  const hud = readyHud();
  for (let i = 0; i < 10; i++) {
    const r = hud.feed(i % 2 ? scoreboard() : visibleFrame(i), W, H);
    assert.equal(r.covered, false);
  }
});

test('release() shows again but keeps the template', () => {
  const hud = readyHud();
  hud.feed(dashboard(), W, H);
  hud.feed(dashboard(), W, H);
  hud.release();
  assert.equal(hud.covered, false);
  assert.equal(hud.ready, true);
});

/* ------------------------------------------------------------- relearn */

test('needs relearning when it almost never matches', () => {
  const hud = readyHud({ relearnWindow: 100 });
  for (let i = 0; i < 99; i++) hud.feed(scoreboard(), W, H);
  assert.equal(hud.needsRelearn(), false, 'not before the window is full');
  hud.feed(scoreboard(), W, H);
  assert.equal(hud.needsRelearn(), true);
});

test('long scoreboard use alone does not trigger a relearn', () => {
  const hud = readyHud({ relearnWindow: 100 });
  for (let i = 0; i < 300; i++) hud.feed(i % 10 < 6 ? scoreboard() : visibleFrame(i), W, H);
  assert.equal(hud.needsRelearn(), false);
});

test('reset() forgets the template', () => {
  const hud = readyHud();
  hud.reset();
  assert.equal(hud.ready, false);
  assert.equal(hud.status().template, 'none');
  assert.equal(hud.toJSON(), null);
});

/* --------------------------------------------------------------- saved */

test('a saved template restores and scores the same', () => {
  const hud = readyHud();
  const saved = JSON.parse(JSON.stringify(hud.toJSON()));
  const restored = createHudCheck();
  assert.equal(restored.fromJSON(saved), true);
  assert.equal(restored.ready, true);
  for (const make of [visibleFrame, scoreboard, dashboard]) {
    const gray = make(3);
    assert.deepEqual(restored.score(gray, W, H), hud.score(gray, W, H));
  }
});

test('a broken saved template is ignored', () => {
  const hud = createHudCheck();
  assert.equal(hud.fromJSON(null), false);
  assert.equal(hud.fromJSON({ version: 2 }), false);
  assert.equal(hud.fromJSON({ version: 1, w: 10, h: 10, mask: 'AAAA' }), false);
  assert.equal(hud.ready, false);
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
