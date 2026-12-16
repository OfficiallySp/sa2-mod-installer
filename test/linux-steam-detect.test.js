'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const steam = require('../linux/steam');
const fx = require('./helpers/linux-fixtures');

function setup(t) {
  const root = fx.makeTempRoot();
  t.after(() => fx.removeTempRoot(root));
  const home = path.join(root, 'home', 'deck');
  const sys = path.join(root, 'sys');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(sys, { recursive: true });
  const opts = { homeDir: home, sysRoot: sys, env: { HOME: home, PATH: '' } };
  return { root, home, sys, opts };
}

test('linux steam detect: finds SA2 on a Steam Deck SD card library listed in libraryfolders.vdf', async (t) => {
  const { home, sys, opts } = setup(t);
  const steamRoot = path.join(home, '.local', 'share', 'Steam');
  const sdCard = path.join(sys, 'run', 'media', 'mmcblk0p1');
  fx.makeSteamRoot(steamRoot, [{ path: sdCard, apps: ['213610'] }]);
  const gameDir = fx.installGame(sdCard, { prefix: true });
  // ~/.steam/steam -> ~/.local/share/Steam symlink, as on SteamOS
  fs.mkdirSync(path.join(home, '.steam'), { recursive: true });
  fs.symlinkSync(steamRoot, path.join(home, '.steam', 'steam'));

  const result = await steam.detectSteamGame(opts);
  assert.equal(result.found, true);
  assert.equal(result.path, gameDir);
  assert.equal(result.method, 'steam');
  assert.equal(result.steam.flavor, 'native');
  assert.equal(result.steam.library, sdCard);
  assert.equal(result.steam.prefixExists, true);
  assert.equal(result.steam.prefixPath, path.join(sdCard, 'steamapps', 'compatdata', '213610', 'pfx'));
  // The symlinked root is de-duplicated.
  assert.equal(result.steam.roots.length, 1);
});

test('linux steam detect: finds SA2 in a Flatpak Steam install', async (t) => {
  const { home, opts } = setup(t);
  const steamRoot = path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam');
  fx.makeSteamRoot(steamRoot, [], { rootApps: ['213610'] });
  const gameDir = fx.installGame(steamRoot);

  const result = await steam.detectSteamGame(opts);
  assert.equal(result.found, true);
  assert.equal(result.path, gameDir);
  assert.equal(result.steam.flavor, 'flatpak');
  assert.equal(result.steam.prefixExists, false);
  assert.equal(result.steam.prefixPath, path.join(steamRoot, 'steamapps', 'compatdata', '213610', 'pfx'));
});

test('linux steam detect: finds SA2 in a Snap Steam install', async (t) => {
  const { home, opts } = setup(t);
  const steamRoot = path.join(home, 'snap', 'steam', 'common', '.local', 'share', 'Steam');
  fx.makeSteamRoot(steamRoot);
  fx.installGame(steamRoot);
  const result = await steam.detectSteamGame(opts);
  assert.equal(result.found, true);
  assert.equal(result.steam.flavor, 'snap');
});

test('linux steam detect: secondary library from the legacy vdf format and a custom installdir', async (t) => {
  const { root, home, opts } = setup(t);
  const steamRoot = path.join(home, '.steam', 'debian-installation');
  fs.mkdirSync(path.join(steamRoot, 'steamapps'), { recursive: true });
  const lib = path.join(root, 'games', 'SteamLibrary');
  fx.write(path.join(steamRoot, 'steamapps', 'libraryfolders.vdf'), `"LibraryFolders"\n{\n\t"TimeNextStatsReport"\t"1"\n\t"1"\t"${lib}"\n}\n`);
  const gameDir = fx.installGame(lib, { installdir: 'SA2 Custom' });

  const result = await steam.detectSteamGame(opts);
  assert.equal(result.found, true);
  assert.equal(result.path, gameDir);
  assert.equal(result.steam.library, lib);
});

test('linux steam detect: matches steamapps and the game executable case-insensitively', async (t) => {
  const { home, opts } = setup(t);
  const steamRoot = path.join(home, '.local', 'share', 'Steam');
  fs.mkdirSync(path.join(steamRoot, 'SteamApps', 'common', 'Sonic Adventure 2'), { recursive: true });
  fx.write(path.join(steamRoot, 'SteamApps', 'common', 'Sonic Adventure 2', 'Sonic2App.EXE'), 'MZ');

  const result = await steam.detectSteamGame(opts);
  assert.equal(result.found, true);
  assert.equal(result.path, path.join(steamRoot, 'SteamApps', 'common', 'Sonic Adventure 2'));
});

test('linux steam detect: prefers the library Steam says owns the app and lists other copies', async (t) => {
  const { root, home, opts } = setup(t);
  const steamRoot = path.join(home, '.local', 'share', 'Steam');
  const lib2 = path.join(root, 'ssd', 'SteamLibrary');
  fx.makeSteamRoot(steamRoot, [{ path: lib2, apps: ['213610'] }]);
  fx.installGame(steamRoot); // stale copy, not registered
  const owned = fx.installGame(lib2);

  const result = await steam.detectSteamGame(opts);
  assert.equal(result.path, owned);
  assert.equal(result.candidates.length, 2);
});

test('linux steam detect: reports unmounted libraries when the game is not found', async (t) => {
  const { home, sys, opts } = setup(t);
  const steamRoot = path.join(home, '.local', 'share', 'Steam');
  const sdCard = path.join(sys, 'run', 'media', 'deck', 'SDCARD');
  fx.makeSteamRoot(steamRoot, [{ path: sdCard, apps: ['213610'] }]);

  const result = await steam.detectSteamGame(opts);
  assert.equal(result.found, false);
  assert.deepEqual(result.steam.unmountedLibraries, [sdCard]);
});

test('linux steam detect: scans removable media when Steam config does not list the library', async (t) => {
  const { sys, opts } = setup(t);
  const media = path.join(sys, 'run', 'media', 'deck', 'Games');
  const gameDir = fx.installGame(path.join(media, 'SteamLibrary'));
  const result = await steam.detectSteamGame(opts);
  assert.equal(result.found, true);
  assert.equal(result.path, gameDir);

  const noScan = await steam.detectSteamGame({ ...opts, scanRemovableMedia: false });
  assert.equal(noScan.found, false);
});

test('linux steam detect: STEAM_DIR override is honoured', async (t) => {
  const { root, opts } = setup(t);
  const custom = path.join(root, 'opt', 'steam');
  fx.makeSteamRoot(custom);
  fx.installGame(custom);
  const result = await steam.detectSteamGame({ ...opts, env: { ...opts.env, STEAM_DIR: custom } });
  assert.equal(result.found, true);
});

test('linux steam detect: no Steam at all returns not found', async (t) => {
  const { opts } = setup(t);
  const result = await steam.detectSteamGame(opts);
  assert.equal(result.found, false);
  assert.deepEqual(result.candidates, []);
});

test('linux steam detect: resolveGameDirFromSelection accepts library, steamapps and common folders', async (t) => {
  const { root } = setup(t);
  const lib = path.join(root, 'lib');
  const gameDir = fx.installGame(lib);
  assert.equal(await steam.resolveGameDirFromSelection(gameDir), gameDir);
  assert.equal(await steam.resolveGameDirFromSelection(lib), gameDir);
  assert.equal(await steam.resolveGameDirFromSelection(path.join(lib, 'steamapps')), gameDir);
  assert.equal(await steam.resolveGameDirFromSelection(path.join(lib, 'steamapps', 'common')), gameDir);
  assert.equal(await steam.resolveGameDirFromSelection(root), null);
  assert.equal(await steam.resolveGameDirFromSelection(''), null);
});

test('linux steam detect: libraryFromGamePath extracts the Steam library', () => {
  assert.equal(steam.libraryFromGamePath('/run/media/mmcblk0p1/steamapps/common/Sonic Adventure 2'), '/run/media/mmcblk0p1');
  assert.equal(steam.libraryFromGamePath('/home/u/.local/share/Steam/SteamApps/common/Sonic Adventure 2'), '/home/u/.local/share/Steam');
  assert.equal(steam.libraryFromGamePath('/opt/games/sa2'), null);
});

test('linux steam detect: getGameContext finds the prefix for a manually chosen folder', async (t) => {
  const { root, opts } = setup(t);
  const lib = path.join(root, 'manual');
  const gameDir = fx.installGame(lib, { prefix: true });
  const ctx = await steam.getGameContext(gameDir, opts);
  assert.equal(ctx.libraryPath, lib);
  assert.equal(ctx.compat.exists, true);
  assert.equal(ctx.compat.prefixPath, path.join(lib, 'steamapps', 'compatdata', '213610', 'pfx'));
});

test('linux steam detect: isValidGameDir rejects files and folders without the executable', async (t) => {
  const { root } = setup(t);
  const dir = path.join(root, 'notgame');
  fx.write(path.join(dir, 'readme.txt'), 'x');
  assert.equal(await steam.isValidGameDir(dir), false);
  assert.equal(await steam.isValidGameDir(path.join(dir, 'readme.txt')), false);
  assert.equal(await steam.isValidGameDir(path.join(root, 'missing')), false);
  fx.write(path.join(dir, 'Sonic Adventure 2.exe'), 'MZ');
  assert.equal(await steam.isValidGameDir(dir), true);
});

test('linux steam detect: isSteamDeck reads os-release and DMI', async (t) => {
  const { sys, opts } = setup(t);
  assert.equal(await steam.isSteamDeck(opts), false);
  fx.write(path.join(sys, 'etc', 'os-release'), 'NAME="SteamOS"\nID=steamos\nVARIANT_ID=steamdeck\n');
  assert.equal(await steam.isSteamDeck(opts), true);
  fs.rmSync(path.join(sys, 'etc', 'os-release'));
  fx.write(path.join(sys, 'sys', 'devices', 'virtual', 'dmi', 'id', 'board_vendor'), 'Valve\n');
  fx.write(path.join(sys, 'sys', 'devices', 'virtual', 'dmi', 'id', 'product_name'), 'Galileo\n');
  assert.equal(await steam.isSteamDeck(opts), true);
});

test('linux steam detect: isProcessRunning scans /proc command lines', async (t) => {
  const { sys, opts } = setup(t);
  fx.write(path.join(sys, 'proc', '123', 'cmdline'), 'Z:\\home\\deck\\sa2\\Sonic2App.exe\0-arg\0');
  fx.write(path.join(sys, 'proc', 'self', 'cmdline'), 'node\0');
  assert.equal(await steam.isProcessRunning(['sonic2app.exe'], opts), true);
  assert.equal(await steam.isProcessRunning(['other.exe'], opts), false);
});
