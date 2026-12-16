'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');

const {
  extractZip,
  extract7z,
  extractArchive,
  computeCrc32,
  ArchiveError
} = require('../lib/archive');
const { isAbortError } = require('../lib/network');

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-archive-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// Programmatic ZIP builder supporting STORED/DEFLATE, custom entry names,
// Unix mode attributes (for symlink tests), forged uncompressed sizes (for zip
// bomb tests), and forged CRC32 (for corruption tests).
function buildZipBuffer(specs) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const spec of specs) {
    const nameBuf = Buffer.from(spec.name, 'utf8');
    const rawData = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data || '', 'utf8');
    const method = spec.method ?? (spec.deflate ? 8 : 0);
    const compressed = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const crc = spec.crc32 !== undefined ? spec.crc32 >>> 0 : computeCrc32(rawData) >>> 0;
    const uncompressedSize =
      spec.declaredUncompressedSize !== undefined ? spec.declaredUncompressedSize : rawData.length;
    const flags = spec.flags ?? 0x800; // UTF-8
    const externalAttrs = spec.externalAttrs ?? 0;

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compressed);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // Unix made-by
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(uncompressedSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(externalAttrs, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(specs.length, 8);
  eocd.writeUInt16LE(specs.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

async function createMock7za(dir, scriptBody) {
  const binPath = path.join(dir, 'mock-7za.js');
  await fs.writeFile(binPath, `#!${process.execPath}\n'use strict';\n${scriptBody}\n`, {
    mode: 0o755
  });
  return binPath;
}

test('archive: extracts STORED, DEFLATE, empty files, and normalizes Windows backslashes', async () => {
  await withTempDir(async (dir) => {
    const zipPath = path.join(dir, 'mod.zip');
    const destDir = path.join(dir, 'out');
    const bigText = 'Sonic Adventure 2! '.repeat(5000);

    const buf = buildZipBuffer([
      { name: 'mod.ini', data: 'Name=Render Fix\n', deflate: false },
      { name: 'gd_PC\\PRS\\texture.bin', data: bigText, deflate: true },
      { name: 'empty\\placeholder.txt', data: '', deflate: false },
      { name: 'sub/', data: '' },
      // Directory entry without trailing slash (DOS dir attr 0x10) followed by a child file
      { name: 'attrdir', data: '', externalAttrs: 0x10 },
      { name: 'attrdir/nested.txt', data: 'inside-attrdir', deflate: true }
    ]);
    await fs.writeFile(zipPath, buf);

    const res = await extractZip(zipPath, destDir);
    assert.equal(res.format, 'zip');
    assert.equal(res.filesExtracted, 4);
    assert.equal(await fs.readFile(path.join(destDir, 'mod.ini'), 'utf8'), 'Name=Render Fix\n');
    assert.equal(await fs.readFile(path.join(destDir, 'gd_PC', 'PRS', 'texture.bin'), 'utf8'), bigText);
    assert.equal(await fs.readFile(path.join(destDir, 'empty', 'placeholder.txt'), 'utf8'), '');
    assert.equal(await fs.readFile(path.join(destDir, 'attrdir', 'nested.txt'), 'utf8'), 'inside-attrdir');
  });
});

test('archive: blocks Zip Slip, absolute paths, drive letters, reserved names, and symlinks', async () => {
  const badNames = [
    '../escape.txt',
    'nested/../../escape.txt',
    '..\\windows-escape.dll',
    '/etc/passwd',
    'C:\\Windows\\System32\\evil.dll',
    'folder/CON.txt',
    'bad\0name.txt'
  ];

  await withTempDir(async (dir) => {
    for (let i = 0; i < badNames.length; i++) {
      const zipPath = path.join(dir, `bad-${i}.zip`);
      const destDir = path.join(dir, `out-${i}`);
      await fs.writeFile(zipPath, buildZipBuffer([{ name: badNames[i], data: 'pwn' }]));

      await assert.rejects(
        extractZip(zipPath, destDir),
        /Unsafe|escapes|NUL|traversal|reserved/i,
        `expected rejection for entry ${JSON.stringify(badNames[i])}`
      );
    }

    // Symlink entry (Unix mode 0120777 << 16)
    const symlinkZip = path.join(dir, 'symlink.zip');
    const symlinkDest = path.join(dir, 'symlink-out');
    await fs.writeFile(
      symlinkZip,
      buildZipBuffer([
        {
          name: 'link-to-etc',
          data: '/etc/passwd',
          externalAttrs: (0o120777 << 16) >>> 0
        }
      ])
    );
    await assert.rejects(
      extractZip(symlinkZip, symlinkDest),
      (err) => err instanceof ArchiveError && err.code === 'UNSAFE_SYMLINK'
    );
  });
});

test('archive: stops zip bombs mid-stream even when header uncompressedSize is forged', async () => {
  await withTempDir(async (dir) => {
    const zipPath = path.join(dir, 'bomb.zip');
    const destDir = path.join(dir, 'bomb-out');

    // 256 KB of zeros compresses down to a few hundred bytes, but forge header size to 16 bytes!
    const payload = Buffer.alloc(256 * 1024, 0);
    await fs.writeFile(
      zipPath,
      buildZipBuffer([
        {
          name: 'huge.bin',
          data: payload,
          deflate: true,
          declaredUncompressedSize: 16
        }
      ])
    );

    await assert.rejects(
      extractZip(zipPath, destDir, { maxTotalBytes: 32 * 1024, maxFileBytes: 32 * 1024 }),
      (err) => err instanceof ArchiveError && err.code === 'ARCHIVE_LIMIT_EXCEEDED'
    );
    // Partial output file must be removed
    await assert.rejects(fs.access(path.join(destDir, 'huge.bin')));
  });
});

test('archive: detects CRC32 corruption and HTML responses', async () => {
  await withTempDir(async (dir) => {
    const corruptZip = path.join(dir, 'corrupt.zip');
    await fs.writeFile(
      corruptZip,
      buildZipBuffer([{ name: 'data.bin', data: 'legit payload', deflate: true, crc32: 0xdeadbeef }])
    );
    const outDir = path.join(dir, 'corrupt-out');
    await assert.rejects(
      extractZip(corruptZip, outDir),
      (err) => err instanceof ArchiveError && err.code === 'CORRUPT_ARCHIVE'
    );
    await assert.rejects(fs.access(path.join(outDir, 'data.bin')));

    const htmlFile = path.join(dir, 'redirect.bin');
    await fs.writeFile(htmlFile, '<!DOCTYPE html><html><body>Cloudflare</body></html>');
    await assert.rejects(
      extractArchive(htmlFile, path.join(dir, 'html-out')),
      (err) => err instanceof ArchiveError && err.code === 'HTML_RESPONSE'
    );
  });
});

test('archive: 7za wrapper prevents shell injection, handles >2MB stdout, inspects traversal/symlinks, and supports abort', async () => {
  if (process.platform === 'win32') return; // Executable JS shebang script test targets POSIX.

  await withTempDir(async (dir) => {
    const markerName = `sa2_pwn_${process.pid}_${Date.now()}`;
    const markerInCwd = path.join(process.cwd(), markerName);
    // Archive path contains shell metacharacters that would execute if passed to a shell!
    const trickyArchive = path.join(dir, `mod $(touch ${markerName}); echo "pwn".7z`);
    await fs.writeFile(trickyArchive, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]));

    const mock7za = await createMock7za(
      dir,
      `
      const fs = require('fs');
      const path = require('path');
      const args = process.argv.slice(2);
      const cmd = args[0];
      if (cmd === 'l') {
        if (process.env.MOCK_7Z_MODE === 'traversal') {
          console.log('----------');
          console.log('Path = ../escaped.dll');
          console.log('Size = 10');
          console.log('Folder = -');
          console.log('');
          process.exit(0);
        }
        if (process.env.MOCK_7Z_MODE === 'symlink') {
          console.log('----------');
          console.log('Path = evil-link');
          console.log('Size = 12');
          console.log('Symbolic Link = /etc/passwd');
          console.log('');
          process.exit(0);
        }
        if (process.env.MOCK_7Z_MODE === 'symlink-attr') {
          console.log('----------');
          console.log('Path = unix-link');
          console.log('Size = 12');
          console.log('Attributes = A_ lrwxrwxrwx');
          console.log('');
          process.exit(0);
        }
        console.log('----------');
        console.log('Path = mod.ini');
        console.log('Size = 16');
        console.log('Folder = -');
        console.log('');
        process.exit(0);
      }
      if (cmd === 'x') {
        if (process.env.MOCK_7Z_MODE === 'hang') {
          setInterval(() => {}, 1000);
          return;
        }
        const outArg = args.find((a) => a.startsWith('-o'));
        const outDir = outArg.slice(2);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, 'mod.ini'), 'Name=7zMod\\n');
        // Emit > 2 MB of verbose stdout to prove no exec maxBuffer crash!
        const line = 'Extracting  assets/textures/file_' + 'x'.repeat(200) + '\\n';
        for (let i = 0; i < 10000; i++) {
          process.stdout.write(line);
        }
        process.exit(0);
      }
      process.exit(2);
      `
    );

    // 1. Safe extraction with shell metacharacters + >2MB stdout
    const okDest = path.join(dir, 'ok-7z-out');
    const res = await extractArchive(trickyArchive, okDest, { get7zaPath: () => mock7za });
    assert.equal(res.format, '7z');
    assert.equal(await fs.readFile(path.join(okDest, 'mod.ini'), 'utf8'), 'Name=7zMod\n');
    await assert.rejects(fs.access(markerInCwd), 'shell metacharacters must never execute');

    // 2. Pre-extraction listing blocks path traversal
    process.env.MOCK_7Z_MODE = 'traversal';
    try {
      await assert.rejects(
        extract7z(trickyArchive, path.join(dir, 'trav-out'), { sevenZipPath: mock7za }),
        /traversal|Unsafe/i
      );
    } finally {
      delete process.env.MOCK_7Z_MODE;
    }

    // 3. Pre-extraction listing blocks symlinks
    process.env.MOCK_7Z_MODE = 'symlink';
    try {
      await assert.rejects(
        extract7z(trickyArchive, path.join(dir, 'sym-out'), { sevenZipPath: mock7za }),
        (err) => err instanceof ArchiveError && err.code === 'UNSAFE_SYMLINK'
      );
    } finally {
      delete process.env.MOCK_7Z_MODE;
    }

    // 3b. Pre-extraction listing blocks Unix symlink attribute format ("A_ lrwxrwxrwx")
    process.env.MOCK_7Z_MODE = 'symlink-attr';
    try {
      await assert.rejects(
        extract7z(trickyArchive, path.join(dir, 'sym-attr-out'), { sevenZipPath: mock7za }),
        (err) => err instanceof ArchiveError && err.code === 'UNSAFE_SYMLINK'
      );
    } finally {
      delete process.env.MOCK_7Z_MODE;
    }

    // 4. AbortSignal kills hung 7za process promptly
    process.env.MOCK_7Z_MODE = 'hang';
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('cancelled')), 80);
      await assert.rejects(
        extract7z(trickyArchive, path.join(dir, 'hang-out'), {
          sevenZipPath: mock7za,
          skipInspection: true,
          signal: controller.signal
        }),
        (err) => isAbortError(err)
      );
    } finally {
      delete process.env.MOCK_7Z_MODE;
    }
  });
});
