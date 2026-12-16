'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const {
  selectModManagerAsset,
  selectGameBananaFile,
  downloadModFromGameBanana,
  downloadModManager,
  createInstallCoordinator
} = require('../lib/installer');
const { computeCrc32 } = require('../lib/archive');
const { parseIni } = require('../lib/mods-ini');
const { WORKDIR_PREFIX } = require('../lib/fs-safe');

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
    const method = entry.deflate ? 8 : 0;
    const compressed = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const crc = computeCrc32(raw) >>> 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    localParts.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-install-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('installer: selectModManagerAsset prefers Windows x64 archive over checksums/Linux/source', () => {
  const assets = [
    { name: 'SA-Mod-Manager-Linux.AppImage', browser_download_url: 'https://example/linux' },
    { name: 'SAModManager-windows.tar.gz', browser_download_url: 'https://example/targz' },
    { name: 'SAModManager.zip.sha256', browser_download_url: 'https://example/sha' },
    { name: 'SAModManager-x86.zip', browser_download_url: 'https://example/x86' },
    { name: 'SAModManager-win-x64.zip', browser_download_url: 'https://example/x64' },
    { name: 'source-code.zip', browser_download_url: 'https://example/src' }
  ];
  const chosen = selectModManagerAsset(assets);
  assert.equal(chosen.name, 'SAModManager-win-x64.zip');
});

test('installer: selectGameBananaFile skips archived entries and extracts size + MD5', () => {
  const chosen = selectGameBananaFile([
    { _sDownloadUrl: 'https://example/old.zip', _sFile: 'old.zip', _bIsArchived: true },
    {
      _sDownloadUrl: 'https://example/readme.txt',
      _sFile: 'readme.txt',
      _bIsArchived: false,
      _nFilesize: 100
    },
    {
      _sDownloadUrl: 'https://example/mod.7z',
      _sFile: 'mod.7z',
      _bIsArchived: false,
      _nFilesize: 4096,
      _sMd5Checksum: '0123456789abcdef0123456789abcdef'
    }
  ]);

  assert.equal(chosen.url, 'https://example/mod.7z');
  assert.equal(chosen.expectedSize, 4096);
  assert.equal(chosen.expectedMd5, '0123456789abcdef0123456789abcdef');
});

test('installer: full offline install preserves manager subdirs, verifies MD5, updates mods.ini, and leaves no temp files', async () => {
  const managerZip = buildZip([
    { name: 'SAModManager/SAModManager.exe', data: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 1)]) },
    { name: 'SAModManager/Helper.dll', data: 'dll-bytes' },
    { name: 'SAModManager/Localization/en.json', data: '{"ok":true}', deflate: true }
  ]);
  const renderZip = buildZip([
    { name: 'mod.ini', data: 'Name=Render Fix\nAuthor=Shaddatic\n', deflate: true },
    { name: 'shaders\\main.hlsl', data: '// shader code', deflate: true }
  ]);
  const renderMd5 = crypto.createHash('md5').update(renderZip).digest('hex');

  const modsList = [
    { id: 'sa2_mod_loader', name: 'SA2 Mod Loader', gameBananaId: null },
    { id: 'render', name: 'Render Fix', gameBananaId: 452445 }
  ];

  await withTempDir(async (gamePath) => {
    await fs.writeFile(path.join(gamePath, 'sonic2app.exe'), 'MZ');

    await withServer((req, res) => {
      const host = `http://${req.headers.host}`;
      if (req.url === '/github/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v1.4.0',
            assets: [
              {
                name: 'SAModManager-win-x64.zip',
                size: managerZip.length,
                browser_download_url: `${host}/downloads/manager.zip`
              }
            ]
          })
        );
        return;
      }
      if (req.url === '/downloads/manager.zip') {
        res.writeHead(200, { 'Content-Length': String(managerZip.length) });
        res.end(managerZip);
        return;
      }
      if (req.url.startsWith('/gb/452445')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            _idRow: 452445,
            _sName: 'Render Fix',
            _aFiles: [
              {
                _sFile: 'render-fix.zip',
                _sDownloadUrl: `${host}/downloads/render.zip`,
                _nFilesize: renderZip.length,
                _sMd5Checksum: renderMd5
              }
            ]
          })
        );
        return;
      }
      if (req.url === '/downloads/render.zip') {
        res.writeHead(200, { 'Content-Length': String(renderZip.length) });
        res.end(renderZip);
        return;
      }
      res.writeHead(404);
      res.end();
    }, async (baseUrl) => {
      const coordinator = createInstallCoordinator();
      const progress = [];

      const res = await coordinator.start({
        gamePath,
        selectedMods: ['sa2_mod_loader', 'render'],
        modsList,
        releaseUrl: `${baseUrl}/github/latest`,
        apiBaseUrl: `${baseUrl}/gb`,
        networkOptions: { baseDelayMs: 10 },
        logger: { log() {}, warn() {}, error() {} },
        onProgress: (p) => progress.push(p)
      });

      assert.equal(res.success, true);

      // Mod manager exe renamed cleanly & subdirectories preserved!
      const exeBuf = await fs.readFile(path.join(gamePath, 'SA2ModManager.exe'));
      assert.equal(exeBuf.subarray(0, 2).toString('ascii'), 'MZ');
      assert.equal(await fs.readFile(path.join(gamePath, 'Helper.dll'), 'utf8'), 'dll-bytes');
      assert.equal(
        await fs.readFile(path.join(gamePath, 'Localization', 'en.json'), 'utf8'),
        '{"ok":true}'
      );

      // Mod extracted with normalized backslashes
      assert.equal(
        await fs.readFile(path.join(gamePath, 'mods', 'render', 'shaders', 'main.hlsl'), 'utf8'),
        '// shader code'
      );

      // mods.ini configured cleanly and preserves Theme/UpdateCheck from initial file
      const iniText = await fs.readFile(path.join(gamePath, 'mods.ini'), 'utf8');
      const parsed = parseIni(iniText);
      assert.equal(parsed.sections.get('ModManager').get('EnabledMods'), 'sa2_mod_loader,render');
      assert.equal(parsed.sections.get('ModManager').get('Theme'), 'Dark');
      assert.equal(parsed.sections.get('Main').get('UpdateCheck'), '1');

      // Progress values valid (never NaN) and finish at 100
      assert.ok(progress.length > 0);
      for (const evt of progress) {
        assert.ok(Number.isFinite(evt.progress), `progress must be finite, got ${evt.progress}`);
      }
      assert.equal(progress[progress.length - 1].progress, 100);

      // No leftover temp directories
      const rootEntries = await fs.readdir(gamePath);
      const modsEntries = await fs.readdir(path.join(gamePath, 'mods'));
      assert.ok(!rootEntries.some((n) => n.startsWith(WORKDIR_PREFIX)));
      assert.ok(!modsEntries.some((n) => n.startsWith(WORKDIR_PREFIX)));
    });
  });
});

test('installer: preserves existing working mod when re-install fails on malicious/corrupt archive', async () => {
  const maliciousZip = buildZip([{ name: '../outside.txt', data: 'evil' }]);
  const mod = { id: 'render', name: 'Render Fix', gameBananaId: 452445 };

  await withTempDir(async (gamePath) => {
    const modsPath = path.join(gamePath, 'mods');
    const existingModDir = path.join(modsPath, 'render');
    await fs.mkdir(existingModDir, { recursive: true });
    await fs.writeFile(path.join(existingModDir, 'good.dll'), 'working-v1');

    await withServer((req, res) => {
      const host = `http://${req.headers.host}`;
      if (req.url.startsWith('/gb/452445')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            _aFiles: [{ _sFile: 'evil.zip', _sDownloadUrl: `${host}/evil.zip` }]
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Length': String(maliciousZip.length) });
      res.end(maliciousZip);
    }, async (baseUrl) => {
      await assert.rejects(
        downloadModFromGameBanana(mod, modsPath, {
          apiBaseUrl: `${baseUrl}/gb`,
          networkOptions: { maxRetries: 0 },
          logger: { log() {}, warn() {}, error() {} }
        }),
        /traversal|Unsafe/i
      );

      // Existing working mod is completely untouched!
      assert.equal(await fs.readFile(path.join(existingModDir, 'good.dll'), 'utf8'), 'working-v1');
      // Escaped file was never created!
      await assert.rejects(fs.access(path.join(modsPath, 'outside.txt')));
      // Temp dir was cleaned up!
      const entries = await fs.readdir(modsPath);
      assert.ok(!entries.some((n) => n.startsWith(WORKDIR_PREFIX)));
    });
  });
});

test('installer: rejects concurrent installs and cleanly cancels in-flight install', async () => {
  const modsList = [{ id: 'sa2_mod_loader', name: 'SA2 Mod Loader', gameBananaId: null }];

  await withTempDir(async (gamePath) => {
    await fs.writeFile(path.join(gamePath, 'sonic2app.exe'), 'MZ');

    await withServer((req, res) => {
      const host = `http://${req.headers.host}`;
      if (req.url === '/github/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v1.4.0',
            assets: [
              {
                name: 'SAModManager.exe',
                size: 100000,
                browser_download_url: `${host}/slow.exe`
              }
            ]
          })
        );
        return;
      }
      if (req.url === '/slow.exe') {
        res.writeHead(200, { 'Content-Length': '100000' });
        res.write(Buffer.from('MZ' + 'x'.repeat(100)));
        // Hold open until client cancels
      }
    }, async (baseUrl) => {
      const coordinator = createInstallCoordinator();

      const firstPromise = coordinator.start({
        gamePath,
        selectedMods: ['sa2_mod_loader'],
        modsList,
        releaseUrl: `${baseUrl}/github/latest`,
        networkOptions: { stallTimeoutMs: 5000, maxRetries: 2 },
        logger: { log() {}, warn() {}, error() {} },
        onProgress: () => {
          // Simulate a destroyed Electron webContents throwing on send
          throw new Error('Object has been destroyed');
        }
      });

      // Wait briefly so first install is actively running
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(coordinator.isRunning(), true);

      // Concurrent attempt must be rejected cleanly
      const secondResult = await coordinator.start({
        gamePath,
        selectedMods: ['sa2_mod_loader'],
        modsList
      });
      assert.equal(secondResult.success, false);
      assert.equal(secondResult.code, 'INSTALL_IN_PROGRESS');

      // Cancel active install
      assert.equal(coordinator.cancel('Window closed'), true);
      const firstResult = await firstPromise;
      assert.equal(firstResult.success, false);
      assert.equal(firstResult.cancelled, true);
      assert.equal(coordinator.isRunning(), false);

      // Temp files cleaned up and no corrupt SA2ModManager.exe written
      await assert.rejects(fs.access(path.join(gamePath, 'SA2ModManager.exe')));
      const rootEntries = await fs.readdir(gamePath);
      assert.ok(!rootEntries.some((n) => n.startsWith(WORKDIR_PREFIX)));
    });
  });
});

test('installer: SASDL archive wrapper leaves mod.ini directly inside the mod folder', async () => {
  const zip = buildZip([
    { name: 'sasdl/mod.ini', data: 'Name=SASDL' },
    { name: 'sasdl/lib/SDL2.dll', data: 'fixture' }
  ]);
  await withTempDir(dir => withServer((req, res) => {
    if (req.url === '/sasdl.zip') return res.end(zip);
    res.end(JSON.stringify({ _aFiles: [{ _sDownloadUrl: 'http://' + req.headers.host + '/sasdl.zip' }] }));
  }, async apiBaseUrl => {
    await downloadModFromGameBanana({ id: 'sasdl', gameBananaId: 615843, name: 'SASDL' }, dir,
      { apiBaseUrl, logger: { log() {} } });
    assert.equal(await fs.readFile(path.join(dir, 'sasdl', 'mod.ini'), 'utf8'), 'Name=SASDL');
    assert.equal(await fs.readFile(path.join(dir, 'sasdl', 'lib', 'SDL2.dll'), 'utf8'), 'fixture');
  }));
});

test('installer: a mismatched GitHub SHA-256 leaves the previous manager in place', async () => {
  const zip = buildZip([{ name: 'SAModManager.exe', data: 'MZ-new' }]);
  await withTempDir(dir => withServer((req, res) => {
    if (req.url === '/release.zip') return res.end(zip);
    res.end(JSON.stringify({ assets: [{ name: 'release_x64.zip', size: zip.length,
      digest: 'sha256:' + '0'.repeat(64), browser_download_url: 'http://' + req.headers.host + '/release.zip' }] }));
  }, async releaseUrl => {
    const original = path.join(dir, 'SA2ModManager.exe');
    await fs.writeFile(original, 'MZ-old');
    await assert.rejects(downloadModManager(dir, { releaseUrl, networkOptions: { maxRetries: 0 }, logger: { log() {} } }), /checksum mismatch/i);
    assert.equal(await fs.readFile(original, 'utf8'), 'MZ-old');
  }));
});
