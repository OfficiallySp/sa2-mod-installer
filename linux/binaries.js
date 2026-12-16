'use strict';

// Make sure a bundled helper binary (7za from 7zip-bin) can actually be
// executed on Linux. Packaged builds can lose the executable bit, and an
// AppImage is mounted read-only, so chmod is not always possible; in that
// case the binary is copied to a writable cache directory and made
// executable there.

const fs = require('fs');
const path = require('path');

function isExecutable(p, fsImpl = fs) {
  try {
    const st = fsImpl.statSync(p);
    if (!st.isFile()) return false;
    fsImpl.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Returns a path that is executable, or the original path if nothing worked
// (the caller then reports a clear "cannot execute" error). `fsImpl` exists
// for tests.
function ensureExecutable(binaryPath, { fallbackDir, fsImpl = fs } = {}) {
  const io = fsImpl;
  if (!binaryPath || !io.existsSync(binaryPath)) return binaryPath;
  if (isExecutable(binaryPath, io)) return binaryPath;

  try {
    io.chmodSync(binaryPath, 0o755);
    if (isExecutable(binaryPath, io)) return binaryPath;
  } catch {
    // read-only filesystem (AppImage) or not our file
  }

  if (!fallbackDir) return binaryPath;
  try {
    const target = path.join(fallbackDir, path.basename(binaryPath));
    const src = io.statSync(binaryPath);
    let upToDate = false;
    try {
      const dst = io.statSync(target);
      upToDate = dst.size === src.size && dst.mtimeMs >= src.mtimeMs;
    } catch {
      upToDate = false;
    }
    if (!upToDate) {
      io.mkdirSync(fallbackDir, { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      io.copyFileSync(binaryPath, tmp);
      io.chmodSync(tmp, 0o755);
      io.renameSync(tmp, target);
    } else if (!isExecutable(target, io)) {
      io.chmodSync(target, 0o755);
    }
    if (isExecutable(target, io)) return target;
  } catch {
    // fall through
  }
  return binaryPath;
}

module.exports = { isExecutable, ensureExecutable };
