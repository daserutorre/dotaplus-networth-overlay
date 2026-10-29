'use strict';

/**
 * Dota+ Net Worth Overlay — main process.
 *
 * Responsibilities:
 *   1. Listen for Dota 2 Game State Integration POSTs on 127.0.0.1:31234
 *   2. Compute ONLY the local player's net worth (gold + item value)
 *   3. Render it in a transparent, always-on-top, click-through window
 *
 * GSI is Valve's official data feed. It reads nothing from game memory and
 * does not interact with anti-cheat.
 *
 * Logs to logs/overlay.log as well as stdout, so the app's state can always
 * be inspected even if the terminal is cleared or the app runs detached.
 */

const { app, BrowserWindow, screen, globalShortcut, ipcMain, Tray, Menu, nativeImage } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

/* -------------------------------- logging -------------------------------- */

const LOG_DIR = path.join(__dirname, 'logs');
const LOG_PATH = path.join(LOG_DIR, 'overlay.log');

/**
 * Tees everything to logs/overlay.log. Keeps terminal output identical while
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
/* Sized for the small native-style readout; extra space is transparent and
 * click-through, so it never gets in the way. */
const WIN_W = 150;
const WIN_H = 40;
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
 * Measured from the reference screenshot (1359x991). The top-left stat panel
 * has 19-20px rows:
 *
 *     y  52..66  header      У/С/П   Сейчас   Цель
 *     y  72..83  row 1       У/С/П
 *     y  91..104 row 2       ДК/НО      <- the number goes just below this
 *     y 111..124 row 3       ЦЕН        <- does not exist without Dota+
 *
 * Without Dota+ there is no Цель column, so the readout takes the empty slot
 * where row 3 would have been: directly under ДК/НО.
 *
 * Fractions (not pixels) so it lands in the same relative spot on any
 * resolution - Dota's own HUD scales the same way.
 */
const ANCHOR_X = 8 / 1359;
const ANCHOR_Y = 108 / 991;

/** Game states in which the overlay should be visible. */
const LIVE_STATES = new Set([
  'DOTA_GAMERULES_STATE_STRATEGY_TIME',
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
 * the overlay flicker off and on roughly once a second.
 */
let lastGameState = '';
/* Most recent payload and derived data, exposed via /status and /dump. */
let lastSentPayload = null;
let lastSentData = null;

/* --------------------------------- config -------------------------------- */

const CONFIG_PATH = path.join(app.getPath('userData'), 'overlay.config.json');

const DEFAULT_CONFIG = {
  /* null = place automatically from ANCHOR_X / ANCHOR_Y on first run.
   * Once you drag the overlay, these become plain pixel offsets. */
  offsetX: null,
  offsetY: null,
  opacity: 1,
  /*
   * Text size multiplier. This machine runs 125% DPI scaling on a 2560x1440
   * display, so 13px CSS text renders small enough to be easy to miss.
   * 1.4 keeps it in proportion with Dota's own HUD text at that scale.
   */
  scale: 1.4,
  clickThrough: true,
  showLabel: true,
  alwaysShow: false,
};

let config = { ...DEFAULT_CONFIG };

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    config = { ...DEFAULT_CONFIG, ...raw };
  } catch {
    config = { ...DEFAULT_CONFIG };
  }
}

/**
 * Fills in the offsets the first time the app runs, so the readout starts
 * directly under the top-left stat panel rather than wherever 0,0 happens
 * to be.
 */
function ensurePosition() {
  const { bounds } = screen.getPrimaryDisplay();
  let changed = false;

  if (typeof config.offsetX !== 'number') {
    config.offsetX = Math.round(bounds.width * ANCHOR_X);
    changed = true;
  }
  if (typeof config.offsetY !== 'number') {
    config.offsetY = Math.round(bounds.height * ANCHOR_Y);
    changed = true;
  }

  if (changed) saveConfig();
}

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
  const ox = typeof config.offsetX === 'number' ? config.offsetX : Math.round(bounds.width * ANCHOR_X);
  const oy = typeof config.offsetY === 'number' ? config.offsetY : Math.round(bounds.height * ANCHOR_Y);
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
    width: WIN_W,
    height: WIN_H,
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
    win.webContents.send('overlay:config', config);
    win.webContents.send('overlay:moveMode', moveMode);
  }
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
  }

  if (!win.isDestroyed()) {
    win.webContents.send('overlay:moveMode', moveMode);
  }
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

function sendIdle() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('overlay:data', { live: false });
  }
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
}

function nudge(dx, dy) {
  const { bounds } = screen.getPrimaryDisplay();
  const baseX = typeof config.offsetX === 'number' ? config.offsetX : Math.round(bounds.width * ANCHOR_X);
  const baseY = typeof config.offsetY === 'number' ? config.offsetY : Math.round(bounds.height * ANCHOR_Y);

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
}

function resetPosition() {
  // Back to the automatic anchor under the top-left stat panel.
  config.offsetX = null;
  config.offsetY = null;
  ensurePosition();

  if (win && !win.isDestroyed()) {
    const { x, y } = targetPosition();
    win.setPosition(x, y);
  }
}

/* ------------------------------ item costs ------------------------------ */

const ITEM_COSTS_PATH = path.join(__dirname, 'data', 'item-costs.json');

let ITEM_COSTS = {};
try {
  ITEM_COSTS = JSON.parse(fs.readFileSync(ITEM_COSTS_PATH, 'utf8'));
  console.log(`Loaded ${Object.keys(ITEM_COSTS).length} item costs`);
} catch (err) {
  console.warn('No item cost table found - net worth will fall back to gold only.');
}

/** Gold value of every item the local player currently owns. */
function itemValue(payload) {
  const items = payload.items || {};
  let total = 0;
  let count = 0;

  for (const item of Object.values(items)) {
    if (!item || typeof item.name !== 'string') continue;

    const name = item.name;
    if (!name || name === 'empty') continue;

    const cost = ITEM_COSTS[name];
    if (typeof cost === 'number') {
      total += cost;
      count++;
    }
  }

  return { total, count };
}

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
 * The direct paths are kept first so this keeps working if Valve starts
 * exposing the field (or when used as a spectator).
 */
function resolveNetWorth(payload) {
  const player = payload.player || {};

  const direct = num(player.net_worth);
  if (direct !== null) return { total: direct, source: 'gsi' };

  const allPlayers = payload.allplayers;
  if (allPlayers && player.steamid) {
    const fromTeam = num((allPlayers[player.steamid] || {}).net_worth);
    if (fromTeam !== null) return { total: fromTeam, source: 'allplayers' };
  }

  const gold = num(player.gold);
  if (gold !== null) {
    const items = itemValue(payload);
    return {
      total: gold + items.total,
      gold,
      items: items.total,
      count: items.count,
      source: 'computed',
    };
  }

  return { total: null, source: 'none' };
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
  const gameState = lastGameState;

  const netWorth = resolveNetWorth(payload);

  const inLiveState = LIVE_STATES.has(gameState);

  const data = {
    live: (inLiveState || config.alwaysShow) && netWorth.total !== null,
    gameState,
    netWorth: netWorth.total,
  };

  /*
   * Log only meaningful transitions. Gold ticks continuously, so logging every
   * value floods the log and buries the useful lines.
   */
  const significant = Math.abs((data.netWorth ?? 0) - (lastLoggedNetWorth ?? 0)) >= 250;

  if (data.live && (lastLoggedNetWorth === null || significant)) {
    lastLoggedNetWorth = data.netWorth;

    const detail =
      netWorth.source === 'computed'
        ? ` [computed: ${netWorth.gold} gold + ${netWorth.items} from ${netWorth.count} items]`
        : ` [${netWorth.source}]`;

    console.log(`Net worth: ${data.netWorth}${detail}  (${gameState})`);
  } else if (!data.live && lastLoggedNetWorth !== null) {
    lastLoggedNetWorth = null;
    console.log(`Overlay hidden (${gameState || 'no state'})`);
  }

  if (win && !win.isDestroyed()) {
    win.webContents.send('overlay:data', data);
  }

  lastSentData = data;

  if (lastSentData && lastSentData.live) {
    keepOnTop();
  }

  if (!visible && data.live) setVisible(true);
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

function keepOnTop() {
  const now = Date.now();
  if (now - lastTopmostAt < 1000) return;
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
          lastNetWorth: lastSentData ? lastSentData.netWorth : null,
          live: lastSentData ? lastSentData.live : null,
        },
        config,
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
    { type: 'separator' },
    {
      label: 'Open settings folder',
      click: () => require('electron').shell.showItemInFolder(CONFIG_PATH),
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
    loadConfig();
    ensurePosition();
    createWindow();
    createTray();
    registerShortcuts();
    startServer();
    startStaleWatch();
    startStatusWatch();

    ipcMain.on('overlay:ready', () => {
      pushConfig();
      sendIdle();
    });
  });

  app.on('window-all-closed', () => app.quit());

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });
}
