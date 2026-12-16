'use strict';

// Linux / Steam Deck support for the SA2 Mod Installer.
//
// main.js dispatches here when process.platform === 'linux'. This module has
// no Electron dependency; main.js passes in anything Electron-specific (log
// directory, progress callbacks).

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const steam = require('./steam');
const pt = require('./protontricks');
const proc = require('./process');
const binaries = require('./binaries');

// The installer saves the manager as SA2ModManager.exe; accept the upstream
// name too in case the user dropped it in by hand.
const MANAGER_EXE_NAMES = ['SA2ModManager.exe', 'SAModManager.exe'];
const GAME_PROCESS_NAMES = ['sonic2app.exe', 'Sonic Adventure 2.exe'];
const PREREQ_TIMEOUT_MS = 60 * 60 * 1000;

async function isFile(p) {
  try {
    return (await fsp.stat(p)).isFile();
  } catch {
    return false;
  }
}

async function findManagerExe(gamePath) {
  if (!gamePath) return null;
  for (const name of MANAGER_EXE_NAMES) {
    const p = await steam.findChildCI(gamePath, name);
    if (p && (await isFile(p))) return p;
  }
  return null;
}

async function libraryHasProton(libraryPath) {
  const steamapps = await steam.findChildCI(libraryPath, 'steamapps');
  if (!steamapps) return false;
  const common = await steam.findChildCI(steamapps, 'common');
  if (!common) return false;
  try {
    const entries = await fsp.readdir(common);
    return entries.some((e) => /^proton/i.test(e));
  } catch {
    return false;
  }
}

// Host paths the Protontricks Flatpak must be able to access for SA2 (see
// protontricks.protontricksAccessNeeds). Kept for callers that only want the
// list of paths.
async function pathsNeededByProtontricks(ctx) {
  return (await pt.protontricksAccessNeeds(ctx, { libraryHasProton })).map((n) => n.path);
}

// Flatpak access check for SA2. Grants that would be over-broad (home, /,
// system or mount-parent folders) are never offered as an automatic fix.
async function checkFlatpakAccess(ctx, ptInfo, o) {
  const needs = await pt.protontricksAccessNeeds(ctx, { libraryHasProton });
  const missing = await pt.flatpakMissingAccess(needs, o, { metadataPath: ptInfo.flatpak && ptInfo.flatpak.metadataPath });
  const grants = [];
  const refused = [];
  for (const m of missing) {
    const target = await fsp.realpath(m.path).catch(() => null);
    const reason = pt.unsafeGrantReason(m.path, o) ||
      (target !== m.path ? 'is unavailable or links to a different folder' : null);
    if (reason) refused.push({ ...m, reason });
    else grants.push(m);
  }
  return {
    ok: missing.length === 0,
    needs,
    missing: missing.map((m) => m.path),
    grants,
    refused,
    command: grants.length ? proc.formatCommand(pt.buildFlatpakOverrideCommand('flatpak', grants)) : null
  };
}

async function detectGame(opts) {
  return steam.detectSteamGame(opts);
}

async function collect(gamePath, opts) {
  const o = steam.resolveOptions(opts);
  const [ctx, ptInfo, isSteamDeck, managerExe, gameRunning] = await Promise.all([
    steam.getGameContext(gamePath, o),
    pt.detectProtontricks(o),
    steam.isSteamDeck(o),
    findManagerExe(gamePath),
    steam.isProcessRunning(GAME_PROCESS_NAMES, o)
  ]);

  const dotnetMajor = (managerExe && (await pt.detectManagerDotnetMajor(managerExe))) || pt.DEFAULT_DOTNET_MAJOR;
  const verbs = pt.prerequisiteVerbs(dotnetMajor);
  const prefix = { path: ctx.compat.prefixPath, ...(await pt.inspectPrefix(ctx.compat.prefixPath, { dotnetMajor })) };

  let flatpakAccess = null;
  if (ptInfo.kind === 'flatpak') flatpakAccess = await checkFlatpakAccess(ctx, ptInfo, o);

  // Which winetricks protontricks will run, and whether it knows our verbs.
  // Old distro winetricks packages predate dotnetdesktop8+.
  let winetricks = null;
  if (ptInfo.available) {
    const wt = await pt.findWinetricks(ptInfo, o);
    const info = wt && wt.found ? await pt.inspectWinetricks(wt.path, verbs) : { readable: false, version: null, supported: {} };
    const unsupported = verbs.filter((v) => info.supported[v] === false);
    winetricks = {
      path: wt ? wt.path : null,
      found: Boolean(wt && wt.found),
      source: wt ? wt.source : null,
      version: info.version,
      verified: info.readable,
      unsupportedVerbs: unsupported
    };
  }

  const exeForCommands = managerExe || path.join(gamePath || '.', MANAGER_EXE_NAMES[0]);
  let commands;
  if (ptInfo.available) {
    commands = {
      install: null,
      launch: proc.formatCommand(pt.buildLaunchCommand(ptInfo, { appId: o.appId, exePath: exeForCommands })),
      prerequisites: proc.formatCommand(pt.buildWinetricksCommand(ptInfo, { appId: o.appId, verbs }))
    };
  } else {
    const s = pt.suggestedCommands({ appId: o.appId, exePath: exeForCommands, verbs });
    commands = { install: s.install, launch: proc.formatCommand(s.launch), prerequisites: proc.formatCommand(s.prerequisites) };
  }

  const issues = [];
  if (!ptInfo.available) {
    issues.push({
      code: 'protontricks-missing',
      message: isSteamDeck
        ? 'Protontricks is not installed. Install "Protontricks" from the Discover store (Desktop Mode), then click Refresh.'
        : 'Protontricks is not installed. Install it (Flatpak recommended: flathub com.github.Matoking.protontricks), then click Refresh.'
    });
  }
  if (!prefix.exists) {
    issues.push({
      code: 'prefix-missing',
      message: "SA2's Proton prefix does not exist yet. Launch Sonic Adventure 2 once from Steam (it must run with Proton), close it, then click Refresh."
    });
  }
  if (flatpakAccess && !flatpakAccess.ok) {
    if (flatpakAccess.grants.length) {
      issues.push({
        code: 'flatpak-access',
        message: `The Protontricks Flatpak cannot access ${flatpakAccess.grants.map((g) => g.path).join(', ')}. Click "Allow access" (or run the command shown).`
      });
    }
    for (const r of flatpakAccess.refused) {
      issues.push({
        code: 'flatpak-access-manual',
        message: `The Protontricks Flatpak cannot access ${r.path}, and the installer will not grant it automatically because that folder ${r.reason}. Move Sonic Adventure 2 to a dedicated Steam library folder, or grant access yourself (e.g. with Flatseal) if you accept the risk.`
      });
    }
  }
  if (winetricks && !winetricks.found) {
    issues.push({
      code: 'winetricks-missing',
      message: 'winetricks was not found. Native Protontricks needs it: install winetricks from your distribution (or use the Protontricks Flatpak, which includes it), then click Refresh.'
    });
  } else if (winetricks && winetricks.unsupportedVerbs.length) {
    issues.push({
      code: 'winetricks-outdated',
      message: `Your winetricks${winetricks.version ? ` (${winetricks.version})` : ''} cannot install ${winetricks.unsupportedVerbs.join(', ')}. ` +
        (ptInfo.kind === 'flatpak'
          ? 'Update Protontricks (flatpak update com.github.Matoking.protontricks, or Discover > Updates), then click Refresh.'
          : 'Update winetricks (e.g. `winetricks --self-update` or a newer package) or use the Protontricks Flatpak, then click Refresh.')
    });
  }
  if (!managerExe) {
    issues.push({ code: 'manager-missing', message: 'SA Mod Manager was not found in the game folder. Run the installation first.' });
  }
  if (prefix.exists && !prefix.dotnetDesktop) {
    issues.push({
      code: 'dotnet-missing',
      message: `.NET ${dotnetMajor} Desktop Runtime is not installed in SA2's Proton prefix. SA Mod Manager will not start without it.`
    });
  }
  if (gameRunning) {
    issues.push({ code: 'game-running', message: 'Sonic Adventure 2 is running. Close it before changing its Proton prefix.' });
  }

  const flatpakOk = !flatpakAccess || flatpakAccess.ok;
  const status = {
    platform: 'linux',
    isSteamDeck,
    gamePath,
    appId: o.appId,
    steamFlavor: ctx.flavor,
    libraryPath: ctx.libraryPath,
    unmountedLibraries: ctx.unmountedLibraries,
    prefix,
    dotnetMajor,
    verbs,
    protontricks: {
      available: ptInfo.available,
      kind: ptInfo.kind,
      scope: ptInfo.flatpak && ptInfo.kind === 'flatpak' ? ptInfo.flatpak.scope : null
    },
    flatpakAvailable: Boolean(ptInfo.flatpakBin),
    flatpakAccess,
    winetricks,
    manager: { path: managerExe, exists: Boolean(managerExe) },
    gameRunning,
    commands,
    issues,
    canInstallPrerequisites:
      ptInfo.available && prefix.exists && flatpakOk && !gameRunning &&
      Boolean(winetricks && winetricks.found && winetricks.unsupportedVerbs.length === 0),
    canLaunchManager: ptInfo.available && prefix.exists && flatpakOk && !gameRunning && Boolean(managerExe)
  };
  return { o, ctx, ptInfo, status };
}

async function getStatus(gamePath, opts) {
  return (await collect(gamePath, opts)).status;
}

function failure(code, message, status, extra = {}) {
  return { ok: false, code, message, status, ...extra };
}

let busy = null;
async function exclusive(name, fn) {
  if (busy) return { ok: false, code: 'busy', message: `Please wait for "${busy}" to finish.` };
  busy = name;
  try {
    return await fn();
  } finally {
    busy = null;
  }
}

function firstIssue(status, codes) {
  return status.issues.find((i) => codes.includes(i.code));
}

const PREREQ_BLOCKERS = [
  'protontricks-missing',
  'prefix-missing',
  'flatpak-access',
  'flatpak-access-manual',
  'winetricks-missing',
  'winetricks-outdated',
  'game-running'
];
const LAUNCH_BLOCKERS = ['protontricks-missing', 'prefix-missing', 'flatpak-access', 'flatpak-access-manual', 'manager-missing', 'game-running'];

// Install .NET Desktop Runtime + VC++ into SA2's prefix via protontricks.
// Success is only reported when the runtime is verifiably present in the
// prefix afterwards; protontricks' exit code alone is not trusted.
async function installPrerequisites(gamePath, { onLine, timeoutMs = PREREQ_TIMEOUT_MS, ...opts } = {}) {
  return exclusive('Install prerequisites', async () => {
    const { o, ptInfo, status } = await collect(gamePath, opts);
    const blocker = firstIssue(status, PREREQ_BLOCKERS);
    if (blocker) return failure(blocker.code, blocker.message, status);
    if (!status.canInstallPrerequisites) {
      return failure('not-ready', 'The Proton setup is not ready for installing prerequisites. Click Refresh.', status);
    }

    const cmd = pt.buildWinetricksCommand(ptInfo, { appId: o.appId, verbs: status.verbs });
    if (onLine) onLine(`$ ${proc.formatCommand(cmd)}`);
    let result;
    try {
      result = await proc.runCommand(cmd, {
        env: proc.sanitizeChildEnv(o.env, { homeDir: o.homeDir }),
        cwd: gamePath,
        onLine,
        timeoutMs
      });
    } catch (err) {
      return failure('spawn-failed', `Could not run protontricks: ${err.message}`, status);
    }

    const after = await getStatus(gamePath, opts);
    const extra = { output: result.output };
    if (result.timedOut) return failure('timeout', 'Protontricks took too long and was stopped.', after, extra);
    if (result.code !== 0) {
      const unknownVerb = /unknown arg|invalid argument|unknown verb/i.test(result.output);
      return failure(
        'protontricks-failed',
        unknownVerb
          ? `Your winetricks does not know one of: ${status.verbs.join(', ')}. Update Protontricks/winetricks and try again.`
          : `Protontricks exited with ${result.code === null ? `signal ${result.signal}` : `code ${result.code}`}. See the log above.`,
        after,
        extra
      );
    }
    if (!after.prefix.dotnetDesktop) {
      const skipped = /already installed, skipping/i.test(result.output);
      return failure(
        'dotnet-not-detected',
        `Protontricks finished, but the .NET ${after.dotnetMajor} Desktop Runtime (x64) is still not installed in SA2's prefix.` +
          (skipped
            ? ' winetricks believed it was already installed; run the prerequisites command from the terminal with --force added after -q.'
            : ' See the log above.'),
        after,
        extra
      );
    }
    const warnings = [];
    if (!after.prefix.vcRedist) {
      warnings.push('winetricks did not record the Visual C++ 2015-2022 runtime. Proton\'s built-in version is usually sufficient.');
    }
    return { ok: true, status: after, warnings, ...extra };
  });
}

// Start SA Mod Manager inside SA2's Proton prefix, detached from the installer.
async function launchModManager(gamePath, { logDir, force = false, watchMs, ...opts } = {}) {
  return exclusive('Open SA Mod Manager', async () => {
    const { o, ptInfo, status } = await collect(gamePath, opts);
    const blockers = [...LAUNCH_BLOCKERS];
    if (!force) blockers.push('dotnet-missing');
    const blocker = firstIssue(status, blockers);
    if (blocker) return failure(blocker.code, blocker.message, status);

    const cmd = pt.buildLaunchCommand(ptInfo, { appId: o.appId, exePath: status.manager.path });
    try {
      const res = await proc.launchDetached(cmd, {
        env: proc.sanitizeChildEnv(o.env, { homeDir: o.homeDir }),
        cwd: gamePath,
        logFile: logDir ? path.join(logDir, 'sa-mod-manager-launch.log') : null,
        watchMs
      });
      if (!res.launched) {
        const how = res.code === null ? `signal ${res.signal}` : `code ${res.code}`;
        return failure('launch-failed', `SA Mod Manager exited immediately (${how}).`, status, { output: res.output, logFile: res.logFile });
      }
      return { ok: true, status, command: proc.formatCommand(cmd), ...res };
    } catch (err) {
      return failure('spawn-failed', `Could not start protontricks-launch: ${err.message}`, status);
    }
  });
}

// Let the Protontricks Flatpak access the Steam libraries SA2 needs
// (`flatpak override --user --filesystem=<library>[:ro] ...`). Only the
// specific library folders computed in collect() are granted - never home,
// / or system folders. Preserve unrelated user and system overrides.
async function grantFlatpakAccess(gamePath, opts = {}) {
  return exclusive('Allow Protontricks access', async () => {
    const { o, ptInfo, status } = await collect(gamePath, opts);
    if (ptInfo.kind !== 'flatpak' || !status.flatpakAccess || status.flatpakAccess.ok) {
      return { ok: true, status, changed: false };
    }
    const grants = status.flatpakAccess.grants.filter((g) => !pt.unsafeGrantReason(g.path, o));
    if (!grants.length) {
      const manual = firstIssue(status, ['flatpak-access-manual']);
      return failure('flatpak-manual', manual ? manual.message : 'Nothing can be granted automatically.', status);
    }
    // Recompute on click and require an exact match to what the user saw.
    const approved = opts.approvedGrants;
    if (!Array.isArray(approved) || approved.length !== grants.length ||
        grants.some((g, i) => g.path !== approved[i]?.path || g.mode !== approved[i]?.mode)) {
      return failure('permissions-changed', 'The list of Steam folders changed. Review the permissions and try again.', status);
    }
    const cmd = pt.buildFlatpakOverrideCommand(ptInfo.flatpak.flatpak, grants);
    let result;
    try {
      result = await proc.runCommand(cmd, { env: proc.sanitizeChildEnv(o.env, { homeDir: o.homeDir }), timeoutMs: 60000 });
    } catch (err) {
      return failure('spawn-failed', `Could not run flatpak: ${err.message}`, status);
    }
    const after = await getStatus(gamePath, opts);
    if (result.code !== 0) return failure('flatpak-failed', `flatpak override failed: ${result.output}`, after);
    if (after.flatpakAccess && after.flatpakAccess.grants.length) {
      return failure('flatpak-not-applied', 'flatpak override ran, but the access is still missing. Check with Flatseal or `flatpak override --user --show com.github.Matoking.protontricks`.', after);
    }
    const refused = firstIssue(after, ['flatpak-access-manual']);
    if (refused) return failure(refused.code, refused.message, after, { changed: true });
    return { ok: true, status: after, changed: true, command: proc.formatCommand(cmd) };
  });
}

module.exports = {
  MANAGER_EXE_NAMES,
  steam,
  protontricks: pt,
  process: proc,
  binaries,
  findManagerExe,
  pathsNeededByProtontricks,
  checkFlatpakAccess,
  libraryHasProton,
  detectGame,
  getStatus,
  installPrerequisites,
  launchModManager,
  grantFlatpakAccess,
  isValidGameDir: steam.isValidGameDir,
  resolveGameDirFromSelection: steam.resolveGameDirFromSelection,
  ensureExecutable: binaries.ensureExecutable
};
