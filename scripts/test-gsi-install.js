'use strict';

/**
 * Tests for gsi-install.js against a fake Steam install in a temp folder:
 * finding Dota across libraries, writing the cfg LF-only and BOM-free, and
 * leaving an identical one alone.
 *
 *   npm run test:gsi
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ensureGsiConfig,
  findDota,
  resolveDotaFolder,
  parseLibraryFolders,
  steamRoots,
  cfgText,
  CFG_NAME,
} = require('../gsi-install');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'gsi', CFG_NAME), 'utf8');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsi-install-test-'));
let counter = 0;

/** A fresh fake PC: a Steam folder plus optional extra libraries. */
function fakeSteam({ dotaIn = 'steam', manifestIn = dotaIn, extraLibraries = ['D-lib'] } = {}) {
  const base = path.join(tmp, `pc${++counter}`);
  const steam = path.join(base, 'Steam');
  const libs = { steam };
  for (const name of extraLibraries) libs[name] = path.join(base, name);

  for (const lib of Object.values(libs)) fs.mkdirSync(path.join(lib, 'steamapps', 'common'), { recursive: true });

  const vdfPaths = Object.values(libs)
    .map((p, i) => `\t"${i}"\n\t{\n\t\t"path"\t\t"${p.replace(/\\/g, '\\\\')}"\n\t}`)
    .join('\n');
  fs.writeFileSync(path.join(steam, 'steamapps', 'libraryfolders.vdf'), `"libraryfolders"\n{\n${vdfPaths}\n}\n`);

  const dotaDirs = [].concat(dotaIn || []);
  for (const name of dotaDirs) {
    fs.mkdirSync(path.join(libs[name], 'steamapps', 'common', 'dota 2 beta', 'game', 'dota', 'cfg'), {
      recursive: true,
    });
  }
  if (manifestIn) fs.writeFileSync(path.join(libs[manifestIn], 'steamapps', 'appmanifest_570.acf'), '"AppState"{}');

  const dota = (name) => path.join(libs[name], 'steamapps', 'common', 'dota 2 beta');
  return { base, steam, libs, dota, roots: [steam] };
}

const cfgPath = (dota) => path.join(dota, 'game', 'dota', 'cfg', 'gamestate_integration', CFG_NAME);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/* ---------------------------------------------------------------- parsing */

test('libraryfolders.vdf paths are unescaped', () => {
  const text = '"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"\n\t\t"label"\t\t""\n\t}\n\t"1"\n\t{\n\t\t"path"\t\t"D:\\\\SteamLibrary"\n\t}\n}\n';
  assert.deepEqual(parseLibraryFolders(text), ['C:\\Program Files (x86)\\Steam', 'D:\\SteamLibrary']);
});

test('Steam roots: registry first, defaults after, no duplicates', () => {
  const roots = steamRoots({
    registry: () => ['c:/program files (x86)/steam'],
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files' },
  });
  assert.equal(roots.length, 2);
  assert.equal(roots[0].toLowerCase(), path.normalize('c:/program files (x86)/steam').toLowerCase());
  assert.equal(roots[1], path.join('C:\\Program Files', 'Steam'));
});

/* ---------------------------------------------------------------- finding */

test('finds Dota in the Steam folder', () => {
  const pc = fakeSteam({ dotaIn: 'steam' });
  assert.equal(findDota({ roots: pc.roots }), pc.dota('steam'));
});

test('finds Dota in another library listed in libraryfolders.vdf', () => {
  const pc = fakeSteam({ dotaIn: 'D-lib' });
  assert.equal(findDota({ roots: pc.roots }), pc.dota('D-lib'));
});

test('a library with the app manifest wins over a leftover folder', () => {
  const pc = fakeSteam({ dotaIn: ['steam', 'D-lib'], manifestIn: 'D-lib' });
  assert.equal(findDota({ roots: pc.roots }), pc.dota('D-lib'));
});

test('no Dota anywhere -> null', () => {
  const pc = fakeSteam({ dotaIn: null, manifestIn: null });
  assert.equal(findDota({ roots: pc.roots }), null);
});

test('a missing Steam folder is skipped', () => {
  const pc = fakeSteam({ dotaIn: 'steam' });
  assert.equal(findDota({ roots: [path.join(pc.base, 'nope'), pc.steam] }), pc.dota('steam'));
});

test('a hand-picked folder resolves from above, at, or inside "dota 2 beta"', () => {
  const pc = fakeSteam({ dotaIn: 'D-lib' });
  const dota = pc.dota('D-lib');
  assert.equal(resolveDotaFolder(dota), dota);
  assert.equal(resolveDotaFolder(pc.libs['D-lib']), dota);
  assert.equal(resolveDotaFolder(path.join(pc.libs['D-lib'], 'steamapps')), dota);
  assert.equal(resolveDotaFolder(path.join(pc.libs['D-lib'], 'steamapps', 'common')), dota);
  assert.equal(resolveDotaFolder(path.join(dota, 'game', 'dota', 'cfg')), dota);
  assert.equal(resolveDotaFolder(pc.base), null);
  assert.equal(resolveDotaFolder(''), null);
});

/* --------------------------------------------------------------- the file */

test('cfg text: LF only, no BOM, port replaced, trailing newline', () => {
  const text = cfgText(`\uFEFF"x"\r\n{\r\n  "uri" "http://127.0.0.1:31234/"\r\n}`, 31300);
  assert.ok(!text.includes('\r'));
  assert.ok(!text.startsWith('\uFEFF'));
  assert.ok(text.includes('"http://127.0.0.1:31300/"'));
  assert.ok(text.endsWith('}\n'));
});

test('shipped cfg asks for the data the overlay needs', () => {
  for (const key of ['provider', 'map', 'player', 'hero', 'items', 'couriers']) {
    assert.match(SOURCE, new RegExp(`"${key}"\\s+"1"`), key);
  }
  assert.match(SOURCE, /"uri"\s+"http:\/\/127\.0\.0\.1:31234\/"/);
});

test('installs when missing, then reports current', () => {
  const pc = fakeSteam({ dotaIn: 'D-lib' });
  const first = ensureGsiConfig({ source: SOURCE, port: 31234, roots: pc.roots });
  assert.equal(first.status, 'installed');
  assert.equal(first.dotaPath, pc.dota('D-lib'));
  assert.equal(first.file, cfgPath(pc.dota('D-lib')));

  const bytes = fs.readFileSync(first.file);
  assert.ok(!bytes.includes(13), 'no CR bytes');
  assert.notEqual(bytes[0], 0xef, 'no BOM');

  const before = fs.statSync(first.file).mtimeMs;
  const second = ensureGsiConfig({ source: SOURCE, port: 31234, roots: pc.roots });
  assert.equal(second.status, 'current');
  assert.equal(fs.statSync(first.file).mtimeMs, before, 'not rewritten');
});

test('a CRLF-damaged or old cfg is rewritten', () => {
  const pc = fakeSteam({ dotaIn: 'steam' });
  const file = cfgPath(pc.dota('steam'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SOURCE.replace(/\n/g, '\r\n'));
  assert.equal(ensureGsiConfig({ source: SOURCE, port: 31234, roots: pc.roots }).status, 'updated');
  assert.equal(fs.readFileSync(file, 'utf8'), cfgText(SOURCE, 31234));
});

test('a different port rewrites the uri', () => {
  const pc = fakeSteam({ dotaIn: 'steam' });
  ensureGsiConfig({ source: SOURCE, port: 31234, roots: pc.roots });
  const result = ensureGsiConfig({ source: SOURCE, port: 31300, roots: pc.roots });
  assert.equal(result.status, 'updated');
  assert.match(fs.readFileSync(result.file, 'utf8'), /127\.0\.0\.1:31300\//);
});

test('a saved dotaPath is used without searching', () => {
  const pc = fakeSteam({ dotaIn: 'D-lib' });
  const result = ensureGsiConfig({ source: SOURCE, port: 31234, dotaPath: pc.dota('D-lib'), roots: [] });
  assert.equal(result.status, 'installed');
});

test('a stale saved dotaPath falls back to searching', () => {
  const pc = fakeSteam({ dotaIn: 'steam' });
  const result = ensureGsiConfig({
    source: SOURCE,
    port: 31234,
    dotaPath: path.join(pc.base, 'moved-away'),
    roots: pc.roots,
  });
  assert.equal(result.status, 'installed');
  assert.equal(result.dotaPath, pc.dota('steam'));
});

test('no Dota -> not-found, nothing written', () => {
  const pc = fakeSteam({ dotaIn: null, manifestIn: null });
  const result = ensureGsiConfig({ source: SOURCE, port: 31234, roots: pc.roots });
  assert.equal(result.status, 'not-found');
  assert.equal(result.file, null);
});

test('an unwritable folder -> failed with a message, no throw', () => {
  const pc = fakeSteam({ dotaIn: 'steam' });
  // A file where the gamestate_integration folder should be.
  const dir = path.dirname(cfgPath(pc.dota('steam')));
  fs.writeFileSync(dir, 'not a folder');
  const result = ensureGsiConfig({ source: SOURCE, port: 31234, roots: pc.roots });
  assert.equal(result.status, 'failed');
  assert.ok(result.error);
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
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
