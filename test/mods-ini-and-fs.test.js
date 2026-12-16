'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const {
  atomicWriteFile,
  replaceDirectoryAtomically,
  createWorkDir,
  cleanupStaleWorkDirs,
  WORKDIR_PREFIX
} = require('../lib/fs-safe');
const {
  parseIni,
  mergeModsIni,
  ensureInitialModsIni,
  configureModsIni
} = require('../lib/mods-ini');

const SAMPLE_MODS = [
  { id: 'sa2_mod_loader', name: 'SA2 Mod Loader' },
  { id: 'sasdl', name: 'SASDL' },
  { id: 'render', name: 'Render Fix' },
  { id: 'hdgui', name: 'HD GUI' }
];

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-ini-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('mods-ini: preserves [Main], [ModManager] settings, custom mods, BOM, and CRLF', () => {
  const existing =
    '\uFEFF; User config\r\n' +
    '[Main]\r\n' +
    'UpdateCheck=0\r\n' +
    'Language=en-US\r\n' +
    '\r\n' +
    '[ModManager]\r\n' +
    'EnabledMods=my_custom_mod,render\r\n' +
    'Theme=Light\r\n' +
    'WindowSize=1024x768\r\n' +
    '\r\n' +
    '[render]\r\n' +
    'Name=Old Render Fix\r\n' +
    'Enabled=0\r\n' +
    'CustomFlag=a=b=c\r\n' +
    '\r\n' +
    '[my_custom_mod]\r\n' +
    'Name=My Custom Mod\r\n' +
    'Enabled=1\r\n' +
    'Priority=5\r\n';

  const merged = mergeModsIni(existing, ['sasdl', 'render', 'render', 'unknown_id'], SAMPLE_MODS);

  // Preserves CRLF from existing file
  assert.ok(merged.includes('\r\n'));
  assert.ok(!merged.startsWith('\uFEFF'));

  const parsed = parseIni(merged);
  const mm = parsed.sections.get('ModManager');
  assert.equal(mm.get('EnabledMods'), 'sasdl,render,my_custom_mod');
  assert.equal(mm.get('Theme'), 'Light');
  assert.equal(mm.get('WindowSize'), '1024x768');

  // [Main] settings preserved!
  const main = parsed.sections.get('Main');
  assert.equal(main.get('UpdateCheck'), '0');
  assert.equal(main.get('Language'), 'en-US');

  // Selected mod updated and custom key with '=' preserved!
  const renderSec = parsed.sections.get('render');
  assert.equal(renderSec.get('Name'), 'Render Fix');
  assert.equal(renderSec.get('Enabled'), '1');
  assert.equal(renderSec.get('CustomFlag'), 'a=b=c');

  // Unselected custom mod section preserved intact!
  const customSec = parsed.sections.get('my_custom_mod');
  assert.equal(customSec.get('Name'), 'My Custom Mod');
  assert.equal(customSec.get('Priority'), '5');
});

test('mods-ini: sanitizes CR/LF injection in mod metadata', () => {
  const nastyMods = [{ id: 'sasdl', name: 'SASDL\r\n[Injected]\nEvil=1' }];
  const merged = mergeModsIni('', ['sasdl'], nastyMods, { eol: '\n' });
  const parsed = parseIni(merged);
  assert.equal(parsed.sections.has('Injected'), false);
  assert.equal(parsed.sections.get('sasdl').get('Name'), 'SASDL [Injected] Evil=1');
});

test('mods-ini: ensureInitialModsIni + configureModsIni write atomically with .bak backup', async () => {
  await withTempDir(async (dir) => {
    const init1 = await ensureInitialModsIni(dir, { eol: '\n' });
    assert.equal(init1.created, true);
    const before = await fs.readFile(init1.path, 'utf8');
    assert.ok(before.includes('Theme=Dark'));
    assert.ok(before.includes('UpdateCheck=1'));

    // Second call does not overwrite
    const init2 = await ensureInitialModsIni(dir, { eol: '\n' });
    assert.equal(init2.created, false);

    // Configure updates atomically and writes .bak backup
    const cfg = await configureModsIni(dir, ['sa2_mod_loader', 'sasdl'], SAMPLE_MODS);
    assert.equal(cfg.backedUp, true);

    const backupText = await fs.readFile(`${cfg.path}.bak`, 'utf8');
    assert.equal(backupText, before);

    const after = await fs.readFile(cfg.path, 'utf8');
    const parsed = parseIni(after);
    assert.equal(parsed.sections.get('ModManager').get('EnabledMods'), 'sa2_mod_loader,sasdl');
    assert.equal(parsed.sections.get('ModManager').get('Theme'), 'Dark');
    assert.equal(parsed.sections.get('Main').get('UpdateCheck'), '1');

    // No stray temp files left in directory
    const files = await fs.readdir(dir);
    assert.ok(!files.some((f) => f.endsWith('.tmp')));
  });
});

test('fs-safe: atomicWriteFile, replaceDirectoryAtomically rollback, and stale workdir cleanup', async () => {
  await withTempDir(async (dir) => {
    // Atomic write creates backup on overwrite
    const targetFile = path.join(dir, 'config.txt');
    await atomicWriteFile(targetFile, 'v1', { backup: true });
    await atomicWriteFile(targetFile, 'v2', { backup: true });
    assert.equal(await fs.readFile(targetFile, 'utf8'), 'v2');
    assert.equal(await fs.readFile(`${targetFile}.bak`, 'utf8'), 'v1');

    // Transactional directory swap replaces old version cleanly
    const modDir = path.join(dir, 'mods', 'render');
    await fs.mkdir(modDir, { recursive: true });
    await fs.writeFile(path.join(modDir, 'version.txt'), 'old-version');

    const stagingDir = path.join(dir, 'mods', '.staging-ok');
    await fs.mkdir(stagingDir, { recursive: true });
    await fs.writeFile(path.join(stagingDir, 'version.txt'), 'new-version');

    await replaceDirectoryAtomically(stagingDir, modDir);
    assert.equal(await fs.readFile(path.join(modDir, 'version.txt'), 'utf8'), 'new-version');

    // Rollback preserves existing modDir when stagingDir does not exist (swap fails)
    await assert.rejects(
      replaceDirectoryAtomically(path.join(dir, 'mods', '.nonexistent-staging'), modDir)
    );
    assert.equal(
      await fs.readFile(path.join(modDir, 'version.txt'), 'utf8'),
      'new-version',
      'existing mod directory must be restored on failed swap'
    );

    // Stale workdir cleanup removes dead-PID dirs, preserves current-PID dir
    const liveWork = await createWorkDir(dir);
    const deadWork = path.join(dir, `${WORKDIR_PREFIX}999999-1000-dead`);
    await fs.mkdir(deadWork, { recursive: true });
    await fs.writeFile(path.join(deadWork, 'leftover.part'), 'junk');

    const removedCount = await cleanupStaleWorkDirs(dir);
    assert.equal(removedCount, 1);
    await assert.rejects(fs.access(deadWork));
    await fs.access(liveWork);
  });
});
