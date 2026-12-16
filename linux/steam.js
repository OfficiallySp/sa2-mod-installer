'use strict';

// Steam discovery for Linux (desktop distros and Steam Deck / SteamOS).
//
// Finds every Steam installation (native, Flatpak, Snap, Debian package),
// every Steam library they know about (including secondary drives and SD
// cards listed in libraryfolders.vdf), the Sonic Adventure 2 install
// directory, and the Proton prefix (compatdata) that Steam created for it.
//
// Everything here is pure Node (no Electron) so it can be unit tested with
// `node --test`. System locations can be redirected with `opts.sysRoot` and
// the user's home with `opts.homeDir`.

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { parseVdf, getKeyCI } = require('./vdf');

const SA2_APP_ID = '213610';
const DEFAULT_INSTALL_DIR = 'Sonic Adventure 2';
const DEFAULT_GAME_EXECUTABLES = ['sonic2app.exe', 'Sonic Adventure 2.exe'];
const STEAM_FLATPAK_ID = 'com.valvesoftware.Steam';

function resolveOptions(opts = {}) {
  const env = opts.env || process.env;
  return {
    env,
    homeDir: opts.homeDir || env.HOME || os.homedir(),
    sysRoot: opts.sysRoot || '/',
    appId: String(opts.appId || SA2_APP_ID),
    gameExecutables: opts.gameExecutables || DEFAULT_GAME_EXECUTABLES,
    scanRemovableMedia: opts.scanRemovableMedia !== false
  };
}

// Map an absolute system path (e.g. /run/media) into opts.sysRoot for tests.
function sysPath(o, p) {
  return o.sysRoot === '/' ? p : path.join(o.sysRoot, p);
}

function isPathInside(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function isDirectory(p) {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function realpathOrNull(p) {
  try {
    return await fsp.realpath(p);
  } catch {
    return null;
  }
}

// Linux filesystems are case-sensitive but Steam, Windows games and users are
// not always consistent (SteamApps vs steamapps). Return the child path
// matching `name` case-insensitively, spelled the way it is on disk and
// preferring an exact match.
//
// The directory listing is consulted first: on case-insensitive filesystems
// (macOS APFS/HFS+ defaults, NTFS, exFAT/vfat SD cards mounted on Linux)
// `access('<dir>/steamapps')` succeeds for a folder named "SteamApps", and
// returning the requested spelling would produce paths that differ from the
// real ones (breaking comparisons, Flatpak permission checks and display).
async function findChildCI(dir, name) {
  if (!dir || typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/\0]/.test(name)) return null;
  let entries = null;
  try {
    entries = await fsp.readdir(dir);
  } catch {
    entries = null;
  }
  if (entries) {
    if (entries.includes(name)) return path.join(dir, name);
    const lower = name.toLowerCase();
    const match = entries.find((e) => e.toLowerCase() === lower);
    return match ? path.join(dir, match) : null;
  }
  // Directory is searchable but not listable (mode --x): only an exact
  // lookup is possible.
  const exact = path.join(dir, name);
  try {
    await fsp.access(exact);
    return exact;
  } catch {
    return null;
  }
}

async function readTextOrNull(p) {
  try {
    return await fsp.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Steam roots
// ---------------------------------------------------------------------------

function steamRootCandidates(opts) {
  const o = resolveOptions(opts);
  const h = o.homeDir;
  const flatpakBase = path.join(h, '.var', 'app', STEAM_FLATPAK_ID);
  const list = [];
  if (o.env.STEAM_DIR) list.push(o.env.STEAM_DIR);
  list.push(
    path.join(h, '.steam', 'root'),
    path.join(h, '.steam', 'steam'),
    path.join(o.env.XDG_DATA_HOME || path.join(h, '.local', 'share'), 'Steam'),
    path.join(h, '.local', 'share', 'Steam'),
    path.join(h, '.steam', 'debian-installation'),
    path.join(flatpakBase, '.local', 'share', 'Steam'),
    path.join(flatpakBase, 'data', 'Steam'),
    path.join(h, 'snap', 'steam', 'common', '.local', 'share', 'Steam'),
    path.join(h, 'snap', 'steam', 'common', '.steam', 'steam'),
    path.join(h, '.snap', 'data', 'steam', 'common', '.local', 'share', 'Steam')
  );
  return [...new Set(list)];
}

function classifySteamFlavor(p, opts) {
  const o = resolveOptions(opts);
  const h = o.homeDir;
  if (isPathInside(p, path.join(h, '.var', 'app', STEAM_FLATPAK_ID))) return 'flatpak';
  if (isPathInside(p, path.join(h, 'snap', 'steam')) || isPathInside(p, path.join(h, '.snap', 'data', 'steam'))) return 'snap';
  return 'native';
}

// Returns [{ path, realPath, flavor }] for every Steam installation found,
// de-duplicated by real path (~/.steam/steam is usually a symlink).
async function findSteamRoots(opts) {
  const o = resolveOptions(opts);
  const roots = [];
  const seen = new Set();
  for (const candidate of steamRootCandidates(o)) {
    const real = await realpathOrNull(candidate);
    if (!real || seen.has(real)) continue;
    if (!(await findChildCI(real, 'steamapps'))) continue;
    seen.add(real);
    roots.push({ path: candidate, realPath: real, flavor: classifySteamFlavor(real, o) });
  }
  return roots;
}

// ---------------------------------------------------------------------------
// Libraries
// ---------------------------------------------------------------------------

// Extract library entries from a parsed libraryfolders.vdf. Handles the
// current format ("0" { "path" "..." "apps" { "213610" "..." } }) and the
// legacy one ("1" "/path/to/library").
function librariesFromVdf(parsed) {
  const lf = getKeyCI(parsed, 'libraryfolders');
  if (!lf || typeof lf !== 'object') return [];
  const out = [];
  for (const [key, value] of Object.entries(lf)) {
    if (!/^\d+$/.test(key)) continue;
    if (typeof value === 'string') {
      out.push({ path: value, apps: [] });
    } else if (value && typeof value === 'object') {
      const p = getKeyCI(value, 'path');
      if (typeof p !== 'string' || !p) continue;
      const apps = getKeyCI(value, 'apps');
      out.push({
        path: p,
        label: getKeyCI(value, 'label') || '',
        apps: apps && typeof apps === 'object' ? Object.keys(apps) : []
      });
    }
  }
  return out;
}

async function readLibraryFolders(steamRoot) {
  const files = [];
  const steamapps = await findChildCI(steamRoot, 'steamapps');
  if (steamapps) files.push(path.join(steamapps, 'libraryfolders.vdf'));
  files.push(path.join(steamRoot, 'config', 'libraryfolders.vdf'));

  const out = [];
  for (const file of files) {
    const text = await readTextOrNull(file);
    if (text) out.push(...librariesFromVdf(parseVdf(text)));
  }
  return out;
}

// Best-effort scan of removable media for Steam libraries in case Steam's
// own config is unavailable (e.g. SD card formatted by Steam on another
// device). Only looks a couple of levels deep and never under /mnt, which
// can hold slow network mounts.
async function scanRemovableMediaLibraries(opts) {
  const o = resolveOptions(opts);
  const bases = ['/run/media', '/media'].map((p) => sysPath(o, p));
  const mounts = [];
  for (const base of bases) {
    let level1;
    try {
      level1 = await fsp.readdir(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d1 of level1) {
      if (!d1.isDirectory() && !d1.isSymbolicLink()) continue;
      const p1 = path.join(base, d1.name);
      mounts.push(p1);
      // /run/media/<user>/<label>
      let level2;
      try {
        level2 = await fsp.readdir(p1, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d2 of level2) {
        if (d2.isDirectory() || d2.isSymbolicLink()) mounts.push(path.join(p1, d2.name));
      }
    }
  }

  const libs = [];
  for (const mount of mounts) {
    if (await findChildCI(mount, 'steamapps')) libs.push(mount);
    const nested = await findChildCI(mount, 'SteamLibrary');
    if (nested && (await findChildCI(nested, 'steamapps'))) libs.push(nested);
  }
  return libs;
}

// Returns [{ path, realPath, root, flavor, apps, label, source }] for every
// mounted Steam library, de-duplicated by real path. `missing` lists library
// paths from Steam's config that are not currently mounted.
async function getSteamLibraries(opts) {
  const o = resolveOptions(opts);
  const roots = await findSteamRoots(o);
  const libraries = [];
  const missing = [];
  const byReal = new Map();

  const add = async (libPath, extra) => {
    if (typeof libPath !== 'string' || !path.isAbsolute(libPath)) return;
    const real = await realpathOrNull(libPath);
    if (!real || !(await isDirectory(real))) {
      if (!missing.includes(libPath)) missing.push(libPath);
      return;
    }
    const existing = byReal.get(real);
    if (existing) {
      for (const app of extra.apps || []) if (!existing.apps.includes(app)) existing.apps.push(app);
      if (!existing.label && extra.label) existing.label = extra.label;
      return;
    }
    const lib = {
      path: libPath,
      realPath: real,
      root: extra.root || null,
      flavor: extra.flavor || 'unknown',
      apps: [...(extra.apps || [])],
      label: extra.label || '',
      source: extra.source
    };
    byReal.set(real, lib);
    libraries.push(lib);
  };

  for (const root of roots) {
    const entries = await readLibraryFolders(root.realPath);
    // The Steam root is always a library, even if libraryfolders.vdf is missing.
    const rootEntry = entries.find((e) => path.resolve(e.path) === root.realPath || path.resolve(e.path) === path.resolve(root.path));
    await add(root.realPath, { root: root.realPath, flavor: root.flavor, apps: rootEntry ? rootEntry.apps : [], source: 'steam-root' });
    for (const entry of entries) {
      await add(entry.path, { root: root.realPath, flavor: root.flavor, apps: entry.apps, label: entry.label, source: 'libraryfolders' });
    }
  }

  if (o.scanRemovableMedia) {
    for (const lib of await scanRemovableMediaLibraries(o)) {
      await add(lib, { source: 'removable-media' });
    }
  }

  // Filter out 'missing' entries that turned out to be the same library.
  return { roots, libraries, missing: missing.filter((m) => !libraries.some((l) => l.path === m)) };
}

// ---------------------------------------------------------------------------
// Game + prefix
// ---------------------------------------------------------------------------

async function readAppManifest(libraryPath, appId = SA2_APP_ID) {
  const steamapps = await findChildCI(libraryPath, 'steamapps');
  if (!steamapps) return null;
  const text = await readTextOrNull(path.join(steamapps, `appmanifest_${appId}.acf`));
  if (!text) return null;
  const state = getKeyCI(parseVdf(text), 'AppState');
  if (!state || typeof state !== 'object') return null;
  return {
    appId: String(getKeyCI(state, 'appid') || appId),
    name: getKeyCI(state, 'name') || '',
    installdir: getKeyCI(state, 'installdir') || '',
    stateFlags: Number(getKeyCI(state, 'StateFlags')) || 0
  };
}

// Case-insensitive check for the game executable. Windows behaviour (exact
// match) is untouched; this is only used on Linux.
async function isValidGameDir(dir, gameExecutables = DEFAULT_GAME_EXECUTABLES) {
  if (!dir || typeof dir !== 'string') return false;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  const names = new Set(gameExecutables.map((exe) => exe.toLowerCase()));
  for (const entry of entries) {
    if (!names.has(entry.name.toLowerCase())) continue;
    if (entry.isFile()) return true;
    if (entry.isSymbolicLink()) {
      const target = await fsp.stat(path.join(dir, entry.name)).catch(() => null);
      if (target && target.isFile()) return true;
    }
  }
  return false;
}

async function findGameInLibrary(libraryPath, opts) {
  const o = resolveOptions(opts);
  const steamapps = await findChildCI(libraryPath, 'steamapps');
  if (!steamapps) return null;
  const common = await findChildCI(steamapps, 'common');
  if (!common) return null;

  const manifest = await readAppManifest(libraryPath, o.appId);
  const names = [];
  if (manifest && manifest.installdir) names.push(manifest.installdir);
  if (!names.includes(DEFAULT_INSTALL_DIR)) names.push(DEFAULT_INSTALL_DIR);

  for (const name of names) {
    const dir = await findChildCI(common, name);
    if (dir && (await isValidGameDir(dir, o.gameExecutables))) {
      return { path: dir, manifest };
    }
  }
  return null;
}

// If a path looks like <library>/steamapps/common/<game>, return <library>.
function libraryFromGamePath(gamePath) {
  if (!gamePath) return null;
  const parts = path.resolve(gamePath).split(path.sep);
  for (let i = parts.length - 3; i >= 0; i--) {
    if (parts[i].toLowerCase() === 'steamapps' && parts[i + 1] && parts[i + 1].toLowerCase() === 'common') {
      return parts.slice(0, i).join(path.sep) || path.sep;
    }
  }
  return null;
}

async function findCompatData(opts, { gameLibrary, libraries = [], roots = [] } = {}) {
  const o = resolveOptions(opts);
  const order = [];
  const push = (p) => {
    if (p && !order.includes(p)) order.push(p);
  };
  push(gameLibrary);
  libraries.forEach((l) => push(l.realPath || l.path));
  roots.forEach((r) => push(r.realPath || r.path));

  for (const lib of order) {
    const steamapps = await findChildCI(lib, 'steamapps');
    if (!steamapps) continue;
    const compatDataPath = path.join(steamapps, 'compatdata', o.appId);
    const prefixPath = path.join(compatDataPath, 'pfx');
    if (await isDirectory(path.join(prefixPath, 'drive_c'))) {
      return { compatDataPath, prefixPath, exists: true, library: lib };
    }
  }

  // Not created yet: Steam will create it in the game's library on first launch.
  const base = gameLibrary || order[0] || null;
  if (!base) return { compatDataPath: null, prefixPath: null, exists: false, library: null };
  const steamapps = (await findChildCI(base, 'steamapps')) || path.join(base, 'steamapps');
  const compatDataPath = path.join(steamapps, 'compatdata', o.appId);
  return { compatDataPath, prefixPath: path.join(compatDataPath, 'pfx'), exists: false, library: base };
}

// Full Steam detection. Returns
// { found, path, method, steam: {...}, candidates: [...] }.
async function detectSteamGame(opts) {
  const o = resolveOptions(opts);
  const { roots, libraries, missing } = await getSteamLibraries(o);

  // Libraries that Steam says contain the app first.
  const ordered = [
    ...libraries.filter((l) => l.apps.includes(o.appId)),
    ...libraries.filter((l) => !l.apps.includes(o.appId))
  ];

  const candidates = [];
  for (const lib of ordered) {
    const game = await findGameInLibrary(lib.realPath, o);
    if (game) candidates.push({ path: game.path, library: lib, manifest: game.manifest });
  }

  const summary = {
    roots: roots.map((r) => ({ path: r.path, realPath: r.realPath, flavor: r.flavor })),
    libraries: libraries.map((l) => ({ path: l.realPath, flavor: l.flavor, label: l.label, source: l.source, hasApp: l.apps.includes(o.appId) })),
    unmountedLibraries: missing
  };

  if (candidates.length === 0) {
    return { found: false, path: null, method: null, steam: summary, candidates: [] };
  }

  const best = candidates[0];
  const compat = await findCompatData(o, { gameLibrary: best.library.realPath, libraries, roots });
  return {
    found: true,
    path: best.path,
    method: 'steam',
    steam: {
      ...summary,
      flavor: best.library.flavor,
      root: best.library.root,
      library: best.library.realPath,
      compatDataPath: compat.compatDataPath,
      prefixPath: compat.prefixPath,
      prefixExists: compat.exists
    },
    candidates: candidates.map((c) => ({ path: c.path, library: c.library.realPath, flavor: c.library.flavor }))
  };
}

// Accept a folder picked by the user and return the actual game directory:
// the folder itself, or SA2 inside a Steam library / steamapps / common
// folder the user picked by mistake. Returns null if nothing valid is found.
async function resolveGameDirFromSelection(selected, opts) {
  const o = resolveOptions(opts);
  if (!selected || typeof selected !== 'string') return null;
  if (await isValidGameDir(selected, o.gameExecutables)) return selected;

  const chains = [
    ['steamapps', 'common', DEFAULT_INSTALL_DIR],
    ['common', DEFAULT_INSTALL_DIR],
    [DEFAULT_INSTALL_DIR],
    ['SteamLibrary', 'steamapps', 'common', DEFAULT_INSTALL_DIR]
  ];
  for (const chain of chains) {
    let dir = selected;
    for (const part of chain) {
      dir = dir && (await findChildCI(dir, part));
    }
    if (dir && (await isValidGameDir(dir, o.gameExecutables))) return dir;
  }
  return null;
}

// Context needed to operate on a game directory chosen by detection or by
// hand: its library, all libraries, and where its Proton prefix lives.
async function getGameContext(gamePath, opts) {
  const o = resolveOptions(opts);
  const { roots, libraries, missing } = await getSteamLibraries(o);
  let gameLibrary = libraryFromGamePath(gamePath);
  if (gameLibrary) gameLibrary = (await realpathOrNull(gameLibrary)) || gameLibrary;
  const lib = gameLibrary ? libraries.find((l) => l.realPath === gameLibrary) : null;
  const compat = await findCompatData(o, { gameLibrary, libraries, roots });
  return {
    gamePath,
    libraryPath: gameLibrary,
    flavor: lib ? lib.flavor : roots[0] ? roots[0].flavor : null,
    roots,
    libraries,
    unmountedLibraries: missing,
    compat
  };
}

// ---------------------------------------------------------------------------
// System helpers
// ---------------------------------------------------------------------------

async function isSteamDeck(opts) {
  const o = resolveOptions(opts);
  const osRelease = await readTextOrNull(sysPath(o, '/etc/os-release'));
  if (osRelease && (/^ID="?steamos"?$/m.test(osRelease) || /^VARIANT_ID="?steamdeck"?$/m.test(osRelease))) return true;
  const vendor = ((await readTextOrNull(sysPath(o, '/sys/devices/virtual/dmi/id/board_vendor'))) || '').trim();
  const product = ((await readTextOrNull(sysPath(o, '/sys/devices/virtual/dmi/id/product_name'))) || '').trim();
  return vendor === 'Valve' && /^(Jupiter|Galileo)$/.test(product);
}

// True when a process whose command line mentions one of `names` is running
// (e.g. sonic2app.exe under Wine). Reads /proc directly; returns false where
// /proc is unavailable.
async function isProcessRunning(names, opts) {
  const o = resolveOptions(opts);
  const procDir = sysPath(o, '/proc');
  let entries;
  try {
    entries = await fsp.readdir(procDir);
  } catch {
    return false;
  }
  const needles = names.map((n) => n.toLowerCase());
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let cmdline;
    try {
      cmdline = await fsp.readFile(path.join(procDir, entry, 'cmdline'), 'utf8');
    } catch {
      continue;
    }
    const lower = cmdline.replace(/\0/g, ' ').toLowerCase();
    if (needles.some((n) => lower.includes(n))) return true;
  }
  return false;
}

module.exports = {
  SA2_APP_ID,
  DEFAULT_INSTALL_DIR,
  DEFAULT_GAME_EXECUTABLES,
  STEAM_FLATPAK_ID,
  resolveOptions,
  sysPath,
  isPathInside,
  findChildCI,
  steamRootCandidates,
  classifySteamFlavor,
  findSteamRoots,
  librariesFromVdf,
  readLibraryFolders,
  scanRemovableMediaLibraries,
  getSteamLibraries,
  readAppManifest,
  isValidGameDir,
  findGameInLibrary,
  libraryFromGamePath,
  findCompatData,
  detectSteamGame,
  resolveGameDirFromSelection,
  getGameContext,
  isSteamDeck,
  isProcessRunning
};
