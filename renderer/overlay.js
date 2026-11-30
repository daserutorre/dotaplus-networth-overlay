'use strict';

/* ==================================================================
 * Renderer: the Dota+ additions to the native stat panel.
 *
 *   - "Goal" header, goal K/D/A, goal LH/DN
 *   - LH/DN triangle
 *   - NW row: label, triangle, current net worth, goal net worth
 *
 * Modes:
 *   - Electron: receives data from the main process over IPC.
 *   - Preview (`npm run preview`, or index.html opened in a browser):
 *     simulates a game and draws a stand-in for the native panel, so the
 *     look can be judged without launching Dota 2.
 * ================================================================== */

const $ = (id) => document.getElementById(id);

const overlayEl = $('overlay');
const panelEl = $('panel');
const el = {
  nativeKda: $('nativeKda'),
  nativeLhdn: $('nativeLhdn'),
  goalKda: $('goalKda'),
  goalLhdn: $('goalLhdn'),
  triLhdn: $('triLhdn'),
  nwLabel: $('nwLabel'),
  triNw: $('triNw'),
  nwValue: $('nwValue'),
  nwGoal: $('nwGoal'),
};

/*
 * Labels as the game shows them in each client language. `sep` joins
 * K/D/A and LH/DN values the way the native panel does ("0 /0 /1" in the
 * Russian client, "2 / 3 / 5" in the English one).
 */
const TEXT = {
  en: { goal: 'Goal', kda: 'K / D / A', lhdn: 'LH / DN', nw: 'NW', sep: ' / ' },
  ru: { goal: 'Цель', kda: 'У / С / П', lhdn: 'ДК / НО', nw: 'ЦЕН', sep: ' /' },
};

/* 8978 -> "8,978" (en) or "8 978" (ru), like the game's own formatting. */
let groupSeparator = ',';
let valueSeparator = TEXT.en.sep;

const DASH = '-';

function formatNumber(n) {
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, groupSeparator);
}

const pair = (a, b) => [a, b].join(valueSeparator);
const triple = (a, b, c) => [a, b, c].join(valueSeparator);

/* ------------------------------------------------------------ rendering */

function applyConfig(config) {
  if (!config) return;
  const root = document.documentElement.style;

  if (typeof config.opacity === 'number') {
    document.body.style.opacity = String(config.opacity);
  }

  // Native Dota HUD text is small; `scale` compensates for high-DPI screens.
  if (typeof config.scale === 'number' && config.scale > 0) {
    root.setProperty('--nw-scale', String(config.scale));
  }

  const layout = config.layout || {};
  const px = (name, value) => {
    if (typeof value === 'number' && Number.isFinite(value)) root.setProperty(name, `${value}px`);
  };
  if (Array.isArray(layout.rowY)) {
    layout.rowY.slice(0, 4).forEach((y, i) => px(`--row-${i}`, y));
  }
  px('--label-x', layout.labelX);
  px('--tri-x', layout.triangleX);
  px('--current-x', layout.currentX);
  px('--goal-x', layout.goalX);
  px('--panel-width', layout.width);
  px('--font-size', layout.fontSize);

  panelEl.dataset.goals = config.showGoals === false ? 'false' : 'true';
  el.nwLabel.hidden = config.showLabel === false;

  setLanguage(config.language);
}

function setLanguage(language) {
  const lang = TEXT[language] ? language : 'en';
  groupSeparator = lang === 'ru' ? ' ' : ',';
  valueSeparator = TEXT[lang].sep;
  document.documentElement.lang = lang;

  for (const node of document.querySelectorAll('[data-text]')) {
    node.textContent = TEXT[lang][node.dataset.text];
  }
}

function setTriangle(node, dir) {
  if (dir === 'up' || dir === 'down') node.dataset.dir = dir;
  else delete node.dataset.dir;
}

function render(data) {
  if (!data || !data.live || typeof data.netWorth !== 'number') {
    overlayEl.dataset.state = 'idle';
    return;
  }

  overlayEl.dataset.state = 'live';

  // No count-up animation: Dota's own readouts snap straight to the value.
  el.nwValue.textContent = formatNumber(data.netWorth);

  const goal = data.goal;
  if (goal) {
    el.goalKda.textContent = triple(goal.k, goal.d, goal.a);
    el.goalLhdn.textContent = pair(goal.lh, goal.dn);
    el.nwGoal.textContent = formatNumber(goal.nw);
  } else {
    // No data for this hero, or later than the sample reaches.
    el.goalKda.textContent = DASH;
    el.goalLhdn.textContent = DASH;
    el.nwGoal.textContent = DASH;
  }

  const trend = data.trend || {};
  setTriangle(el.triLhdn, goal ? trend.lhdn : null);
  setTriangle(el.triNw, goal ? trend.nw : null);

  // Only visible in preview: the stand-in for the game's own values.
  if (data.stats) {
    el.nativeKda.textContent = triple(data.stats.k, data.stats.d, data.stats.a);
    el.nativeLhdn.textContent = pair(data.stats.lh, data.stats.dn);
  }
}

/* ---------------------------------------------------------------- bridge */

const bridge = window.overlay;
const hasBridge = Boolean(bridge && typeof bridge.onData === 'function' && typeof bridge.onConfig === 'function');
const previewRequested = new URLSearchParams(window.location.search).get('preview') === '1';

if (hasBridge) {
  bridge.onConfig(applyConfig);

  if (typeof bridge.onMoveMode === 'function') {
    bridge.onMoveMode((enabled) => {
      document.body.classList.toggle('moving', Boolean(enabled));
    });
  }
}

if (hasBridge && !previewRequested) {
  document.body.dataset.preview = 'false';
  bridge.onData(render);
} else {
  startPreview(hasBridge ? 'electron' : 'browser');
}

if (hasBridge && typeof bridge.ready === 'function') bridge.ready();

/* -------------------------------------------------------------- preview */

/**
 * Simulated match at 20x speed. The player drifts above and below a made-up
 * goal curve so both triangle colours show up. Uses the same triangle rule
 * as benchmarks.js (LH first, DN breaks ties; NW >= goal is up).
 */
function startPreview(kind) {
  document.body.dataset.preview = kind;
  $('native').hidden = false;

  let clock = -60;

  const tick = () => {
    clock += 20;
    if (clock > 45 * 60) clock = -60;

    const m = Math.max(0, clock) / 60;
    const swing = Math.sin(clock / 300); // slow drift above/below the goal

    const goal = {
      k: Math.round(0.22 * m),
      d: Math.round(0.18 * m),
      a: Math.round(0.3 * m),
      lh: Math.round(5.6 * m),
      dn: Math.round(0.45 * m),
      nw: Math.round(600 + 330 * m + 3.5 * m * m),
    };
    const stats = {
      k: Math.max(0, goal.k + Math.round(swing * 2)),
      d: Math.max(0, goal.d - Math.round(swing)),
      a: Math.max(0, goal.a + Math.round(swing * 2)),
      lh: Math.max(0, Math.round(goal.lh * (1 + 0.12 * swing))),
      dn: Math.max(0, goal.dn + Math.round(swing * 2)),
    };
    const netWorth = Math.round(goal.nw * (1 + 0.1 * swing));

    const sign = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : null);
    const trend =
      clock >= 60
        ? {
            lhdn: sign(stats.lh - goal.lh) || sign(stats.dn - goal.dn),
            nw: netWorth >= goal.nw ? 'up' : 'down',
          }
        : {};

    // A stretch with no goal, to show the "-" fallback.
    const noData = m > 38;

    render({ live: true, netWorth, stats, goal: noData ? null : goal, trend });
    setTimeout(tick, 1000);
  };

  tick();
}
