'use strict';

/**
 * Dota+ Net Worth Overlay — main process.
 *
 * Responsibilities:
 *   1. Listen for Dota 2 Game State Integration POSTs on 127.0.0.1:31234
 *   2. Compute ONLY the local player's net worth: gold + items, including
 *      items on the courier or the ground (networth.js)
 *   3. Look up the Dota+ style goal for this hero and minute (benchmarks.js)
 *   4. Render the Goal column and NW row in a transparent, always-on-top,
 *      click-through window over the game's own stat panel, shown only while
 *      Dota is the active window (foreground.js) and its HUD isn't covered by
 *      the scoreboard or the dashboard (hudcheck.js)
 *
 * GSI is Valve's official data feed. It reads nothing from game memory and
 * does not interact with anti-cheat.
 *
 * On start it also puts its GSI config into Dota's folder (gsi-install.js),
 * so the installed app needs no setup step.
 *
 * Logs to logs/overlay.log as well as stdout, so the app's state can always
 * be inspected even if the terminal is cleared or the app runs detached.
 * The installed app logs to the settings folder instead (logs\ there).
 */

const {
  app,
  BrowserWindow,
  screen,
  globalShortcut,
  ipcMain,
  Tray,
  Menu,
  nativeImage,
  dialog,
  shell,
} = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { loadBenchmarks, goalAt, trend } = require('./benchmarks');
const { createNetWorthTracker } = require('./networth');
const { startForegroundWatch } = require('./foreground');
const { createHudCheck } = require('./hudcheck');
const { ensureGsiConfig, resolveDotaFolder } = require('./gsi-install');

const APP_ID = 'com.dotaplus.networthoverlay';

/*
 * One settings folder for `npm start` and the installed app. The installed
 * app is named after its productName and would otherwise get its own folder,
 * losing the saved position and the learned scoreboard check.
 */
app.setPath('userData', path.join(app.getPath('appData'), 'dotaplus-networth-overlay'));

/* -------------------------------- logging -------------------------------- */

/* The installed app's own folder is read-only (app.asar), so it logs to the
 * settings folder. */
const LOG_DIR = app.isPackaged
  ? path.join(app.getPath('userData'), 'logs')
  : path.join(__dirname, 'logs');
const LOG_PATH = path.join(LOG_DIR, 'overlay.log');

/**
 * Tees everything to overlay.log. Keeps terminal output identical while
 * making the log durable, which matters because the only status this app has
 * is what it prints.
 */
function setupLogging() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    // Truncate each run: a fresh session should be easy to read.
    fs.writeFileSync(
      LOG_PATH,
      `--- Dota+ Net Worth Overlay started ${new Date().toISOString()} ---\n`
    );
  } catch (err) {
    console.warn('File logging unavailable:', err.message);
    return;
  }

  for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      try {
        const line = args
          .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
          .join(' ');
        fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${level.toUpperCase()} ${line}\n`);
      } catch {
        /* never let logging break the app */
      }
    };
  }
}

setupLogging();

/* ------------------------------- constants ------------------------------- */

/*
 * Dedicated port. Deliberately NOT 3000/3001/3002 - other Dota+ clone tools
 * installed on this machine already claim those, and only one program can
 * bind a port. Must match the "uri" line in the GSI cfg file.
 */
const PORT = Number(process.env.GSI_PORT) || 31234;
/*
 * Must stay comfortably above the GSI heartbeat (10.0 in the cfg), otherwise
 * the overlay hides between heartbeats while a match is still running
 * and flickers every few seconds.
 */
const STALE_MS = 20000;
const NUDGE = 10;

/**
 * Default anchor, as a fraction of the screen size.
 *
 * Measured from an in-game screenshot of the native (non-Dota+) stat panel
 * at 2559x1439. It is plain text on the game view - no box, no header row:
 *
 *     x 13       label column      У / С / П      ДК / НО
 *     x 106      value column      0 /0 /0        0 /0
 *     y 95       row 1 centre      У / С / П
 *     y 123      row 2 centre      ДК / НО
 *     y 151      (row 3)           ЦЕН            <- only exists with Dota+
 *
 * The anchor is the label column (x) and the У / С / П row centre (y);
 * `layout` (below) places everything relative to it.
 *
 * Both are fractions of the screen HEIGHT, not pixels: Dota's HUD scales
 * with the screen height (an ultrawide only adds room at the sides), so
 * this lands on the same spot at any resolution.
 */
const ANCHOR_X = 13 / 1439;
const ANCHOR_Y = 95 / 1439;
/* The game's rows are 28 px apart at that height: 95, 123, 151. */
const NATIVE_ROW_STEP = 28 / 1439;

/*
 * Panel geometry in CSS px at scale 1, origin = window top-left. Every key
 * can be overridden in overlay.config.json under "layout".
 *
 * At scale 1.4 (DIP = layout px x 1.4) the native rows are 16 layout px
 * apart, so the Цель header goes one row above У / С / П and the ЦЕН row
 * one row below ДК / НО, exactly where Dota+ puts them.
 *
 *   rowY        vertical centres: header, K/D/A, LH/DN, NW
 *   labelX      left edge of the label column (K / D / A, NW)
 *   triangleX   centre of the triangle (between label and value)
 *   currentX    left edge of the native value column
 *   goalX       left edge of the Goal column
 *   width       right edge of the panel (window width)
 *   fontSize    text size; the native HUD text is small
 */
const DEFAULT_LAYOUT = {
  rowY: [9.6, 25.6, 41.6, 57.6],
  labelX: 7.3,
  triangleX: 55,
  currentX: 60.7,
  goalX: 136,
  width: 230,
  fontSize: 12,
};

/* Bumped when the window origin or geometry changes, to reset saved positions. */
const LAYOUT_VERSION = 3;

/** Game states in which the overlay should be visible. */
const LIVE_STATES = new Set([
  'DOTA_GAMERULES_STATE_STRATEGY_TIME',
  'DOTA_GAMERULES_STATE_PRE_GAME',
  'DOTA_GAMERULES_STATE_GAME_IN_PROGRESS',
]);

/* States in which the game's own HUD labels are on screen to be learned. */
const HUD_LEARN_STATES = new Set([
  'DOTA_GAMERULES_STATE_PRE_GAME',
  'DOTA_GAMERULES_STATE_GAME_IN_PROGRESS',
]);

const isPreview = process.argv.includes('--preview');

/* -------------------------------- runtime -------------------------------- */

let win = null;
let tray = null;
let lastPayloadAt = 0;
let staleNotified = false;
let visible = true;
let lastLoggedNetWorth = null;
let moveMode = false;
let payloadDumped = false;
let payloadCount = 0;
/*
 * Last game state actually seen. GSI payloads sometimes omit unchanged blocks,
 * so a payload with no `map` must NOT be treated as "match over" - that made
 * the overlay flicker off and on roughly once a second. A main-menu payload
 * (see playerActivity) does end it.
 */
let lastGameState = '';
/* 'playing' or 'menu' from the last payload that told, else null. */
let lastActivity = null;
/* Same reasoning: remembered across payloads that omit their block. */
let lastHeroId = null;
let lastClock = null;
let lastStats = null;
/* Most recent payload and derived data, exposed via /status and /dump. */
let lastSentPayload = null;
let lastSentData = null;
/*
 * Is Dota the app in front? Starts true so nothing changes until the
 * foreground watcher reports, or if it can't run.
 */
let dotaFocused = true;
let foregroundApp = null;
let foregroundWatch = null;
/*
 * Scoreboard / dashboard check (hudcheck.js). hudCovered hides the panel
 * through the renderer, not win.hide(): the window stays composed, so the
 * screen sample stays the same and the panel returns as soon as the HUD does.
 */
const hud = createHudCheck();
let hudCovered = false;
/* Physical rect being sampled, or null while not sampling. */
let hudRegion = null;
/* Region + display the current template belongs to. */
let hudKey = null;
let hudError = null;
let lastHudReject = null;
/* { key, savedAt, template } from hud-template.json */
let savedHud = null;

/* --------------------------------- config -------------------------------- */

const CONFIG_PATH = path.join(app.getPath('userData'), 'overlay.config.json');
const HUD_TEMPLATE_PATH = path.join(app.getPath('userData'), 'hud-template.json');

const DEFAULT_CONFIG = {
  /* null = placed automatically on the game's rows (ANCHOR_X / ANCHOR_Y).
   * Once you move the overlay, these become plain pixel offsets of the
   * panel's top-left corner (see LAYOUT_VERSION). */
  offsetX: null,
  offsetY: null,
  opacity: 1,
  /*
   * Size of the whole panel. "auto" matches the game's own rows on this
   * screen (see autoScale): 1.40 at 2560x1440 with 125% Windows scaling,
   * 1.31 at 1920x1080 with 100%. A number forces that size.
   */
  scale: 'auto',
  /* The "dota 2 beta" folder, only when picked by hand (tray -> Set up
   * Dota 2). null = found automatically in the Steam libraries. */
  dotaPath: null,
  clickThrough: true,
  showLabel: true,
  alwaysShow: false,
  /* Hide the panel while another app is in front (alt-tab), like the
   * game's own HUD. Only works on Windows. */
  hideWhenDotaInactive: true,
  /* Hide the panel while the scoreboard or the in-game dashboard covers the
   * game's own stat labels. It learns those labels from the screen in the
   * first ~20 s of a match. Only works on Windows. */
  hideWhenHudCovered: true,
  /* A dropped item stops counting after this many seconds, as if destroyed
   * (GSI can't see the ground). Needs the courier data from the GSI cfg;
   * 0 keeps dropped items counted. */
  droppedItemSeconds: 30,
  /* "en" (Goal / NW, 8,978), "ru" (Цель / ЦЕН, 8 978) or "auto" (from the
   * system locale) - should match the game client's language. */
  language: 'auto',
  /* Show the Goal column and triangles (needs data/hero-benchmarks.json). */
  showGoals: true,
  layout: { ...DEFAULT_LAYOUT },
  layoutVersion: LAYOUT_VERSION,
};

let config = { ...DEFAULT_CONFIG };
/* No settings file yet: the very first start on this PC. */
let firstRun = false;

function loadConfig() {
  let raw = {};
  firstRun = !fs.existsSync(CONFIG_PATH);
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    raw = {};
  }

  config = {
    ...DEFAULT_CONFIG,
    ...raw,
    layout: { ...DEFAULT_LAYOUT, ...(raw.layout || {}) },
  };

  migrateConfig(raw);
}

/**
 * Older configs held a position for a different layout: v1 for a single
 * net worth line, v2 for a boxed panel. Neither lines up with the native
 * rows, so position, layout and language go back to the defaults once and
 * the overlay re-anchors itself to the native panel.
 */
function migrateConfig(raw) {
  if (raw.layoutVersion === LAYOUT_VERSION) return;

  if (Object.keys(raw).length > 0) {
    config.offsetX = null;
    config.offsetY = null;
    config.layout = { ...DEFAULT_LAYOUT };
    config.language = DEFAULT_CONFIG.language;
    console.log(
      `Config v${raw.layoutVersion || 1} -> v${LAYOUT_VERSION}: position, layout and language reset to defaults`
    );
  }

  config.layoutVersion = LAYOUT_VERSION;
  saveConfig();
}

/**
 * The scale at which the panel's rows land on the game's rows on the
 * primary screen. `scale` is DIP per layout px, and the game's row step in
 * DIP is the screen height (DIP) x 28/1439, so the 125% / 150% Windows
 * scaling cancels out.
 */
function autoScale() {
  const { height } = screen.getPrimaryDisplay().bounds;
  const [, row1, row2] = config.layout.rowY;
  const step = row2 - row1 > 0 ? row2 - row1 : 16;
  return Math.round(((height * NATIVE_ROW_STEP) / step) * 100) / 100;
}

function currentScale() {
  return typeof config.scale === 'number' && config.scale > 0 ? config.scale : autoScale();
}

/** "en" or "ru": the configured language, or the system locale for "auto". */
function resolvedLanguage() {
  if (config.language === 'en' || config.language === 'ru') return config.language;
  return /^ru\b/i.test(app.getLocale()) ? 'ru' : 'en';
}

/** Window size in DIP: the panel at the configured scale, plus a margin. */
function windowSize() {
  const scale = currentScale();
  const { width, rowY } = config.layout;
  return {
    width: Math.ceil(width * scale) + 4,
    height: Math.ceil((rowY[3] + 14) * scale) + 4,
  };
}

/** Default offsets: native label column and У / С / П row on this screen. */
function anchorOffsets() {
  const { bounds } = screen.getPrimaryDisplay();
  const scale = currentScale();
  return {
    x: Math.max(0, Math.round(bounds.height * ANCHOR_X - config.layout.labelX * scale)),
    y: Math.max(0, Math.round(bounds.height * ANCHOR_Y - config.layout.rowY[1] * scale)),
  };
}

/*
 * Offsets stay null (automatic, from the anchor) until the panel is moved by
 * hand, so a new resolution or Windows scaling still lands on the game's rows.
 */

function saveConfig() {
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  } catch (err) {
    console.error('Could not save config:', err.message);
  }
}

/* -------------------------------- window --------------------------------- */

/** Absolute screen position from the saved offsets (top-left corner). */
function targetPosition() {
  const { bounds } = screen.getPrimaryDisplay();
  const anchor = anchorOffsets();
  const ox = typeof config.offsetX === 'number' ? config.offsetX : anchor.x;
  const oy = typeof config.offsetY === 'number' ? config.offsetY : anchor.y;
  return {
    x: Math.round(bounds.x + ox),
    y: Math.round(bounds.y + oy),
  };
}

function createWindow() {
  const { x, y } = targetPosition();
  const display = screen.getPrimaryDisplay();

  console.log(
    `Overlay at ${x},${y} (screen ${display.bounds.width}x${display.bounds.height})`
  );

  win = new BrowserWindow({
    x,
    y,
    ...windowSize(),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    show: false,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  // 'screen-saver' is the highest level and sits above a fullscreen game.
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setOpacity(config.opacity);

  if (config.clickThrough) {
    win.setIgnoreMouseEvents(true, { forward: true });
  }

  /*
   * `ready-to-show` is unreliable for transparent frameless windows on
   * Windows - it can simply never fire, leaving the window permanently
   * hidden. Show on the first of these that happens, plus a hard fallback.
   */
  const showOnce = () => {
    if (!win || win.isDestroyed()) return;
    if (!win.isVisible()) {
      win.showInactive();
      console.log(`Window shown (visible=${win.isVisible()})`);
    }
  };

  win.once('ready-to-show', showOnce);

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), {
    query: { preview: isPreview ? '1' : '0' },
  });

  win.webContents.on('did-finish-load', () => {
    lastRendererJson = null; // a fresh page has nothing yet
    pushConfig();
    sendIdle();
    showOnce();
  });

  setTimeout(showOnce, 1500);

  win.on('closed', () => {
    win = null;
  });

  /* dragging only happens in move mode, so save then */
  win.on('moved', rememberPosition);
}

function pushConfig() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('overlay:config', {
      ...config,
      scale: currentScale(),
      language: resolvedLanguage(),
    });
    win.webContents.send('overlay:moveMode', moveMode);
  }
}

/** Screen resolution or Windows scaling changed: re-fit size and position. */
function applyGeometry() {
  if (!win || win.isDestroyed()) return;
  try {
    win.setBounds({ ...targetPosition(), ...windowSize() });
  } catch (err) {
    console.warn('Could not re-fit the overlay:', err.message);
  }
  pushConfig();
  syncHudSampling();
  const { bounds, scaleFactor } = screen.getPrimaryDisplay();
  console.log(
    `Screen now ${bounds.width}x${bounds.height} @${scaleFactor}: scale ${currentScale()}, at ${win.getBounds().x},${win.getBounds().y}`
  );
}

/**
 * Move mode: temporarily stop being click-through and let the user drag the
 * readout into place. Click-through is restored as soon as it is turned off.
 */
function setMoveMode(next) {
  moveMode = next;

  if (!win || win.isDestroyed()) return;

  if (moveMode) {
    win.setIgnoreMouseEvents(false);
    win.setFocusable(true);
    win.showInactive();
    console.log('Move mode ON - drag the overlay, then press Ctrl+Alt+M again.');
  } else {
    win.setFocusable(false);
    if (config.clickThrough) win.setIgnoreMouseEvents(true, { forward: true });
    console.log('Move mode OFF');
    if (!shouldShow()) setVisible(false);
  }

  if (!win.isDestroyed()) {
    win.webContents.send('overlay:moveMode', moveMode);
  }
  syncHudSampling();
}

/** Persist the position after a drag. */
function rememberPosition() {
  if (!win || win.isDestroyed() || !moveMode) return;
  const bounds = win.getBounds();
  const display = screen.getPrimaryDisplay().bounds;
  config.offsetX = bounds.x - display.x;
  config.offsetY = bounds.y - display.y;
  saveConfig();
}

/*
 * Dota sends several payloads per second, most with nothing new for the
 * panel (hero health, mana...). Only a change goes to the renderer.
 */
let lastRendererJson = null;

function sendData(payload) {
  if (!win || win.isDestroyed()) return;
  const json = JSON.stringify(payload);
  if (json === lastRendererJson) return;
  lastRendererJson = json;
  win.webContents.send('overlay:data', payload);
}

function sendIdle() {
  sendData({ live: false });
}

function setVisible(next) {
  visible = next;
  if (!win || win.isDestroyed()) return;
  if (visible) {
    win.showInactive();
    win.setAlwaysOnTop(true, 'screen-saver');
  } else {
    win.hide();
  }
  syncHudSampling();
}

function nudge(dx, dy) {
  const { bounds } = screen.getPrimaryDisplay();
  const anchor = anchorOffsets();
  const baseX = typeof config.offsetX === 'number' ? config.offsetX : anchor.x;
  const baseY = typeof config.offsetY === 'number' ? config.offsetY : anchor.y;

  // Clamped so the readout can never be nudged off the screen entirely.
  config.offsetX = Math.min(Math.max(0, baseX + dx), bounds.width - 40);
  config.offsetY = Math.min(Math.max(0, baseY + dy), bounds.height - 20);

  saveConfig();

  if (win && !win.isDestroyed()) {
    win.setPosition(
      Math.round(bounds.x + config.offsetX),
      Math.round(bounds.y + config.offsetY)
    );
  }
  syncHudSampling();
}

function resetPosition() {
  // Back to the automatic anchor under the top-left stat panel.
  config.offsetX = null;
  config.offsetY = null;
  saveConfig();

  if (win && !win.isDestroyed()) {
    const { x, y } = targetPosition();
    win.setPosition(x, y);
  }
  syncHudSampling();
}

/* ------------------------------ item costs ------------------------------ */

const ITEM_COSTS_PATH = path.join(__dirname, 'data', 'item-costs.json');

const ITEM_META_PATH = path.join(__dirname, 'data', 'item-meta.json');

let ITEM_COSTS = {};
try {
  ITEM_COSTS = JSON.parse(fs.readFileSync(ITEM_COSTS_PATH, 'utf8'));
  console.log(`Loaded ${Object.keys(ITEM_COSTS).length} item costs`);
} catch (err) {
  console.warn('No item cost table found - net worth will fall back to gold only.');
}

/* Consumables and recipes, so used / combined / on-the-courier can be told apart. */
let ITEM_META = {};
try {
  ITEM_META = JSON.parse(fs.readFileSync(ITEM_META_PATH, 'utf8'));
} catch (err) {
  console.warn('No item metadata found - run "npm run items:build". Combines may be miscounted.');
}

/* Keeps items that left view (courier, ground) in the net worth. */
const netWorthTracker = createNetWorthTracker({
  costs: ITEM_COSTS,
  meta: ITEM_META,
  // A getter: config is loaded after this runs, and can change.
  groundMs: () => {
    const seconds = Number(config.droppedItemSeconds ?? DEFAULT_CONFIG.droppedItemSeconds);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  },
  log: (message) => console.log(`NW: ${message}`),
});

/* ------------------------------ benchmarks ------------------------------- */

const BENCHMARKS_PATH = path.join(__dirname, 'data', 'hero-benchmarks.json');

const BENCHMARKS = loadBenchmarks(BENCHMARKS_PATH);
if (BENCHMARKS) {
  console.log(
    `Loaded goals for ${Object.keys(BENCHMARKS.heroes).length} heroes ` +
      `(${BENCHMARKS.matches} matches, built ${BENCHMARKS.generated})`
  );
} else {
  console.warn('No hero benchmarks found - run "npm run bench:build". Goal column will show "-".');
}

/*
 * No triangles in the first minute: every goal is ~0 there and the arrows
 * would flicker on a single creep.
 */
const TREND_FROM_SECONDS = 60;

/* ------------------------------ GSI handling ------------------------------ */

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/**
 * Resolve the local player's net worth.
 *
 * IMPORTANT: Dota 2 does not send `net_worth` while you are playing - that
 * field only appears while spectating. So the real path is to compute it the
 * same way the game does:
 *
 *     net worth = gold on hand + gold value of every item owned
 *
 * GSI only shows items on the hero and in the stash, so the tracker
 * (networth.js) also keeps the ones on the courier or the ground.
 *
 * The direct paths are kept first so this keeps working if Valve starts
 * exposing the field (or when used as a spectator).
 */
/**
 * In a match or in the main menu? In a match `player.activity` is
 * "playing". In the menu Dota keeps sending heartbeats with an empty
 * `player` block and no `map` - a block GSI leaves out is missing, never
 * `{}`, so that can't be a match payload that merely lacks blocks.
 * null when the payload doesn't tell.
 */
function playerActivity(payload) {
  const player = payload.player;
  if (!player || typeof player !== 'object') return null;
  if (player.activity === 'playing') return 'playing';
  if (typeof player.activity === 'string' && player.activity !== '') return 'menu';
  if (!payload.map && Object.keys(player).length === 0) return 'menu';
  return null;
}

function resolveNetWorth(payload) {
  const player = payload.player || {};

  const direct = num(player.net_worth);
  if (direct !== null) return { total: direct, source: 'gsi' };

  const allPlayers = payload.allplayers;
  if (allPlayers && player.steamid) {
    const fromTeam = num((allPlayers[player.steamid] || {}).net_worth);
    if (fromTeam !== null) return { total: fromTeam, source: 'allplayers' };
  }

  return netWorthTracker.update(payload, Date.now());
}

function handlePayload(payload) {
  lastPayloadAt = Date.now();
  staleNotified = false;
  payloadCount++;

  const map = payload.map || {};

  /*
   * Only update the remembered state when the payload actually carries one.
   * GSI omits unchanged blocks, and dropping the state here caused the
   * overlay to hide and reappear continuously.
   */
  if (typeof map.game_state === 'string' && map.game_state !== '') {
    lastGameState = map.game_state;
  }

  /*
   * Back in the main menu (left or disconnected): the match is over for the
   * panel. The net worth ledger is kept - it ignores this empty payload and
   * starts over by itself on a new match, so a reconnect continues it.
   */
  const activity = playerActivity(payload);
  if (activity) lastActivity = activity;
  if (activity === 'menu') {
    lastGameState = '';
    lastHeroId = null;
    lastClock = null;
    lastStats = null;
  }
  const gameState = lastGameState;

  const netWorth = resolveNetWorth(payload);

  const inLiveState = LIVE_STATES.has(gameState);

  /* Hero, clock and stats, kept from earlier payloads when a block is absent. */
  const hero = payload.hero || {};
  if (num(hero.id) !== null && num(hero.id) > 0) lastHeroId = num(hero.id);

  if (num(map.clock_time) !== null) lastClock = num(map.clock_time);

  const player = payload.player || {};
  if (num(player.last_hits) !== null) {
    lastStats = {
      k: num(player.kills) ?? 0,
      d: num(player.deaths) ?? 0,
      a: num(player.assists) ?? 0,
      lh: num(player.last_hits) ?? 0,
      dn: num(player.denies) ?? 0,
    };
  }

  const goal = config.showGoals ? goalAt(BENCHMARKS, lastHeroId, lastClock) : null;
  const trends =
    lastClock !== null && lastClock >= TREND_FROM_SECONDS
      ? trend(lastStats, netWorth.total, goal)
      : { lhdn: null, nw: null };

  const data = {
    live: (inLiveState || config.alwaysShow) && netWorth.total !== null,
    gameState,
    netWorth: netWorth.total,
    heroId: lastHeroId,
    clock: lastClock,
    stats: lastStats,
    goal,
    trend: trends,
  };

  /*
   * Log only meaningful transitions. Gold ticks continuously, so logging every
   * value floods the log and buries the useful lines.
   */
  const significant = Math.abs((data.netWorth ?? 0) - (lastLoggedNetWorth ?? 0)) >= 250;

  if (data.live && (lastLoggedNetWorth === null || significant)) {
    lastLoggedNetWorth = data.netWorth;

    const offscreen = netWorth.offscreen + netWorth.credit;
    const detail =
      netWorth.source === 'computed'
        ? ` [computed: ${netWorth.gold} gold + ${netWorth.items} from ${netWorth.count} items` +
          `${netWorth.courier ? ` + ${netWorth.courier} on courier` : ''}` +
          `${offscreen ? ` + ${offscreen} off-screen` : ''}]`
        : ` [${netWorth.source}]`;

    const vsGoal = goal ? `  goal ${goal.nw} (${trends.nw || '-'}), LH ${lastStats?.lh ?? '?'}/${goal.lh}` : '';
    console.log(`Net worth: ${data.netWorth}${detail}${vsGoal}  (${gameState})`);
  } else if (!data.live && lastLoggedNetWorth !== null) {
    lastLoggedNetWorth = null;
    console.log(`Overlay hidden (${activity === 'menu' ? 'main menu' : gameState || 'no state'})`);
  }

  sendData(rendererData(data));

  lastSentData = data;

  if (!shouldShow()) {
    if (visible) setVisible(false);
  } else {
    if (data.live) keepOnTop();
    if (!visible && data.live) setVisible(true);
  }

  syncHudSampling();
}

/**
 * The panel belongs to the game: hidden while another app is in front
 * (alt-tab), always shown in move mode so it can be dragged.
 */
function shouldShow() {
  return moveMode || !config.hideWhenDotaInactive || dotaFocused;
}

function onForeground(event) {
  let focused;
  if (event.failed) {
    focused = true;
    foregroundApp = null;
  } else {
    foregroundApp = event.name || `pid ${event.pid}`;
    // Our own window (dragging in move mode) doesn't change anything.
    if (event.pid === process.pid) return;
    focused = /^dota2$/i.test(event.name);
  }

  if (focused === dotaFocused) return;
  dotaFocused = focused;
  console.log(`Dota ${focused ? 'active' : 'inactive'} (in front: ${foregroundApp || 'unknown'})`);

  if (!shouldShow()) {
    if (visible) setVisible(false);
  } else if (lastSentData && lastSentData.live) {
    setVisible(true);
    keepOnTop(true);
  }
  syncHudSampling();
}

/* --------------------------- scoreboard / dashboard ---------------------------
 * See hudcheck.js. The strip sampled is Dota's own label column next to the
 * panel (У / С / П, ДК / НО) - where the panel itself draws nothing in a
 * match, so the sample never sees our own text.
 */

function hudEnabled() {
  return config.hideWhenHudCovered !== false && !isPreview;
}

/** Should the HUD be checked at all right now (ignoring alt-tab)? */
function hudWanted() {
  return hudEnabled() && !moveMode && Boolean(lastSentData && lastSentData.live);
}

/** What the renderer gets: the panel goes idle while the HUD is covered. */
function rendererData(data) {
  return hudCovered && data && data.live ? { ...data, live: false, covered: true } : data;
}

/**
 * The label strip in physical screen pixels: from just left of the label
 * column to just left of the row-2 triangle, from above row 1 to below row 2.
 */
function hudRegionRect() {
  if (!win || win.isDestroyed()) return null;
  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const origin =
    typeof screen.dipToScreenRect === 'function'
      ? screen.dipToScreenRect(win, bounds)
      : { x: bounds.x * display.scaleFactor, y: bounds.y * display.scaleFactor };
  const factor = currentScale() * display.scaleFactor;

  const { labelX, triangleX, rowY } = config.layout;
  const left = labelX - 5;
  const right = triangleX - 6;
  const top = rowY[1] - 8;
  const bottom = rowY[2] + 8;
  if (!(right > left && bottom > top)) return null;

  const x = Math.round(origin.x + left * factor);
  const y = Math.round(origin.y + top * factor);
  return {
    x,
    y,
    width: Math.round(origin.x + right * factor) - x,
    height: Math.round(origin.y + bottom * factor) - y,
    display: `${display.size.width}x${display.size.height}@${display.scaleFactor}`,
  };
}

/** Start or stop sampling to match the current state. Cheap; call freely. */
function syncHudSampling() {
  if (!foregroundWatch) return;

  const wanted = hudWanted();
  // Match over, move mode or switched off: never leave the panel hidden.
  if (!wanted && hudCovered) setHudCovered(false, { quiet: true });

  const active = wanted && dotaFocused && visible && win && !win.isDestroyed() && win.isVisible();
  const rect = active ? hudRegionRect() : null;
  if (rect) adoptHudRegion(rect);

  hudRegion = rect;
  foregroundWatch.setRegion(rect);
}

/** A new region (panel moved, screen changed) needs its own template. */
function adoptHudRegion(rect) {
  const key = `${rect.x},${rect.y},${rect.width}x${rect.height} on ${rect.display}`;
  if (key === hudKey) return;
  hudKey = key;
  hud.reset();
  lastHudReject = null;
  setHudCovered(false, { quiet: true });

  if (savedHud && savedHud.key === key && hud.fromJSON(savedHud.template)) {
    console.log(`HUD check: using the saved label template (${key})`);
  } else {
    console.log(`HUD check: will learn the game's labels at ${key} (play normally for ~20 s)`);
  }
}

function setHudCovered(next, { quiet = false } = {}) {
  if (!next) hud.release();
  if (next === hudCovered) return;
  hudCovered = next;
  if (!quiet) {
    console.log(next ? 'Overlay hidden (scoreboard or menu open)' : 'Overlay shown (game HUD visible)');
  }
  // Re-render now rather than on the next GSI payload (up to a second away).
  if (lastSentData && !staleNotified) sendData(rendererData(lastSentData));
}

function onHudCapture(gray, width, height) {
  if (!hudRegion || !hudWanted() || !dotaFocused) return;
  // A sample still in flight from before the region changed.
  if (width !== hudRegion.width || height !== hudRegion.height) return;

  if (hudError) {
    console.log('HUD check: screen readable again');
    hudError = null;
  }

  if (!hud.ready) {
    if (!HUD_LEARN_STATES.has(lastGameState)) return;
    const result = hud.learnFrame(gray, width, height, Date.now());
    if (result.state === 'ready') {
      console.log(`HUD check: learned the game's labels (${result.pixels} px, contrast ${result.contrast})`);
      saveHudTemplate();
    } else if (result.state === 'rejected' && result.reason !== lastHudReject) {
      lastHudReject = result.reason;
      console.log(`HUD check: couldn't learn the labels (${result.reason}) - trying again`);
    }
    return;
  }

  const result = hud.feed(gray, width, height);
  if (result.changed) setHudCovered(result.covered);

  if (hud.needsRelearn()) relearnHud('the saved labels stopped matching');
}

/* Can't read the screen: never hide the panel on a guess. */
function onHudCaptureError(message) {
  if (message !== hudError) console.log(`HUD check: can't read the screen (${message})`);
  hudError = message;
  setHudCovered(false);
}

function loadHudTemplate() {
  try {
    savedHud = JSON.parse(fs.readFileSync(HUD_TEMPLATE_PATH, 'utf8'));
  } catch {
    savedHud = null;
  }
}

function saveHudTemplate() {
  const template = hud.toJSON();
  if (!template || !hudKey) return;
  savedHud = { key: hudKey, savedAt: new Date().toISOString(), template };
  try {
    fs.mkdirSync(path.dirname(HUD_TEMPLATE_PATH), { recursive: true });
    fs.writeFileSync(HUD_TEMPLATE_PATH, JSON.stringify(savedHud));
  } catch (err) {
    console.warn('Could not save the HUD template:', err.message);
  }
}

/** Forget the learned labels and learn them again from the next frames. */
function relearnHud(reason) {
  console.log(`HUD check: relearning (${reason})`);
  hud.reset();
  lastHudReject = null;
  savedHud = null;
  try {
    fs.unlinkSync(HUD_TEMPLATE_PATH);
  } catch {
    /* nothing saved */
  }
  setHudCovered(false);
}

/**
 * Re-assert topmost.
 *
 * Dota 2 creates its own topmost window. When two topmost windows exist the
 * most recently raised one wins, so a single setAlwaysOnTop() at startup gets
 * covered as soon as the game raises itself. Re-asserting while live keeps the
 * readout above the game.
 */
let lastTopmostAt = 0;

function keepOnTop(force = false) {
  const now = Date.now();
  if (!force && now - lastTopmostAt < 1000) return;
  lastTopmostAt = now;

  if (!win || win.isDestroyed() || !win.isVisible()) return;

  win.setAlwaysOnTop(true, 'screen-saver');
  win.moveTop();
}

function startServer() {
  const server = http.createServer((req, res) => {
    const url = req.url || '/';

    /*
     * Local diagnostics. Lets the app's real state be inspected without
     * relying on terminal output, which is easy to lose and hard to read.
     */
    if (req.method === 'GET' && url.startsWith('/status')) {
      const payload = {
        app: 'dotaplus-networth-overlay',
        port: PORT,
        window: win && !win.isDestroyed() ? {
          visible: win.isVisible(),
          bounds: win.getBounds(),
          alwaysOnTop: win.isAlwaysOnTop(),
          opacity: win.getOpacity(),
          clickThrough: config.clickThrough,
        } : null,
        data: {
          payloads: payloadCount,
          secondsSinceLast: payloadCount === 0 ? null : Math.round((Date.now() - lastPayloadAt) / 1000),
          gameState: lastGameState,
          activity: lastActivity,
          lastNetWorth: lastSentData ? lastSentData.netWorth : null,
          live: lastSentData ? lastSentData.live : null,
          heroId: lastHeroId,
          clock: lastClock,
          stats: lastStats,
          goal: lastSentData ? lastSentData.goal : null,
          trend: lastSentData ? lastSentData.trend : null,
        },
        focus: {
          dotaFocused,
          inFront: foregroundApp,
          hideWhenDotaInactive: config.hideWhenDotaInactive,
          shown: shouldShow(),
        },
        hud: {
          enabled: hudEnabled(),
          sampling: hudRegion
            ? { x: hudRegion.x, y: hudRegion.y, width: hudRegion.width, height: hudRegion.height }
            : null,
          key: hudKey,
          ...hud.status(),
          covered: hudCovered,
          error: hudError,
        },
        setup: {
          gsiConfig: gsiSetup,
          startWithWindows: startsWithWindows(),
          packaged: app.isPackaged,
          log: LOG_PATH,
        },
        scale: currentScale(),
        netWorth: netWorthTracker.summary(),
        benchmarks: BENCHMARKS
          ? { heroes: Object.keys(BENCHMARKS.heroes).length, matches: BENCHMARKS.matches, generated: BENCHMARKS.generated }
          : null,
        config,
        language: resolvedLanguage(),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload, null, 2));
      return;
    }

    /* Force visibility, for diagnosing "it isn't showing" reports. */
    if (req.method === 'GET' && url.startsWith('/hide')) {
      if (win && !win.isDestroyed()) win.hide();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ visible: win ? win.isVisible() : false }));
      return;
    }

    if (req.method === 'GET' && url.startsWith('/show')) {
      if (win && !win.isDestroyed()) {
        win.showInactive();
        win.setAlwaysOnTop(true, 'screen-saver');
        win.moveTop();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ visible: win ? win.isVisible() : false }));
      return;
    }

    if (req.method === 'GET' && url.startsWith('/dump')) {
      const payload = lastSentPayload;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload, null, 2));
      return;
    }

    /*
     * Renders the window to a PNG and returns its true size and any non
     * transparent pixels. Ground truth for "is it actually drawing?",
     * independent of screen coordinates and DPI scaling.
     */
    if (req.method === 'GET' && url.startsWith('/shot')) {
      if (!win || win.isDestroyed()) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'no window' }));
        return;
      }

      win.webContents
        .capturePage()
        .then((image) => {
          const size = image.getSize();
          const png = image.toPNG();
          const shotPath = path.join(LOG_DIR, 'window.png');
          fs.writeFileSync(shotPath, png);

          const dpr = screen.getPrimaryDisplay().scaleFactor;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify(
              {
                size,
                dpr,
                deviceScaleFactor: win.webContents.getZoomFactor(),
                bytes: png.length,
                savedTo: shotPath,
                windowBoundsDIP: win.getBounds(),
                physicalPosition: {
                  x: Math.round(win.getBounds().x * dpr),
                  y: Math.round(win.getBounds().y * dpr),
                },
              },
              null,
              2
            )
          );
        })
        .catch((err) => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        });
      return;
    }

    if (req.method === 'POST') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 2_000_000) req.destroy();
      });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        try {
          const payload = JSON.parse(body);
          lastSentPayload = payload;
          if (process.env.GSI_DEBUG) {
            console.log(`GSI payload: ${body.length} bytes, keys=${Object.keys(payload).join(',')}`);
          }
          handlePayload(payload);
        } catch (err) {
          console.error('Bad GSI payload:', err.message);
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is in use. Close the other app or set GSI_PORT.`);
    } else {
      console.error('GSI server error:', err.message);
    }
  });

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Listening for Dota 2 GSI on http://127.0.0.1:${PORT}/`);
  });

  return server;
}

/** Clear the overlay when the game stops sending data. */
function startStaleWatch() {
  setInterval(() => {
    if (!win || win.isDestroyed()) return;
    if (Date.now() - lastPayloadAt > STALE_MS && !staleNotified) {
      staleNotified = true;
      console.log(`No GSI data for ${STALE_MS / 1000}s - overlay hidden`);
      sendIdle();
    }
  }, 1000);
}

/**
 * Periodic status line. Without this the log is silent whenever nothing
 * changes, which is indistinguishable from the app being broken.
 */
function startStatusWatch() {
  setInterval(() => {
    const seconds = payloadCount === 0 ? null : Math.round((Date.now() - lastPayloadAt) / 1000);
    const visible = win && !win.isDestroyed() ? win.isVisible() : false;

    if (payloadCount === 0) {
      console.log('Status: waiting for GSI data (no payload received yet)');
    } else {
      /*
       * Report the CURRENT value, not lastLoggedNetWorth - that is throttled
       * and made a rising net worth look frozen.
       */
      const current = lastSentData ? lastSentData.netWorth : null;
      console.log(
        `Status: ${payloadCount} payloads, last ${seconds}s ago, ` +
          `state=${lastGameState || 'n/a'}, net worth=${current ?? 'n/a'}, ` +
          `overlayVisible=${visible}`
      );
    }
  }, 30000);
}

/* ------------------------------- shortcuts ------------------------------- */

/**
 * Registers the first accelerator that is actually free.
 * Returns the accelerator that was bound, or null.
 */
function bindFirst(accelerators, fn) {
  for (const accelerator of accelerators) {
    try {
      if (globalShortcut.register(accelerator, fn)) return accelerator;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

function registerShortcuts() {
  const bound = {};

  bound.toggle = bindFirst(
    ['Control+Alt+N', 'Control+Shift+Alt+N', 'Control+Alt+F9'],
    () => setVisible(!visible)
  );

  bindFirst(['Control+Alt+M', 'Control+Shift+Alt+M'], () => setMoveMode(!moveMode));

  bindFirst(['Control+Alt+Left', 'Control+Shift+Alt+Left'], () => nudge(-NUDGE, 0));
  bindFirst(['Control+Alt+Right', 'Control+Shift+Alt+Right'], () => nudge(NUDGE, 0));
  bindFirst(['Control+Alt+Up', 'Control+Shift+Alt+Up'], () => nudge(0, -NUDGE));
  bindFirst(['Control+Alt+Down', 'Control+Shift+Alt+Down'], () => nudge(0, NUDGE));
  bindFirst(['Control+Alt+R', 'Control+Shift+Alt+R'], () => resetPosition());

  if (bound.toggle) {
    console.log(`Toggle overlay: ${bound.toggle}`);
  } else {
    console.warn('No toggle shortcut was free - use the tray icon instead.');
  }
}

/* ------------------------------ Dota 2 setup ----------------------------- */

const GSI_SOURCE_PATH = path.join(__dirname, 'gsi', 'gamestate_integration_dotaplus_nw.cfg');
/* Last ensureGsiConfig() result, for /status. */
let gsiSetup = null;

/** A tray notification (a toast on Windows 10/11), also logged. */
function notify(title, content) {
  console.log(`Notice: ${title} - ${content}`);
  if (!tray || tray.isDestroyed()) return;
  try {
    tray.displayBalloon({ title, content, iconType: 'info' });
  } catch {
    /* notifications are a nicety */
  }
}

const TRAY_TIP = 'Right-click the tray icon for options, like Start with Windows.';

/**
 * Puts the GSI config into Dota's folder if it's missing or out of date.
 * Runs on every start; `interactive` (from the tray) also asks for the
 * folder when Dota can't be found, and always reports the result.
 */
async function setUpDota({ interactive = false } = {}) {
  let source;
  try {
    source = fs.readFileSync(GSI_SOURCE_PATH, 'utf8');
  } catch (err) {
    console.error('GSI config missing from the app:', err.message);
    return;
  }

  let result = ensureGsiConfig({ source, port: PORT, dotaPath: config.dotaPath || null });

  if (result.status === 'not-found' && interactive) {
    const picked = await dialog.showOpenDialog({
      title: 'Where is Dota 2? Pick the "dota 2 beta" folder',
      properties: ['openDirectory'],
    });
    if (picked.canceled || picked.filePaths.length === 0) return;

    const dota = resolveDotaFolder(picked.filePaths[0]);
    if (!dota) {
      notify(
        'Not the Dota 2 folder',
        'Pick "dota 2 beta" in steamapps\\common of the Steam library Dota is installed in.'
      );
      return;
    }
    config.dotaPath = dota;
    saveConfig();
    result = ensureGsiConfig({ source, port: PORT, dotaPath: dota });
  }

  gsiSetup = { ...result, at: new Date().toISOString() };

  switch (result.status) {
    case 'installed':
    case 'updated':
      console.log(`GSI config ${result.status}: ${result.file}`);
      notify(
        'Dota 2 is set up',
        `The panel appears in your next match. If Dota 2 is open, restart it once.${firstRun ? ` ${TRAY_TIP}` : ''}`
      );
      break;
    case 'current':
      console.log(`GSI config up to date: ${result.file}`);
      if (interactive) notify('Dota 2 is already set up', result.file);
      else if (firstRun) notify('Dota+ Net Worth Overlay is running', `The panel appears during a match. ${TRAY_TIP}`);
      break;
    case 'not-found':
      console.warn('Dota 2 not found in any Steam library');
      notify(
        'Dota 2 not found',
        'Right-click the tray icon -> "Set up Dota 2..." and pick your "dota 2 beta" folder.'
      );
      break;
    default:
      console.error(`GSI config not written (${result.file}): ${result.error}`);
      notify('Could not set up Dota 2', `${result.error}. Try tray -> "Set up Dota 2...".`);
  }
}

/* --------------------------- start with Windows -------------------------- */

/*
 * What Windows runs at sign-in: the installed app's exe, the original .exe of
 * a portable build (not its temporary unpacked copy), or electron.exe with
 * this folder under `npm start`.
 *
 * Quoted here because Electron writes the path into the registry as is, and
 * the installed exe's path has spaces ("...\DotaPlus Net Worth Overlay\...").
 */
function loginItem() {
  const quote = (p) => `"${p}"`;
  if (process.env.PORTABLE_EXECUTABLE_FILE) {
    return { path: quote(process.env.PORTABLE_EXECUTABLE_FILE), args: [] };
  }
  if (app.isPackaged) return { path: quote(process.execPath), args: [] };
  return { path: quote(process.execPath), args: [quote(app.getAppPath())] };
}

function startsWithWindows() {
  try {
    return app.getLoginItemSettings(loginItem()).openAtLogin;
  } catch {
    return false;
  }
}

function setStartWithWindows(on) {
  app.setLoginItemSettings({ openAtLogin: on, ...loginItem() });
  console.log(`Start with Windows: ${startsWithWindows() ? 'on' : 'off'}`);
}

/* --------------------------------- tray ---------------------------------- */

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'tray.png');

  let image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) {
    console.warn('Tray icon missing, skipping tray.');
    return;
  }
  image = image.resize({ width: 16, height: 16 });

  tray = new Tray(image);
  tray.setToolTip('Dota+ Net Worth Overlay');

  const menu = Menu.buildFromTemplate([
    { label: 'Toggle overlay  (Ctrl+Alt+N)', click: () => setVisible(!visible) },
    { label: 'Move overlay  (Ctrl+Alt+M)', click: () => setMoveMode(!moveMode) },
    { type: 'separator' },
    { label: 'Reset position  (Ctrl+Alt+R)', click: resetPosition },
    { label: 'Relearn scoreboard check', click: () => relearnHud('from the tray') },
    { type: 'separator' },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      checked: startsWithWindows(),
      click: (item) => setStartWithWindows(item.checked),
    },
    { label: 'Set up Dota 2...', click: () => setUpDota({ interactive: true }) },
    {
      label: 'Open settings folder',
      click: () => shell.showItemInFolder(CONFIG_PATH),
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);

  tray.setContextMenu(menu);
}

/* ---------------------------------- boot --------------------------------- */

// Only one instance, otherwise the GSI port is taken twice.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  /*
   * NOTE: hardware acceleration is deliberately left enabled.
   * Disabling it makes transparent frameless windows unreliable on Windows -
   * the window's contents render (capturePage proves it) but never composite
   * onto the desktop, and the GPU process crash-loops.
   */

  app.whenReady().then(() => {
    // Names the tray notifications and the Start with Windows entry.
    app.setAppUserModelId(APP_ID);
    loadConfig();
    createWindow();
    createTray();
    registerShortcuts();
    startServer();
    startStaleWatch();
    startStatusWatch();
    loadHudTemplate();
    foregroundWatch = startForegroundWatch(onForeground, {
      onCapture: onHudCapture,
      onCaptureError: onHudCaptureError,
    });
    setUpDota().catch((err) => console.error('Dota 2 setup failed:', err.message));

    for (const event of ['display-metrics-changed', 'display-added', 'display-removed']) {
      screen.on(event, applyGeometry);
    }

    ipcMain.on('overlay:ready', () => {
      pushConfig();
      sendIdle();
    });
  });

  // Started again (shortcut double-clicked) while already in the tray.
  app.on('second-instance', () => {
    notify('Already running', `The panel appears during a match. ${TRAY_TIP}`);
  });

  app.on('window-all-closed', () => app.quit());

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (foregroundWatch) foregroundWatch.stop();
  });
}
