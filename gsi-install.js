'use strict';

/* ==================================================================
 * Finds Dota 2 and keeps this app's GSI config file in its folder.
 *
 * Dota only sends game data to programs listed in
 *     <dota 2 beta>\game\dota\cfg\gamestate_integration\*.cfg
 * and reads that folder only when the game starts. The app calls
 * ensureGsiConfig() on every start, so nobody has to run a script:
 *  - not there yet         -> written ("installed")
 *  - different (old version, other port, CRLF damage) -> rewritten ("updated")
 *  - identical             -> left alone ("current")
 *
 * Dota's KeyValues parser silently ignores a cfg with CRLF line endings or
 * a UTF-8 BOM, so the file is always written LF-only and BOM-free.
 *
 * Dota is looked for in every Steam library: the Steam folder from the
 * registry (or the usual install paths), plus each library listed in its
 * libraryfolders.vdf.
 * ================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const CFG_NAME = 'gamestate_integration_dotaplus_nw.cfg';
const DOTA_FOLDER = 'dota 2 beta';
const DOTA_APP_ID = 570;

/* Where Steam records its own folder. HKCU is set for the user who runs Steam. */
const STEAM_REGISTRY = [
  ['HKCU\\Software\\Valve\\Steam', 'SteamPath'],
  ['HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'],
  ['HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath'],
];

const exists = (p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
};

/** Case-insensitive de-duplication: Windows paths. */
function unique(paths) {
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    if (!p) continue;
    const normal = path.normalize(p);
    const key = normal.toLowerCase().replace(/[\\/]+$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normal);
  }
  return out;
}

/** Steam folders recorded in the registry. */
function steamFromRegistry() {
  if (process.platform !== 'win32') return [];
  const found = [];
  for (const [key, value] of STEAM_REGISTRY) {
    try {
      const out = execFileSync('reg', ['query', key, '/v', value], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      });
      const match = new RegExp(`${value}\\s+REG_\\w+\\s+(.+)`).exec(out);
      if (match) found.push(match[1].trim());
    } catch {
      /* key not there */
    }
  }
  return found;
}

/** Steam install folders: the registry's first, then the default paths. */
function steamRoots({ registry = steamFromRegistry, env = process.env } = {}) {
  return unique([
    ...registry(),
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Steam'),
    path.join(env.ProgramFiles || 'C:\\Program Files', 'Steam'),
  ]);
}

/** Library paths from a libraryfolders.vdf ("path" "D:\\SteamLibrary"). */
function parseLibraryFolders(text) {
  const paths = [];
  const re = /"path"\s+"((?:[^"\\]|\\.)*)"/g;
  let match;
  while ((match = re.exec(text))) {
    paths.push(match[1].replace(/\\(.)/g, '$1'));
  }
  return paths;
}

/** Every Steam library folder on this PC that exists. */
function steamLibraries(roots) {
  const libraries = [];
  for (const root of roots) {
    if (!exists(root)) continue;
    libraries.push(root);
    // steamapps\ is the current location, config\ an older one.
    for (const vdf of [
      path.join(root, 'steamapps', 'libraryfolders.vdf'),
      path.join(root, 'config', 'libraryfolders.vdf'),
    ]) {
      try {
        libraries.push(...parseLibraryFolders(fs.readFileSync(vdf, 'utf8')));
      } catch {
        /* no such file */
      }
    }
  }
  return unique(libraries).filter(exists);
}

const isDotaFolder = (dir) => Boolean(dir) && exists(path.join(dir, 'game', 'dota'));

/**
 * The "dota 2 beta" folder, or null. A library whose app manifest lists
 * Dota wins over a leftover folder in another library.
 */
function findDota({ roots = steamRoots() } = {}) {
  const found = [];
  for (const library of steamLibraries(roots)) {
    const dir = path.join(library, 'steamapps', 'common', DOTA_FOLDER);
    if (!isDotaFolder(dir)) continue;
    const manifest = path.join(library, 'steamapps', `appmanifest_${DOTA_APP_ID}.acf`);
    if (exists(manifest)) return dir;
    found.push(dir);
  }
  return found[0] || null;
}

/**
 * A folder someone picked by hand -> the "dota 2 beta" folder, or null.
 * Accepts the folder itself, a parent (common, steamapps, the library) or
 * a folder inside it (game, game\dota, ...\gamestate_integration).
 */
function resolveDotaFolder(picked) {
  if (!picked) return null;
  const start = path.resolve(picked);

  for (const below of [
    '.',
    DOTA_FOLDER,
    path.join('common', DOTA_FOLDER),
    path.join('steamapps', 'common', DOTA_FOLDER),
  ]) {
    const dir = path.join(start, below);
    if (isDotaFolder(dir)) return dir;
  }

  let dir = start;
  for (let i = 0; i < 5; i++) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
    if (isDotaFolder(dir)) return dir;
  }
  return null;
}

/** The cfg as Dota needs it: LF-only, no BOM, pointing at `port`. */
function cfgText(source, port) {
  let text = String(source).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (port) text = text.replace(/http:\/\/127\.0\.0\.1:\d+\//, `http://127.0.0.1:${port}/`);
  if (!text.endsWith('\n')) text += '\n';
  return text;
}

/**
 * Writes the cfg into Dota's folder if it's missing or different.
 *
 *   source    the cfg's text (gsi/gamestate_integration_dotaplus_nw.cfg)
 *   port      port the app listens on, written into the "uri" line
 *   dotaPath  a "dota 2 beta" folder to use; otherwise it's searched for
 *
 * Returns { status, dotaPath, file, error }, status one of
 * installed | updated | current | not-found | failed. Never throws.
 */
function ensureGsiConfig({ source, port, dotaPath = null, roots } = {}) {
  let dota = null;
  try {
    dota = dotaPath && isDotaFolder(dotaPath) ? dotaPath : findDota(roots ? { roots } : undefined);
  } catch (err) {
    return { status: 'failed', dotaPath: null, file: null, error: err.message };
  }
  if (!dota) return { status: 'not-found', dotaPath: null, file: null, error: null };

  const dir = path.join(dota, 'game', 'dota', 'cfg', 'gamestate_integration');
  const file = path.join(dir, CFG_NAME);
  const wanted = cfgText(source, port);

  try {
    let current = null;
    try {
      current = fs.readFileSync(file, 'utf8');
    } catch {
      current = null;
    }
    if (current === wanted) return { status: 'current', dotaPath: dota, file, error: null };

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, wanted, 'utf8');
    return { status: current === null ? 'installed' : 'updated', dotaPath: dota, file, error: null };
  } catch (err) {
    return { status: 'failed', dotaPath: dota, file, error: err.message };
  }
}

module.exports = {
  CFG_NAME,
  ensureGsiConfig,
  findDota,
  resolveDotaFolder,
  parseLibraryFolders,
  steamRoots,
  cfgText,
};
