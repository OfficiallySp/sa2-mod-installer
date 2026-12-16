'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const linux = require('../linux');
const pt = linux.protontricks;
const fx = require('./helpers/linux-fixtures');

const posix = process.platform === 'win32' ? test.skip : test;
const verbs = 'WINETRICKS_VERSION=20260125\nw_metadata dotnetdesktop10 dlls\nw_metadata vcrun2022 dlls\n';
const id = pt.PROTONTRICKS_FLATPAK_ID;

function setup(t, { prefix = true, manager = true } = {}) {
  const root = fx.makeTempRoot();
  t.after(() => fx.removeTempRoot(root));
  const homeDir = path.join(root, 'home', 'deck');
  const bin = path.join(homeDir, '.local/bin');
  const card = path.join(root, 'run/media/deck/SD Card');
  const steam = path.join(homeDir, '.local/share/Steam');
  const argsFile = path.join(root, 'args');
  const pfx = path.join(card, 'steamapps/compatdata/213610/pfx');
  const opts = { homeDir, sysRoot: root, scanRemovableMedia: false,
    env: { HOME: homeDir, USER: 'deck', PATH: bin, RECORD: argsFile, PFX: pfx } };
  fx.makeSteamRoot(steam, [{ path: card, apps: ['213610'] }]);
  const game = fx.installGame(card, { prefix, installdir: "Shane's SA2 (Test)" });
  const exe = path.join(game, 'SA2ModManager.exe');
  if (manager) fx.fakeManagerExe(exe);
  if (prefix) fs.mkdirSync(path.join(pfx, 'drive_c/windows/syswow64'), { recursive: true });
  const record = 'printf "%s\\n" "$@" > "$RECORD"';
  function native(script = 'exit 0') {
    fx.fakeExecutable(bin, 'protontricks', record + '\n' + script);
    fx.fakeExecutable(bin, 'protontricks-launch', record);
    fx.fakeExecutable(bin, 'winetricks', verbs);
  }
  function flatpak() {
    const flat = path.join(homeDir, '.local/share/flatpak');
    const current = path.join(flat, 'app', id, 'current/active');
    fx.write(path.join(current, 'metadata'), '[Context]\nfilesystems=~/.local/share/Steam;\n');
    fx.write(path.join(current, 'files/bin/winetricks'), verbs);
    opts.env.OVERRIDE = path.join(flat, 'overrides', id);
    fs.mkdirSync(path.dirname(opts.env.OVERRIDE), { recursive: true });
    fx.fakeExecutable(bin, 'flatpak', record + '\n' +
      'if [ "$1" = override ]; then printf "[Context]\\nfilesystems=%s;\\n" "${3#--filesystem=}" > "$OVERRIDE"; fi');
  }
  return { root, opts, card, game, pfx, exe, bin, native, flatpak, argsFile,
    args: () => fs.readFileSync(argsFile, 'utf8').trimEnd().split('\n') };
}

function runtime(pfx, programFiles = 'Program Files', major = 10) {
  const dotnet = path.join(pfx, 'drive_c', programFiles, 'dotnet');
  const version = major + '.0.1';
  fx.write(path.join(dotnet, 'shared/Microsoft.WindowsDesktop.App', version, 'PresentationFramework.dll'));
  fx.write(path.join(dotnet, 'shared/Microsoft.NETCore.App', version, 'System.Private.CoreLib.dll'));
  return fx.write(path.join(dotnet, 'host/fxr', version, 'hostfxr.dll'));
}

posix('Linux setup identifies missing Protontricks, prefix and manager without launching anything', async t => {
  const f = setup(t, { manager: false, prefix: false });
  const s = await linux.getStatus(f.game, f.opts);
  assert.equal(s.canInstallPrerequisites, false);
  assert.equal(s.canLaunchManager, false);
  assert.match(s.commands.install, /flatpak install/);
  assert.deepEqual(s.issues.map(i => i.code), ['protontricks-missing', 'prefix-missing', 'manager-missing']);
  f.native();
  assert.equal((await linux.installPrerequisites(f.game, f.opts)).code, 'prefix-missing');
  assert.equal(fs.existsSync(f.argsFile), false);
});

posix('Native Protontricks uses only SA2, verifies x64 DLLs, and quotes the whole executable path', async t => {
  const f = setup(t);
  f.native('echo "already installed, skipping"');
  runtime(f.pfx, 'Program Files (x86)');
  const oldHost = runtime(f.pfx, 'Program Files', 8);
  const outdated = await linux.getStatus(f.game, f.opts);
  assert.equal(outdated.prefix.dotnetDesktop, false);
  fs.unlinkSync(oldHost);
  const host = runtime(f.pfx);
  fs.unlinkSync(host);
  const failed = await linux.installPrerequisites(f.game, f.opts);
  assert.equal(failed.code, 'dotnet-not-detected');
  assert.deepEqual(f.args(), ['213610', '-q', 'dotnetdesktop10', 'vcrun2022']);
  assert.deepEqual(failed.status.prefix.dotnetVersionsX86, ['10.0.1']);
  assert.equal((await linux.launchModManager(f.game, f.opts)).code, 'dotnet-missing');
  f.native('touch "$PFX/drive_c/Program Files/dotnet/host/fxr/10.0.1/hostfxr.dll"\necho vcrun2022 > "$PFX/winetricks.log"');
  const installed = await linux.installPrerequisites(f.game, f.opts);
  assert.equal(installed.ok, true, installed.message);
  assert.deepEqual(installed.warnings, []);
  const started = await linux.launchModManager(f.game, { ...f.opts, watchMs: 1500 });
  assert.equal(started.ok, true, started.message);
  assert.deepEqual(f.args(), ['--appid', '213610', f.exe]);
});

posix('Old winetricks, running SA2, and nonzero helper exits are reported', async t => {
  const f = setup(t);
  f.native('exit 7');
  fx.fakeExecutable(f.bin, 'winetricks', 'w_metadata vcrun2022 dlls');
  assert.equal((await linux.installPrerequisites(f.game, f.opts)).code, 'winetricks-outdated');
  assert.equal(fs.existsSync(f.argsFile), false);
  f.native('exit 7');
  const cmdline = fx.write(path.join(f.root, 'proc/103/cmdline'), 'wine\0sonic2app.exe\0');
  assert.equal((await linux.installPrerequisites(f.game, f.opts)).code, 'game-running');
  assert.equal((await linux.launchModManager(f.game, { ...f.opts, force: true })).code, 'game-running');
  fs.unlinkSync(cmdline);
  assert.equal((await linux.installPrerequisites(f.game, f.opts)).code, 'protontricks-failed');
  runtime(f.pfx);
  fx.fakeExecutable(f.bin, 'protontricks-launch', 'echo "invalid prefix" >&2\nexit 9');
  const r = await linux.launchModManager(f.game, { ...f.opts, logDir: f.root });
  assert.equal(r.code, 'launch-failed');
  assert.match(r.output, /invalid prefix/);
});

posix('Flatpak grants only confirmed paths and runs the manager in the right prefix', async t => {
  const f = setup(t);
  f.native();
  f.flatpak();
  runtime(f.pfx);
  const s = await linux.getStatus(f.game, f.opts);
  assert.equal(s.protontricks.kind, 'flatpak');
  assert.equal(s.canLaunchManager, false);
  assert.deepEqual(s.flatpakAccess.grants, [{ path: f.card, mode: 'rw' }]);
  assert.equal((await linux.grantFlatpakAccess(f.game, { ...f.opts, approvedGrants: [{path: f.card, mode: 'ro'}] })).code, 'permissions-changed');
  assert.equal(fs.existsSync(f.argsFile), false);
  const access = await linux.grantFlatpakAccess(f.game, { ...f.opts, approvedGrants: s.flatpakAccess.grants });
  assert.equal(access.ok, true, access.message);
  assert.deepEqual(f.args(), ['override', '--user', '--filesystem=' + f.card, id]);
  assert.equal(access.status.flatpakAccess.ok, true);
  assert.equal((await linux.installPrerequisites(f.game, f.opts)).ok, true);
  assert.deepEqual(f.args(), ['run', id, '213610', '-q', 'dotnetdesktop10', 'vcrun2022']);
  assert.equal((await linux.launchModManager(f.game, f.opts)).ok, true);
  assert.deepEqual(f.args(), ['run', '--command=protontricks-launch', id, '--appid', '213610', f.exe]);
  f.opts.env.SA2_PROTONTRICKS = 'native';
  assert.equal((await linux.getStatus(f.game, f.opts)).protontricks.kind, 'native');
});

posix('Flatpak refuses broad or ambiguous paths and distinguishes read-only access', async t => {
  const f = setup(t);
  for (const dir of ['/', f.root, f.opts.homeDir, path.join(f.root, 'run/media/deck'), '/usr/bin', f.card + ':ro', f.card + ';home']) {
    assert.ok(pt.unsafeGrantReason(dir, f.opts), dir);
  }
  const existing = [{ path: f.card, mode: 'ro' }];
  assert.equal(await pt.flatpakCanAccess(f.game, existing, 'ro'), true);
  assert.equal(await pt.flatpakCanAccess(f.game, existing, 'rw'), false);
  assert.equal(pt.flatpakFilesystemArg(existing[0]), '--filesystem=' + f.card + ':ro');
});

posix('Linux helpers handle timeout and drop AppImage paths from child processes', async t => {
  const f = setup(t);
  const env = linux.process.sanitizeChildEnv({ APPDIR: '/tmp/mount', PATH: '.:/tmp/mount/bin:/bin', LD_LIBRARY_PATH: '/tmp/mount/lib', HOME: f.opts.homeDir });
  assert.equal(env.LD_LIBRARY_PATH, undefined);
  assert.equal(env.PATH, '/bin:' + f.bin);
  const result = await linux.process.runCommand({ file: '/bin/sh', args: ['-c', 'sleep 4'] }, { timeoutMs: 100 });
  assert.equal(result.timedOut, true);
});

posix('Invalid manager, dangling game link and missing executable bits are handled', async t => {
  const f = setup(t);
  fs.unlinkSync(path.join(f.game, 'sonic2app.exe'));
  fs.symlinkSync('missing', path.join(f.game, 'sonic2app.exe'));
  assert.equal(await linux.isValidGameDir(f.game), false);
  assert.equal(await linux.steam.findChildCI(f.game, '..'), null);
  assert.equal(await pt.detectManagerDotnetMajor(f.exe), 10);
  fx.write(f.exe, 'MZ');
  assert.equal(await pt.detectManagerDotnetMajor(f.exe), null);
  const helper = fx.write(path.join(f.root, '7za'), 'test', 0o644);
  assert.equal(linux.ensureExecutable(helper), helper);
  fs.accessSync(helper, fs.constants.X_OK);
});
