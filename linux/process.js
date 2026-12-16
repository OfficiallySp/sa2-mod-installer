'use strict';

// Process helpers for running host tools (protontricks, flatpak) from the
// installer on Linux, including when it runs as an AppImage.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');

// Variables an AppImage / Electron runtime may set that must not leak into
// host programs: pointing a host Python (protontricks) or Wine at the
// AppImage's bundled libraries breaks them in confusing ways.
const PATH_LIKE_VARS = [
  'PATH',
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'XDG_DATA_DIRS',
  'PYTHONPATH',
  'PERLLIB',
  'GSETTINGS_SCHEMA_DIR',
  'QT_PLUGIN_PATH',
  'GST_PLUGIN_SYSTEM_PATH',
  'GST_PLUGIN_SYSTEM_PATH_1_0',
  'GTK_PATH',
  'GIO_EXTRA_MODULES'
];
const DROP_VARS = ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'CHROME_DESKTOP', 'PYTHONHOME', 'APPDIR', 'APPIMAGE', 'ARGV0', 'OWD'];

function sanitizeChildEnv(env = process.env, { homeDir } = {}) {
  const out = { ...env };
  const appDir = env.APPDIR;

  if (appDir) {
    const prefix = appDir.endsWith('/') ? appDir : appDir + '/';
    for (const key of PATH_LIKE_VARS) {
      if (!out[key]) continue;
      const kept = out[key].split(':').filter((p) => p && p !== appDir && !p.startsWith(prefix));
      if (kept.length) out[key] = kept.join(':');
      else delete out[key];
    }
  }
  for (const key of DROP_VARS) delete out[key];

  // Electron overrides XDG_CURRENT_DESKTOP for itself and keeps the original.
  if (out.ORIGINAL_XDG_CURRENT_DESKTOP) {
    out.XDG_CURRENT_DESKTOP = out.ORIGINAL_XDG_CURRENT_DESKTOP;
    delete out.ORIGINAL_XDG_CURRENT_DESKTOP;
  }

  // pipx installs protontricks/winetricks into ~/.local/bin, which is often
  // missing from PATH for apps started from a desktop launcher.
  const home = homeDir || out.HOME;
  const base = (out.PATH || '/usr/local/bin:/usr/bin:/bin').split(':');
  if (home && !base.includes(path.join(home, '.local', 'bin'))) base.push(path.join(home, '.local', 'bin'));
  out.PATH = base.filter((p) => path.isAbsolute(p)).join(':');
  return out;
}

async function isExecutableFile(p) {
  try {
    const st = await fsp.stat(p);
    if (!st.isFile()) return false;
    await fsp.access(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Locate an executable on PATH plus well-known install locations.
async function findExecutable(name, { env = process.env, homeDir, sysRoot = '/', extraDirs = [] } = {}) {
  const home = homeDir || env.HOME;
  const sys = (p) => (sysRoot === '/' ? p : path.join(sysRoot, p));
  // Only absolute PATH entries: an empty or relative entry would resolve
  // against the current directory, which may be a downloaded game folder.
  const dirs = [
    ...(env.PATH || '').split(':').filter((d) => d && path.isAbsolute(d)),
    ...extraDirs,
    home ? path.join(home, '.local', 'bin') : null,
    sys('/usr/local/bin'),
    sys('/usr/bin'),
    sys('/bin')
  ].filter(Boolean);
  for (const dir of [...new Set(dirs)]) {
    const candidate = path.join(dir, name);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][A-Za-z0-9]|\x1b[=>]/g;

function stripAnsi(s) {
  return s.replace(ANSI_RE, '');
}

// Split a byte stream into lines (handles \r progress updates and partial
// chunks) and call onLine for each non-empty line.
function createLineSplitter(onLine) {
  let buf = '';
  return {
    push(chunk) {
      buf += chunk.toString('utf8');
      const parts = buf.split(/\r\n|\n|\r/);
      buf = parts.pop().slice(-4096);
      for (const part of parts) {
        const line = stripAnsi(part.slice(-4096)).trimEnd();
        if (line) onLine(line);
      }
    },
    flush() {
      const line = stripAnsi(buf).trimEnd();
      buf = '';
      if (line) onLine(line);
    }
  };
}

// Run a command (no shell) and collect its output. Resolves with
// { code, signal, timedOut, output } and only rejects if it cannot start.
function runCommand(cmd, { env, cwd, onLine, timeoutMs = 0, maxLines = 400 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // Own process group so a timeout can stop wine/winetricks children too.
      child = spawn(cmd.file, cmd.args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (err) {
      reject(err);
      return;
    }
    const lines = [];
    const splitter = createLineSplitter((line) => {
      lines.push(line);
      if (lines.length > maxLines) lines.shift();
      if (onLine) {
        try {
          onLine(line);
        } catch {
          // A broken listener must not kill the command.
        }
      }
    });
    child.stdout.on('data', (d) => splitter.push(d));
    child.stderr.on('data', (d) => splitter.push(d));

    let timedOut = false;
    let timer = null;
    let forceTimer = null;
    if (timeoutMs > 0) {
      const killTree = (signal) => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch {
          // already gone
        }
      };
      timer = setTimeout(() => {
        timedOut = true;
        killTree('SIGTERM');
        forceTimer = setTimeout(() => killTree('SIGKILL'), 5000).unref();
      }, timeoutMs);
    }

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      splitter.flush();
      resolve({ code, signal, timedOut, output: lines.join('\n') });
    });
  });
}

// Start a long-lived GUI program (e.g. the mod manager under Proton) fully
// detached, with output going to a log file rather than a pipe so it keeps
// running after the installer closes. Waits `watchMs` to catch immediate
// failures (missing prefix, bad permissions) and reports them.
function launchDetached(cmd, { env, cwd, logFile, watchMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let fd = 'ignore';
    if (logFile) {
      try {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        // The log can contain paths from the user's home: keep it private.
        fd = fs.openSync(logFile, 'w', 0o600);
        try {
          fs.fchmodSync(fd, 0o600); // the file may pre-date this version
        } catch {
          // not our file system to change; keep going
        }
      } catch {
        fd = 'ignore';
      }
    }
    let child;
    try {
      child = spawn(cmd.file, cmd.args, { env, cwd, detached: true, stdio: ['ignore', fd, fd] });
    } catch (err) {
      if (typeof fd === 'number') fs.closeSync(fd);
      reject(err);
      return;
    }
    if (typeof fd === 'number') fs.closeSync(fd);

    let settled = false;
    const readLog = () => {
      if (!logFile) return '';
      try {
        const log = fs.openSync(logFile, 'r');
        let text;
        try {
          const size = fs.fstatSync(log).size;
          const buf = Buffer.alloc(Math.min(size, 64 * 1024));
          const n = fs.readSync(log, buf, 0, buf.length, size - buf.length);
          text = stripAnsi(buf.toString('utf8', 0, n));
        } finally {
          fs.closeSync(log);
        }
        return text.split(/\r?\n/).filter(Boolean).slice(-40).join('\n');
      } catch {
        return '';
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({ launched: true, pid: child.pid, logFile });
    }, watchMs);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ launched: code === 0, exitedEarly: true, code, signal, output: readLog(), logFile });
    });
  });
}

// Quote a command for display / copy-paste into a POSIX shell.
function shellQuote(arg) {
  if (arg === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

function formatCommand(cmd, { displayName } = {}) {
  const file = displayName || path.basename(cmd.file);
  return [file, ...cmd.args].map(shellQuote).join(' ');
}

module.exports = {
  sanitizeChildEnv,
  isExecutableFile,
  findExecutable,
  stripAnsi,
  createLineSplitter,
  runCommand,
  launchDetached,
  shellQuote,
  formatCommand
};
