'use strict';

/* ==================================================================
 * Renderer: draws the net worth, nothing else.
 *
 * Two modes:
 *   - Electron: receives data from the main process over IPC.
 *   - Plain browser (preview): simulates a game so the look can be judged
 *     without launching Dota 2.
 * ================================================================== */

const overlayEl = document.getElementById('overlay');
const valueEl = document.getElementById('value');
const labelEl = document.getElementById('label');

const THIN_SPACE = '\u2009';

/** 18762 -> "18 762" (grouped like Dota's own number formatting). */
function formatNumber(n) {
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, THIN_SPACE);
}

/* ------------------------------------------------------------ rendering */

function applyConfig(config) {
  if (!config) return;

  if (typeof config.opacity === 'number') {
    document.body.style.opacity = String(config.opacity);
  }

  // Native Dota HUD text is small; `scale` compensates for high-DPI screens.
  if (typeof config.scale === 'number' && config.scale > 0) {
    document.documentElement.style.setProperty('--nw-scale', String(config.scale));
  }

  labelEl.hidden = config.showLabel === false;
}

function render(data) {
  if (!data || !data.live || typeof data.netWorth !== 'number') {
    overlayEl.dataset.state = 'idle';
    return;
  }

  overlayEl.dataset.state = 'live';

  // No count-up animation: Dota's own readouts snap straight to the value.
  valueEl.textContent = formatNumber(data.netWorth);
}

/* ---------------------------------------------------------------- bridge */

const bridge = window.overlay;

if (bridge && typeof bridge.onData === 'function' && typeof bridge.onConfig === 'function') {
  document.body.dataset.preview = 'false';

  bridge.onConfig((config) => {
    applyConfig(config);
  });

  bridge.onData(render);

  if (typeof bridge.onMoveMode === 'function') {
    bridge.onMoveMode((enabled) => {
      document.body.classList.toggle('moving', Boolean(enabled));
    });
  }

  if (typeof bridge.ready === 'function') bridge.ready();
} else {
  startPreview();
}

/* -------------------------------------------------------------- preview */

function startPreview() {
  document.body.dataset.preview = 'true';
  labelEl.hidden = false;

  let netWorth = 8400;

  const tick = () => {
    netWorth += Math.round(40 + Math.random() * 260);
    if (netWorth > 26000) netWorth = 8400;

    render({ live: true, netWorth });
    setTimeout(tick, 1400);
  };

  tick();
}
