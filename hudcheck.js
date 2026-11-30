'use strict';

/* ==================================================================
 * Is Dota's own HUD covered? Hides the panel under the scoreboard and the
 * in-game dashboard.
 *
 * GSI says nothing about either: the player stays "playing" and data keeps
 * arriving. What does change is the screen. Both cover the game's own
 * stat labels (У / С / П, ДК / НО) right next to the panel, so the overlay
 * watches that small strip:
 *
 *   1. Learn: over the first ~20 s of play, the pixels that are bright in
 *      (nearly) every frame are the label glyphs - the template. The pixels
 *      just around them are the ring. The changing numbers sit further right,
 *      outside the strip.
 *   2. Check: a frame matches while the glyphs are still bright and still
 *      brighter than their ring. The scoreboard and dashboard paint over
 *      them, and the match drops to ~0.
 *
 * Measured on a 2560x1440 client: normal play match 1.00 / contrast 94-131,
 * scoreboard 0.03 / -7, dashboard 0.00-0.11 / ~0.
 *
 * Pure logic, no Electron: frames are 8-bit grayscale (luma) buffers,
 * one byte per pixel, row by row.
 * ================================================================== */

const DEFAULTS = {
  /* luma of the white label glyphs */
  bright: 170,
  /* learning: frames, spacing, and how stable a pixel must be */
  learnFrames: 40,
  learnSpacingMs: 500,
  stableShare: 0.95,
  /* a learning frame is skipped unless this share of it is bright */
  minFrameBright: 0.01,
  maxFrameBright: 0.4,
  /* a template is accepted only within these limits */
  minTemplatePixels: 40,
  minTemplateShare: 0.02,
  maxTemplateShare: 0.35,
  minLearnContrast: 50,
  ringRadius: 2,
  /* covered when fewer glyph pixels are bright, or they no longer stand out */
  coveredMatch: 0.45,
  coveredContrast: 30,
  /* consecutive samples needed to switch either way */
  debounce: 2,
  /* relearn when fewer than this share of the last N samples matched */
  relearnWindow: 1200,
  relearnShare: 0.25,
};

const TEMPLATE = 1;
const RING = 2;

function createHudCheck(options = {}) {
  const opt = { ...DEFAULTS, ...options };

  /* { w, h, mask: Uint8Array (TEMPLATE / RING / 0), templateCount, ringCount } */
  let template = null;
  /* { w, h, frames, lastAt, counts: Uint16Array, sums: Uint32Array } */
  let learning = null;

  let covered = false;
  let pending = 0;
  let last = null;

  const history = new Uint8Array(opt.relearnWindow);
  let historyLength = 0;
  let historyIndex = 0;
  let historyMatched = 0;

  function clearHistory() {
    history.fill(0);
    historyLength = 0;
    historyIndex = 0;
    historyMatched = 0;
  }

  function record(matched) {
    const value = matched ? 1 : 0;
    if (historyLength === history.length) {
      historyMatched -= history[historyIndex];
    } else {
      historyLength++;
    }
    history[historyIndex] = value;
    historyMatched += value;
    historyIndex = (historyIndex + 1) % history.length;
  }

  function validFrame(gray, w, h) {
    return (
      gray &&
      Number.isInteger(w) &&
      Number.isInteger(h) &&
      w > 0 &&
      h > 0 &&
      gray.length >= w * h
    );
  }

  /** The non-template pixels within `ringRadius` of a template pixel. */
  function buildMask(isTemplate, w, h) {
    const mask = new Uint8Array(w * h);
    const r = opt.ringRadius;
    let templateCount = 0;
    let ringCount = 0;

    for (let i = 0; i < w * h; i++) {
      if (isTemplate[i]) {
        mask[i] = TEMPLATE;
        templateCount++;
      }
    }

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (mask[y * w + x] !== TEMPLATE) continue;
        for (let dy = -r; dy <= r; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -r; dx <= r; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const j = ny * w + nx;
            if (mask[j] === 0) {
              mask[j] = RING;
              ringCount++;
            }
          }
        }
      }
    }

    return { w, h, mask, templateCount, ringCount };
  }

  function finishLearning() {
    const { w, h, frames, counts, sums } = learning;
    learning = null;

    const need = Math.ceil(opt.stableShare * frames);
    const isTemplate = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) isTemplate[i] = counts[i] >= need ? 1 : 0;

    const built = buildMask(isTemplate, w, h);
    const share = built.templateCount / (w * h);

    if (built.templateCount < opt.minTemplatePixels || share < opt.minTemplateShare) {
      return { state: 'rejected', reason: `too few steady bright pixels (${built.templateCount})` };
    }
    if (share > opt.maxTemplateShare) {
      return { state: 'rejected', reason: `too many steady bright pixels (${Math.round(share * 100)}%)` };
    }
    if (built.ringCount === 0) {
      return { state: 'rejected', reason: 'no background around the labels' };
    }

    let templateSum = 0;
    let ringSum = 0;
    for (let i = 0; i < w * h; i++) {
      if (built.mask[i] === TEMPLATE) templateSum += sums[i];
      else if (built.mask[i] === RING) ringSum += sums[i];
    }
    const contrast = templateSum / (built.templateCount * frames) - ringSum / (built.ringCount * frames);
    if (contrast < opt.minLearnContrast) {
      return { state: 'rejected', reason: `labels don't stand out (contrast ${Math.round(contrast)})` };
    }

    template = built;
    covered = false;
    pending = 0;
    clearHistory();
    return { state: 'ready', pixels: built.templateCount, contrast: Math.round(contrast) };
  }

  /**
   * Feeds one frame to learning. Frames closer than learnSpacingMs to the
   * last one, or that can't show the labels (nearly black, or mostly
   * bright), are skipped. Returns { state: 'learning' | 'skipped' |
   * 'ready' | 'rejected', frames?, reason? }.
   */
  function learnFrame(gray, w, h, now = Date.now()) {
    if (template) return { state: 'ready' };
    if (!validFrame(gray, w, h)) return { state: 'skipped', reason: 'bad frame' };

    if (!learning || learning.w !== w || learning.h !== h) {
      learning = {
        w,
        h,
        frames: 0,
        lastAt: -Infinity,
        counts: new Uint16Array(w * h),
        sums: new Uint32Array(w * h),
      };
    }
    if (now - learning.lastAt < opt.learnSpacingMs) {
      return { state: 'skipped', frames: learning.frames };
    }

    let brightCount = 0;
    for (let i = 0; i < w * h; i++) if (gray[i] >= opt.bright) brightCount++;
    const share = brightCount / (w * h);
    if (share < opt.minFrameBright || share > opt.maxFrameBright) {
      return { state: 'skipped', frames: learning.frames, reason: 'labels not visible' };
    }

    learning.lastAt = now;
    learning.frames++;
    for (let i = 0; i < w * h; i++) {
      if (gray[i] >= opt.bright) learning.counts[i]++;
      learning.sums[i] += gray[i];
    }

    if (learning.frames >= opt.learnFrames) return finishLearning();
    return { state: 'learning', frames: learning.frames };
  }

  /** { match, contrast, covered } for one frame, or null without a template. */
  function score(gray, w, h) {
    if (!template || !validFrame(gray, w, h) || w !== template.w || h !== template.h) return null;

    let hits = 0;
    let templateSum = 0;
    let ringSum = 0;
    const { mask } = template;
    for (let i = 0; i < w * h; i++) {
      if (mask[i] === TEMPLATE) {
        templateSum += gray[i];
        if (gray[i] >= opt.bright) hits++;
      } else if (mask[i] === RING) {
        ringSum += gray[i];
      }
    }

    const match = hits / template.templateCount;
    const contrast = templateSum / template.templateCount - ringSum / template.ringCount;
    return {
      match,
      contrast,
      covered: match < opt.coveredMatch || contrast < opt.coveredContrast,
    };
  }

  /**
   * Scores a frame and updates the debounced state.
   * Returns { covered, changed, match, contrast } (match/contrast null
   * when the frame couldn't be scored).
   */
  function feed(gray, w, h) {
    const result = score(gray, w, h);
    if (!result) return { covered, changed: false, match: null, contrast: null };

    last = result;
    record(!result.covered);

    let changed = false;
    if (result.covered !== covered) {
      pending++;
      if (pending >= opt.debounce) {
        covered = result.covered;
        pending = 0;
        changed = true;
      }
    } else {
      pending = 0;
    }

    return { covered, changed, match: result.match, contrast: result.contrast };
  }

  /** The template no longer fits: the HUD moved, changed size or language. */
  function needsRelearn() {
    return (
      template !== null &&
      historyLength >= history.length &&
      historyMatched / historyLength < opt.relearnShare
    );
  }

  /** Forget the template (and any learning in progress). */
  function reset() {
    template = null;
    learning = null;
    covered = false;
    pending = 0;
    last = null;
    clearHistory();
  }

  /** Back to "not covered", keeping the template. */
  function release() {
    covered = false;
    pending = 0;
  }

  function status() {
    let state = 'none';
    if (template) state = 'ready';
    else if (learning) state = `learning ${learning.frames}/${opt.learnFrames}`;
    return {
      template: state,
      pixels: template ? template.templateCount : null,
      lastMatch: last ? Math.round(last.match * 100) / 100 : null,
      lastContrast: last ? Math.round(last.contrast) : null,
      covered,
      recentMatchShare: historyLength ? Math.round((historyMatched / historyLength) * 100) / 100 : null,
    };
  }

  function toJSON() {
    if (!template) return null;
    return {
      version: 1,
      w: template.w,
      h: template.h,
      mask: Buffer.from(template.mask).toString('base64'),
    };
  }

  /** Restores a saved template. Returns false (and changes nothing) if invalid. */
  function fromJSON(saved) {
    if (!saved || saved.version !== 1 || typeof saved.mask !== 'string') return false;
    const { w, h } = saved;
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) return false;

    const raw = Buffer.from(saved.mask, 'base64');
    if (raw.length !== w * h) return false;

    const isTemplate = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) isTemplate[i] = raw[i] === TEMPLATE ? 1 : 0;
    const built = buildMask(isTemplate, w, h);
    if (built.templateCount < opt.minTemplatePixels || built.ringCount === 0) return false;

    reset();
    template = built;
    return true;
  }

  return {
    learnFrame,
    score,
    feed,
    needsRelearn,
    reset,
    release,
    status,
    toJSON,
    fromJSON,
    get ready() {
      return template !== null;
    },
    get covered() {
      return covered;
    },
  };
}

module.exports = { createHudCheck, HUD_DEFAULTS: DEFAULTS };
