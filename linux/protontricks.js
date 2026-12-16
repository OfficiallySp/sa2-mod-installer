'use strict';

// Protontricks integration: run Windows programs and winetricks verbs inside
// Sonic Adventure 2's own Proton prefix (Steam app 213610).
//
// Supports protontricks installed natively (distro package / pipx) and the
// Flathub build (com.github.Matoking.protontricks, the usual choice on Steam
// Deck). The Flatpak is sandboxed, so we also work out which Steam library
// folders it cannot see and how to grant access - narrowly, and never to
// home, / or system directories.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { resolveOptions, sysPath, isPathInside, libraryFromGamePath } = require('./steam');
const { findExecutable, isExecutableFile } = require('./process');

const PROTONTRICKS_FLATPAK_ID = 'com.github.Matoking.protontricks';

// Fallback for the Flathub build's filesystem permissions (finish-args in
// flathub/com.github.Matoking.protontricks), used only when the installed
// app's own metadata file cannot be read.
const FLATPAK_DEFAULT_FILESYSTEMS = [
  '~/.var/app/com.valvesoftware.Steam',
  '~/.local/share/Steam',
  '~/.steam',
  '~/snap/steam',
  '~/.snap/data/steam',
  'xdg-desktop',
  'xdg-documents',
  'xdg-pictures',
  'xdg-music',
  'xdg-videos',
  'xdg-download'
];

// The SA Mod Manager release this was written against targets .NET 10. The
// installer reads the real requirement from the downloaded executable (see
// detectManagerDotnetMajor) and only falls back to this.
const DEFAULT_DOTNET_MAJOR = 10;

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function isDir(p) {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function readTextOrNull(p, maxBytes = 8 * 1024 * 1024) {
  try {
    const st = await fsp.stat(p);
    if (!st.isFile() || st.size > maxBytes) return null;
    return await fsp.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

// Locate an installed Flatpak app. `path` is the `current` deployment; the
// app's permissions live in <path>/active/metadata and its files (including
// the bundled winetricks) in <path>/active/files.
async function findFlatpakApp(appId, opts) {
  const o = resolveOptions(opts);
  const candidates = [
    { scope: 'user', path: path.join(o.env.XDG_DATA_HOME || path.join(o.homeDir, '.local', 'share'), 'flatpak', 'app', appId, 'current') },
    { scope: 'system', path: sysPath(o, path.join('/var/lib/flatpak/app', appId, 'current')) }
  ];
  for (const c of candidates) {
    if (await exists(c.path)) {
      return {
        scope: c.scope,
        path: c.path,
        metadataPath: path.join(c.path, 'active', 'metadata'),
        filesPath: path.join(c.path, 'active', 'files')
      };
    }
  }
  return null;
}

// Returns { available, kind: 'flatpak'|'native'|null, native, flatpak,
// flatpakBin }. Prefers the Flatpak (it bundles a current winetricks); set
// SA2_PROTONTRICKS=native to prefer a native install.
async function detectProtontricks(opts) {
  const o = resolveOptions(opts);
  const findOpts = { env: o.env, homeDir: o.homeDir, sysRoot: o.sysRoot };

  const nativeTricks = await findExecutable('protontricks', findOpts);
  const nativeLaunch = await findExecutable('protontricks-launch', findOpts);
  const native = nativeTricks && nativeLaunch ? { protontricks: nativeTricks, launch: nativeLaunch } : null;

  const flatpakBin = await findExecutable('flatpak', findOpts);
  const flatpakApp = flatpakBin ? await findFlatpakApp(PROTONTRICKS_FLATPAK_ID, o) : null;
  const flatpak = flatpakApp ? { flatpak: flatpakBin, ...flatpakApp } : null;

  const preference = String(o.env.SA2_PROTONTRICKS || '').toLowerCase();
  let kind = null;
  if (preference === 'native' && native) kind = 'native';
  else if (preference === 'flatpak' && flatpak) kind = 'flatpak';
  else if (flatpak) kind = 'flatpak';
  else if (native) kind = 'native';

  return { available: kind !== null, kind, native, flatpak, flatpakBin };
}

// ---------------------------------------------------------------------------
// Winetricks (does it exist, and does it know the verbs we need?)
// ---------------------------------------------------------------------------

// Where the winetricks that protontricks will use lives. Native protontricks
// honours $WINETRICKS and otherwise runs `winetricks` from PATH; the Flatpak
// bundles its own copy in /app/bin.
async function findWinetricks(ptInfo, opts) {
  const o = resolveOptions(opts);
  if (!ptInfo || !ptInfo.kind) return null;
  if (ptInfo.kind === 'flatpak') {
    // Always bundled with the Flathub build; the script is only read to check
    // its verbs, so an unreadable copy just means "unverified".
    const p = ptInfo.flatpak.filesPath ? path.join(ptInfo.flatpak.filesPath, 'bin', 'winetricks') : null;
    return { path: p, found: true, source: 'flatpak' };
  }
  if (o.env.WINETRICKS) {
    return { path: o.env.WINETRICKS, found: await isExecutableFile(o.env.WINETRICKS), source: 'env' };
  }
  const p = await findExecutable('winetricks', { env: o.env, homeDir: o.homeDir, sysRoot: o.sysRoot });
  return { path: p, found: Boolean(p), source: 'path' };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Inspect a winetricks script: its version and which of `verbs` it defines
// (each verb is declared with a `w_metadata <verb> <category>` line).
// Returns { readable, version, supported: {verb: true|false} }.
async function inspectWinetricks(scriptPath, verbs) {
  const text = scriptPath ? await readTextOrNull(scriptPath) : null;
  if (!text) return { readable: false, version: null, supported: Object.fromEntries(verbs.map((v) => [v, null])) };
  const version = (text.match(/^WINETRICKS_VERSION=["']?([^"'\s]+)/m) || [])[1] || null;
  const supported = {};
  for (const verb of verbs) {
    supported[verb] = new RegExp(`^\\s*w_metadata\\s+${escapeRegExp(verb)}\\s`, 'm').test(text);
  }
  return { readable: true, version, supported };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function buildLaunchCommand(pt, { appId, exePath }) {
  if (pt.kind === 'flatpak') {
    return {
      file: pt.flatpak.flatpak,
      args: ['run', '--command=protontricks-launch', PROTONTRICKS_FLATPAK_ID, '--appid', String(appId), exePath]
    };
  }
  if (pt.kind === 'native') {
    return { file: pt.native.launch, args: ['--appid', String(appId), exePath] };
  }
  throw new Error('Protontricks is not installed');
}

// `protontricks <APPID> -q <verbs>`: everything after the app id goes to
// winetricks; -q makes it unattended.
function buildWinetricksCommand(pt, { appId, verbs }) {
  const args = [String(appId), '-q', ...verbs];
  if (pt.kind === 'flatpak') return { file: pt.flatpak.flatpak, args: ['run', PROTONTRICKS_FLATPAK_ID, ...args] };
  if (pt.kind === 'native') return { file: pt.native.protontricks, args };
  throw new Error('Protontricks is not installed');
}

// `grants` are { path, mode: 'rw'|'ro' } objects (plain strings mean rw).
function flatpakFilesystemArg(grant) {
  const g = typeof grant === 'string' ? { path: grant, mode: 'rw' } : grant;
  return `--filesystem=${g.path}${g.mode === 'ro' ? ':ro' : ''}`;
}

function buildFlatpakOverrideCommand(flatpakBin, grants) {
  return {
    file: flatpakBin || 'flatpak',
    args: ['override', '--user', ...grants.map(flatpakFilesystemArg), PROTONTRICKS_FLATPAK_ID]
  };
}

// Commands shown to the user when protontricks is missing (Flatpak form,
// which is what Protontricks recommends and what Discover installs on Deck).
function suggestedCommands({ appId, exePath, verbs }) {
  const pt = { kind: 'flatpak', flatpak: { flatpak: 'flatpak' } };
  return {
    install: `flatpak install --user flathub ${PROTONTRICKS_FLATPAK_ID}`,
    launch: buildLaunchCommand(pt, { appId, exePath }),
    prerequisites: buildWinetricksCommand(pt, { appId, verbs })
  };
}

// ---------------------------------------------------------------------------
// Flatpak sandbox permissions
// ---------------------------------------------------------------------------

function parseFlatpakFilesystems(keyfileText) {
  if (!keyfileText) return [];
  let section = '';
  const out = [];
  for (const raw of keyfileText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) {
      section = sec[1];
      continue;
    }
    if (section !== 'Context') continue;
    const m = line.match(/^filesystems\s*=\s*(.*)$/);
    if (m) out.push(...m[1].split(';').map((s) => s.trim()).filter(Boolean));
  }
  return out;
}

const XDG_DIR_DEFAULTS = {
  'xdg-desktop': 'Desktop',
  'xdg-documents': 'Documents',
  'xdg-download': 'Downloads',
  'xdg-music': 'Music',
  'xdg-pictures': 'Pictures',
  'xdg-videos': 'Videos',
  'xdg-public-share': 'Public',
  'xdg-templates': 'Templates'
};

function splitMode(entry) {
  const m = entry.match(/^(.*?)(?::(ro|rw|create))?$/);
  return { name: m[1], mode: m[2] === 'ro' ? 'ro' : 'rw' };
}

// Expand a flatpak filesystem entry to an absolute host path, or null for
// entries that don't map to a directory tree we care about.
function expandFlatpakFilesystem(entry, opts) {
  const o = resolveOptions(opts);
  const e = splitMode(entry).name;
  if (e === 'host') return '/';
  if (e === 'home' || e === '~') return o.homeDir;
  if (e.startsWith('~/')) return path.join(o.homeDir, e.slice(2));
  if (e.startsWith('/')) return e;
  const xdg = e.match(/^(xdg-[a-z-]+)(?:\/(.*))?$/);
  if (xdg) {
    const [, name, rest] = xdg;
    let base = null;
    if (XDG_DIR_DEFAULTS[name]) base = path.join(o.homeDir, XDG_DIR_DEFAULTS[name]);
    else if (name === 'xdg-data') base = o.env.XDG_DATA_HOME || path.join(o.homeDir, '.local', 'share');
    else if (name === 'xdg-config') base = o.env.XDG_CONFIG_HOME || path.join(o.homeDir, '.config');
    else if (name === 'xdg-cache') base = o.env.XDG_CACHE_HOME || path.join(o.homeDir, '.cache');
    if (!base) return null;
    return rest ? path.join(base, rest) : base;
  }
  // host-os, host-etc, xdg-run/..., etc. are not Steam library locations.
  return null;
}

// Effective host paths the Protontricks Flatpak can access, as
// [{ path, mode: 'rw'|'ro' }]: the installed app's own permissions (or the
// Flathub defaults) plus system/user overrides, global and app-specific,
// applied in the same order flatpak does.
async function flatpakAllowedPaths(opts, { metadataPath } = {}) {
  const o = resolveOptions(opts);
  let base = null;
  if (metadataPath) {
    const meta = await readTextOrNull(metadataPath);
    if (meta) base = parseFlatpakFilesystems(meta);
  }
  const entries = [...(base || FLATPAK_DEFAULT_FILESYSTEMS)];
  const userOverrides = path.join(o.env.XDG_DATA_HOME || path.join(o.homeDir, '.local', 'share'), 'flatpak', 'overrides');
  const files = [
    sysPath(o, '/var/lib/flatpak/overrides/global'),
    sysPath(o, path.join('/var/lib/flatpak/overrides', PROTONTRICKS_FLATPAK_ID)),
    path.join(userOverrides, 'global'),
    path.join(userOverrides, PROTONTRICKS_FLATPAK_ID)
  ];
  for (const file of [...new Set(files)]) {
    const text = await readTextOrNull(file);
    if (!text) continue;
    for (const fsEntry of parseFlatpakFilesystems(text)) {
      const negated = fsEntry.startsWith('!');
      const name = splitMode(negated ? fsEntry.slice(1) : fsEntry).name;
      // A later entry for the same location replaces an earlier one.
      for (let i = entries.length - 1; i >= 0; i--) {
        if (splitMode(entries[i]).name === name) entries.splice(i, 1);
      }
      if (!negated) entries.push(fsEntry);
    }
  }
  const out = [];
  for (const entry of entries) {
    const p = expandFlatpakFilesystem(entry, o);
    if (!p) continue;
    const { mode } = splitMode(entry);
    const existing = out.find((x) => x.path === p);
    if (existing) {
      if (mode === 'rw') existing.mode = 'rw';
    } else {
      out.push({ path: p, mode });
    }
  }
  return out;
}

async function realOrSelf(p) {
  try {
    return await fsp.realpath(p);
  } catch {
    return p;
  }
}

function asAllowed(a) {
  return typeof a === 'string' ? { path: a, mode: 'rw' } : a;
}

// Can the sandbox reach `target` with at least `mode` ('ro' or 'rw')?
async function flatpakCanAccess(target, allowedPaths, mode = 'ro') {
  const realTarget = await realOrSelf(target);
  for (const raw of allowedPaths) {
    const allowed = asAllowed(raw);
    if (mode === 'rw' && allowed.mode !== 'rw') continue;
    if (isPathInside(target, allowed.path) || isPathInside(realTarget, allowed.path)) return true;
    const realAllowed = await realOrSelf(allowed.path);
    if (isPathInside(realTarget, realAllowed)) return true;
  }
  return false;
}

// Which of `needs` ([{ path, mode }] or plain paths, meaning rw) the
// Protontricks Flatpak cannot access. Returns [{ path, mode }].
async function flatpakMissingAccess(needs, opts, { metadataPath } = {}) {
  const allowed = await flatpakAllowedPaths(opts, { metadataPath });
  const missing = [];
  for (const raw of needs) {
    const need = typeof raw === 'string' ? { path: raw, mode: 'rw' } : raw;
    if (!need || !need.path) continue;
    const dup = missing.find((m) => m.path === need.path);
    if (dup) {
      if (need.mode === 'rw') dup.mode = 'rw';
      continue;
    }
    if (!(await flatpakCanAccess(need.path, allowed, need.mode))) missing.push({ path: need.path, mode: need.mode });
  }
  return missing;
}

// Locations an automatic grant must never cover: the whole filesystem, home,
// mount-point parents and system trees. Granting one of these would expose
// far more than a Steam library to the sandbox.
const SYSTEM_DIRS = [
  '/bin', '/boot', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/libx32', '/opt', '/proc', '/root',
  '/run', '/sbin', '/srv', '/sys', '/tmp', '/usr', '/var', '/home', '/media', '/mnt', '/run/media',
  '/var/home', '/var/mnt', '/var/run'
];
const SYSTEM_TREES = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/proc', '/root', '/sbin', '/sys', '/usr', '/var/lib', '/var/log', '/run/user'];

// Returns null when `p` is acceptable for an automatic `flatpak override`,
// otherwise a short reason. Callers show such paths as a manual command
// instead of granting them.
function unsafeGrantReason(p, opts) {
  const o = resolveOptions(opts);
  if (typeof p !== 'string' || !path.isAbsolute(p)) return 'is not an absolute path';
  if (path.resolve(p) !== p) return 'is not a normalized path';
  // Flatpak parses ":ro"-style suffixes and stores ';'-separated lists.
  if (/[:;\n\r\0]/.test(p)) return 'contains characters flatpak cannot store safely';
  const home = path.resolve(o.homeDir);
  if (p === home || isPathInside(home, p)) return 'is your home folder or contains it';
  // Evaluate system locations relative to opts.sysRoot (tests) as well.
  let norm = p;
  if (o.sysRoot !== '/' && isPathInside(p, o.sysRoot)) norm = path.join('/', path.relative(o.sysRoot, p));
  if (norm === '/' || p === '/') return 'is the root filesystem';
  if (SYSTEM_DIRS.includes(norm)) return 'is a system or mount-point parent folder';
  if (SYSTEM_TREES.some((t) => isPathInside(norm, t))) return 'is inside a system folder';
  const user = o.env.USER || o.env.LOGNAME || path.basename(home);
  for (const parent of ['/run/media', '/media', '/var/run/media']) {
    if (user && norm === path.join(parent, user)) return 'is the parent of all your removable drives';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Proton location (for Flatpak access)
// ---------------------------------------------------------------------------

// Proton writes <compatdata>/config_info on every launch: a version line
// followed by paths inside the Proton build it used (fonts, default_pfx,
// lib dirs). Returns the directory of that Proton build, or null.
async function protonDirFromConfigInfo(compatDataPath) {
  if (!compatDataPath) return null;
  const text = await readTextOrNull(path.join(compatDataPath, 'config_info'), 64 * 1024);
  if (!text) return null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('/')) continue;
    const parts = path.resolve(line).split(path.sep);
    for (let i = 0; i < parts.length - 1; i++) {
      const a = parts[i].toLowerCase();
      if ((a === 'common' && i > 0 && parts[i - 1].toLowerCase() === 'steamapps') || a === 'compatibilitytools.d') {
        if (parts[i + 1]) return parts.slice(0, i + 2).join(path.sep);
      }
    }
  }
  return null;
}

// Host paths the Protontricks Flatpak needs for SA2, as [{ path, mode }]:
// - the game's Steam library (rw): protontricks finds the app through the
//   library's appmanifest, and SA Mod Manager writes mods/the loader there;
// - the library holding the prefix (rw): winetricks installs into it;
// - the Proton build SA2 last ran with (ro). If Proton never recorded it, any
//   library holding a Proton build is requested read-only.
// `libraryHasProton(realPath)` is injected by the caller.
async function protontricksAccessNeeds(ctx, { libraryHasProton } = {}) {
  const needs = [];
  const push = (p, mode) => {
    if (!p) return;
    const existing = needs.find((n) => n.path === p);
    if (existing) {
      if (mode === 'rw') existing.mode = 'rw';
    } else {
      needs.push({ path: p, mode });
    }
  };
  push(ctx.libraryPath || ctx.gamePath, 'rw');
  push(ctx.compat && ctx.compat.library, 'rw');

  const protonDir = ctx.compat ? await protonDirFromConfigInfo(ctx.compat.compatDataPath) : null;
  if (protonDir && (await isDir(protonDir))) {
    // Grant the whole library when the Proton build is a Steam app (so
    // protontricks can read its appmanifest); compatibilitytools.d builds
    // only need their own folder.
    push(libraryFromGamePath(protonDir) || protonDir, 'ro');
  } else if (libraryHasProton) {
    for (const lib of ctx.libraries || []) {
      if (await libraryHasProton(lib.realPath)) push(lib.realPath, 'ro');
    }
  }
  return needs;
}

// ---------------------------------------------------------------------------
// Prefix inspection
// ---------------------------------------------------------------------------

// Read the .NET Desktop Runtime major version SA Mod Manager needs from the
// runtimeconfig.json embedded in its single-file executable. Scans in chunks
// so large executables are not loaded into memory at once.
async function detectManagerDotnetMajor(exePath) {
  let fh;
  try {
    const st = await fsp.stat(exePath);
    if (!st.isFile() || st.size > 512 * 1024 * 1024) return null;
    fh = await fsp.open(exePath, 'r');
    const chunk = 4 * 1024 * 1024;
    const overlap = 4096;
    const buf = Buffer.alloc(chunk + overlap);
    let carry = 0;
    let pos = 0;
    let tfmMajor = null;
    for (;;) {
      const { bytesRead } = await fh.read(buf, carry, chunk, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const text = buf.toString('latin1', 0, carry + bytesRead);
      const desktop =
        text.match(/"name"\s*:\s*"Microsoft\.WindowsDesktop\.App"\s*,\s*"version"\s*:\s*"(\d+)\./) ||
        text.match(/"version"\s*:\s*"(\d+)\.[^"]*"\s*,\s*"name"\s*:\s*"Microsoft\.WindowsDesktop\.App"/);
      if (desktop) return Number(desktop[1]);
      const tfm = text.match(/"tfm"\s*:\s*"net(\d+)\.\d+(?:-windows[^"]*)?"/);
      if (tfm && tfmMajor === null) tfmMajor = Number(tfm[1]);
      const keep = Math.min(overlap, carry + bytesRead);
      buf.copy(buf, 0, carry + bytesRead - keep, carry + bytesRead);
      carry = keep;
    }
    return tfmMajor;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function prerequisiteVerbs(dotnetMajor = DEFAULT_DOTNET_MAJOR) {
  // .NET Desktop Runtime for SA Mod Manager; 32-bit VC++ 2015-2022 runtime
  // for the SA2 Mod Loader (per X-Hax's requirements).
  return [`dotnetdesktop${dotnetMajor}`, 'vcrun2022'];
}

async function listDirs(p) {
  try {
    return (await fsp.readdir(p, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

// A .NET install root (C:\Program Files\dotnet) usable for Desktop Runtime
// `major`: hostfxr present, and matching Microsoft.NETCore.App and
// Microsoft.WindowsDesktop.App versions that actually contain their
// assemblies (an interrupted install can leave empty version folders).
async function inspectDotnetRoot(root, major) {
  const shared = path.join(root, 'shared');
  const desktop = [];
  for (const v of await listDirs(path.join(shared, 'Microsoft.WindowsDesktop.App'))) {
    const dir = path.join(shared, 'Microsoft.WindowsDesktop.App', v);
    if ((await exists(path.join(dir, 'PresentationFramework.dll'))) || (await exists(path.join(dir, 'System.Windows.Forms.dll')))) {
      desktop.push(v);
    }
  }
  const core = [];
  for (const v of await listDirs(path.join(shared, 'Microsoft.NETCore.App'))) {
    if (await exists(path.join(shared, 'Microsoft.NETCore.App', v, 'System.Private.CoreLib.dll'))) core.push(v);
  }
  let hostfxr = false;
  const fxrDir = path.join(root, 'host', 'fxr');
  for (const version of await listDirs(fxrDir)) {
    if (await exists(path.join(fxrDir, version, 'hostfxr.dll'))) {
      hostfxr = true;
      break;
    }
  }
  const want = (v) => Number(v.split('.')[0]) === Number(major);
  return {
    desktopVersions: desktop,
    ok: hostfxr && desktop.some(want) && core.some(want)
  };
}

async function inspectPrefix(prefixPath, { dotnetMajor = DEFAULT_DOTNET_MAJOR } = {}) {
  const none = { exists: false, win64: null, dotnetDesktop: false, dotnetVersions: [], dotnetVersionsX86: [], vcRedist: null };
  if (!prefixPath) return none;
  const driveC = path.join(prefixPath, 'drive_c');
  if (!(await isDir(driveC))) return none;

  // Proton prefixes are 64-bit; SA Mod Manager is a 64-bit program, so it
  // needs the x64 runtime in C:\Program Files\dotnet (winetricks'
  // dotnetdesktopN installs both x64 and x86 on a 64-bit prefix).
  const win64 = await isDir(path.join(driveC, 'windows', 'syswow64'));
  const native = await inspectDotnetRoot(path.join(driveC, 'Program Files', 'dotnet'), dotnetMajor);
  const x86 = win64 ? await inspectDotnetRoot(path.join(driveC, 'Program Files (x86)', 'dotnet'), dotnetMajor) : { desktopVersions: [] };

  // winetricks records installed verbs in <prefix>/winetricks.log.
  let vcRedist = null;
  const log = await readTextOrNull(path.join(prefixPath, 'winetricks.log'), 1024 * 1024);
  if (log !== null) {
    vcRedist = /^vcrun20(15|17|19|22)$/m.test(log) ? true : null;
  }
  // null = unknown: Proton ships builtin VC++ DLLs that often suffice.

  return {
    exists: true,
    win64,
    dotnetDesktop: native.ok,
    dotnetVersions: native.desktopVersions,
    dotnetVersionsX86: x86.desktopVersions,
    vcRedist
  };
}

module.exports = {
  PROTONTRICKS_FLATPAK_ID,
  FLATPAK_DEFAULT_FILESYSTEMS,
  DEFAULT_DOTNET_MAJOR,
  findFlatpakApp,
  detectProtontricks,
  findWinetricks,
  inspectWinetricks,
  buildLaunchCommand,
  buildWinetricksCommand,
  buildFlatpakOverrideCommand,
  flatpakFilesystemArg,
  suggestedCommands,
  parseFlatpakFilesystems,
  expandFlatpakFilesystem,
  flatpakAllowedPaths,
  flatpakCanAccess,
  flatpakMissingAccess,
  unsafeGrantReason,
  protonDirFromConfigInfo,
  protontricksAccessNeeds,
  detectManagerDotnetMajor,
  prerequisiteVerbs,
  inspectPrefix
};
