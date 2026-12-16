'use strict';

// Builders for fake Linux home directories, Steam installs and helper
// executables used by the linux-*.test.js suites. Everything lives in a
// temporary directory; nothing touches the real system.

const fs = require('fs');
const os = require('os');
const path = require('path');

function makeTempRoot(prefix = 'sa2-linux-test-') {
  // realpath: macOS tmpdir is a symlink (/var -> /private/var).
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function removeTempRoot(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

function write(file, content = '', mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode !== undefined) fs.chmodSync(file, mode);
  return file;
}

function libraryFoldersVdf(libraries) {
  const entries = libraries
    .map((lib, i) => {
      const apps = (lib.apps || []).map((a) => `\t\t\t"${a}"\t\t"1234"`).join('\n');
      return `\t"${i}"\n\t{\n\t\t"path"\t\t"${lib.path}"\n\t\t"label"\t\t"${lib.label || ''}"\n\t\t"contentid"\t\t"123"\n\t\t"apps"\n\t\t{\n${apps}\n\t\t}\n\t}`;
    })
    .join('\n');
  return `"libraryfolders"\n{\n${entries}\n}\n`;
}

function appManifest(installdir = 'Sonic Adventure 2', appId = '213610') {
  return `"AppState"\n{\n\t"appid"\t\t"${appId}"\n\t"Universe"\t\t"1"\n\t"name"\t\t"Sonic Adventure 2"\n\t"StateFlags"\t\t"4"\n\t"installdir"\t\t"${installdir}"\n}\n`;
}

// Create <library>/steamapps with SA2 installed (and optionally a prefix).
function installGame(library, { installdir = 'Sonic Adventure 2', exe = 'sonic2app.exe', manifest = true, prefix = false, proton = false } = {}) {
  const steamapps = path.join(library, 'steamapps');
  fs.mkdirSync(steamapps, { recursive: true });
  const gameDir = path.join(steamapps, 'common', installdir);
  write(path.join(gameDir, exe), 'MZ');
  write(path.join(gameDir, 'Launcher.exe'), 'MZ');
  if (manifest) write(path.join(steamapps, 'appmanifest_213610.acf'), appManifest(installdir));
  if (prefix) fs.mkdirSync(path.join(steamapps, 'compatdata', '213610', 'pfx', 'drive_c', 'windows'), { recursive: true });
  if (proton) fs.mkdirSync(path.join(steamapps, 'common', 'Proton - Experimental'), { recursive: true });
  return gameDir;
}

// Create an empty Steam root at `root` whose libraryfolders.vdf lists
// `libraries` (the root itself is added first automatically).
function makeSteamRoot(root, libraries = [], { rootApps = [] } = {}) {
  fs.mkdirSync(path.join(root, 'steamapps'), { recursive: true });
  const all = [{ path: root, apps: rootApps }, ...libraries];
  write(path.join(root, 'steamapps', 'libraryfolders.vdf'), libraryFoldersVdf(all));
  write(path.join(root, 'config', 'libraryfolders.vdf'), libraryFoldersVdf(all));
  return root;
}

// A fake executable shell script.
function fakeExecutable(dir, name, script) {
  return write(path.join(dir, name), `#!/bin/sh\nPATH=/usr/bin:/bin\n${script}\n`, 0o755);
}

// A fake SAModManager.exe containing an embedded runtimeconfig.json the way
// .NET single-file bundles store it.
function fakeManagerExe(file, dotnetVersion = '10.0.0') {
  const major = dotnetVersion.split('.')[0];
  const runtimeConfig = JSON.stringify(
    {
      runtimeOptions: {
        tfm: `net${major}.0`,
        frameworks: [
          { name: 'Microsoft.NETCore.App', version: dotnetVersion },
          { name: 'Microsoft.WindowsDesktop.App', version: dotnetVersion }
        ]
      }
    },
    null,
    2
  );
  const padding = Buffer.alloc(4096, 0x90);
  return write(file, Buffer.concat([Buffer.from('MZ'), padding, Buffer.from(runtimeConfig), padding]));
}

module.exports = {
  makeTempRoot,
  removeTempRoot,
  write,
  libraryFoldersVdf,
  appManifest,
  installGame,
  makeSteamRoot,
  fakeExecutable,
  fakeManagerExe
};
