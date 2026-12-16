'use strict';

// Called by electron-builder before creating distributable files.
const { chmod, stat, readdir } = require('node:fs/promises');
const path = require('node:path');
const asar = require('@electron/asar');

module.exports = async function verifyPackage({ appOutDir, electronPlatformName }) {
  if (!['linux', 'win32'].includes(electronPlatformName)) return;
  const archive = path.join(appOutDir, 'resources', 'app.asar');
  const files = new Set(asar.listPackage(archive).map(p => p.replaceAll('\\', '/').replace(/^\//, '')));
  for (const file of files) {
    if (/^(?:\.git|\.env|dist|test|scripts|package-lock\.json)(?:[./]|$)/.test(file)) {
      throw new Error('Unexpected development file in app.asar: ' + file);
    }
  }
  const required = ['main.js', 'index.html', 'renderer.js', 'styles.css', 'preload.js',
    'linux-ui.js', 'assets/icon.png', 'assets/sonic_icon.png', 'assets/cutsceneicat/index.html'];
  for (const dir of ['linux', 'lib', 'assets/previews']) {
    for (const name of await readdir(path.join(__dirname, '..', dir))) {
      if (/\.(js|gif|png)$/i.test(name)) required.push(dir + '/' + name);
    }
  }
  for (const file of required) {
    if (!files.has(file)) throw new Error('Missing installer file in app.asar: ' + file);
  }
  if (electronPlatformName === 'linux') {
    // npm can unpack 7za as 0644. Set the mode here, before the read-only AppImage is built.
    const helper = path.join(archive + '.unpacked', 'node_modules', '7zip-bin', 'linux', 'x64', '7za');
    if (!(await stat(helper)).isFile()) throw new Error('Missing Linux x64 7za');
    await chmod(helper, 0o755);
  }
};
