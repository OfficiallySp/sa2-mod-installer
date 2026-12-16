'use strict';

// Cross-platform filesystem safety helpers: atomic writes, Windows-friendly
// rename/remove retries, transactional directory swap, Zip Slip path validation,
// symlink checks, stale temp cleanup, and streaming-safe magic byte detection.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EMFILE']);
const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const WORKDIR_PREFIX = '.sa2-installer-tmp-';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomToken(bytes = 6) {
  return crypto.randomBytes(bytes).toString('hex');
}

async function retryFsOp(fn, { retries = 5, baseDelayMs = 30 } = {}) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (!err || !TRANSIENT_FS_CODES.has(err.code) || attempt >= retries) {
        throw err;
      }
      const waitMs = baseDelayMs * Math.pow(2, attempt);
      attempt++;
      await delay(waitMs);
    }
  }
}

async function renameWithRetry(src, dst, opts) {
  return retryFsOp(() => fsp.rename(src, dst), opts);
}

async function removeWithRetry(targetPath, opts) {
  return retryFsOp(() => fsp.rm(targetPath, { recursive: true, force: true }), opts);
}

async function pathExists(p) {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

// Atomically write data to `filePath` via a same-directory temp file + fsync +
// rename. When `backup` is true and an existing regular file is present, a
// `.bak` copy is written atomically first so recovery is possible after crashes.
async function atomicWriteFile(filePath, data, options = {}) {
  const {
    encoding = 'utf8',
    mode,
    backup = false,
    fsync = true,
    retries = 5
  } = options;

  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  await fsp.mkdir(dir, { recursive: true });

  if (backup) {
    try {
      const st = await fsp.lstat(filePath);
      if (st.isFile()) {
        const bakPath = `${filePath}.bak`;
        const bakTmp = path.join(dir, `.${base}.${process.pid}.${randomToken()}.bak.tmp`);
        try {
          await fsp.copyFile(filePath, bakTmp);
          await renameWithRetry(bakTmp, bakPath, { retries });
        } catch {
          await removeWithRetry(bakTmp).catch(() => {});
        }
      }
    } catch {
      // No existing file to back up.
    }
  }

  const tmpPath = path.join(dir, `.${base}.${process.pid}.${randomToken()}.tmp`);
  let handle = null;
  try {
    handle = await fsp.open(tmpPath, 'w', mode);
    if (Buffer.isBuffer(data) || ArrayBuffer.isView(data)) {
      await handle.writeFile(data);
    } else {
      await handle.writeFile(String(data), { encoding });
    }
    if (fsync) {
      try {
        await handle.sync();
      } catch (syncErr) {
        // Some virtual/network filesystems do not support fsync on regular files.
        if (!['EINVAL', 'ENOTSUP', 'EROFS', 'EBADF'].includes(syncErr.code)) {
          throw syncErr;
        }
      }
    }
    await handle.close();
    handle = null;

    await renameWithRetry(tmpPath, filePath, { retries });
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await removeWithRetry(tmpPath).catch(() => {});
    throw err;
  }
}

// Atomically swap `stagingDir` into `targetDir` on the same filesystem.
// If `targetDir` already exists, it is moved aside to a backup directory and
// restored if the swap fails, preventing half-overwritten mod folders.
async function replaceDirectoryAtomically(stagingDir, targetDir, options = {}) {
  const parentDir = path.dirname(targetDir);
  const baseName = path.basename(targetDir);
  await fsp.mkdir(parentDir, { recursive: true });

  const hadExisting = await pathExists(targetDir);
  const backupDir = path.join(parentDir, `.${baseName}.sa2-backup-${process.pid}-${randomToken()}`);

  if (hadExisting) {
    await renameWithRetry(targetDir, backupDir, options);
  }

  try {
    await renameWithRetry(stagingDir, targetDir, options);
  } catch (swapErr) {
    if (hadExisting) {
      try {
        await renameWithRetry(backupDir, targetDir, options);
      } catch (restoreErr) {
        swapErr.message += ` (failed to restore backup ${backupDir}: ${restoreErr.message})`;
      }
    }
    throw swapErr;
  }

  if (hadExisting) {
    // Best-effort cleanup of replaced version; do not fail a completed install
    // if an external indexer/AV briefly holds a file in the old directory.
    await removeWithRetry(backupDir, options).catch(() => {});
  }
}

// Create a unique temporary working directory inside `baseDir` (keeping temp
// files on the same filesystem as the destination so atomic renames work across
// Windows drives and Steam Deck SD cards without EXDEV).
async function createWorkDir(baseDir, prefix = WORKDIR_PREFIX) {
  await fsp.mkdir(baseDir, { recursive: true });
  const name = `${prefix}${process.pid}-${Date.now()}-${randomToken(4)}`;
  const dirPath = path.join(baseDir, name);
  await fsp.mkdir(dirPath, { recursive: true });
  return dirPath;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Remove stale working directories left behind by hard crashes (SIGKILL, power loss).
async function cleanupStaleWorkDirs(baseDir, options = {}) {
  const { prefix = WORKDIR_PREFIX, maxAgeMs = 30 * 60 * 1000 } = options;
  let entries;
  try {
    entries = await fsp.readdir(baseDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let removed = 0;
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.name.startsWith(prefix)) continue;
    const fullPath = path.join(baseDir, entry.name);
    const rest = entry.name.slice(prefix.length);
    const pidMatch = rest.match(/^(\d+)-/);
    const pid = pidMatch ? Number(pidMatch[1]) : null;

    if (pid === process.pid) {
      // Belongs to this running process.
      continue;
    }

    let shouldRemove = false;
    if (pid !== null && !isPidAlive(pid)) {
      shouldRemove = true;
    } else {
      try {
        const st = await fsp.lstat(fullPath);
        if (now - st.mtimeMs >= maxAgeMs) {
          shouldRemove = true;
        }
      } catch {
        continue;
      }
    }

    if (shouldRemove) {
      try {
        await removeWithRetry(fullPath);
        removed++;
      } catch {
        // Ignore locked entries.
      }
    }
  }
  return removed;
}

// Validate and resolve an archive entry path against `destDir`.
// Prevents Zip Slip (`../`, absolute paths, Windows drive letters, UNC paths),
// normalizes Windows backslashes for Linux extraction, and rejects NUL bytes
// and Windows reserved device names.
function resolveSafeEntryPath(destDir, rawEntryName, options = {}) {
  const {
    platform = process.platform,
    checkWindowsReserved = true
  } = options;

  if (typeof rawEntryName !== 'string' || rawEntryName.length === 0) {
    throw new Error('Archive entry has an empty path');
  }
  if (rawEntryName.includes('\0')) {
    throw new Error(`Unsafe archive entry contains NUL byte: ${JSON.stringify(rawEntryName)}`);
  }

  // Normalize Windows path separators so archives created on Windows extract
  // into proper nested directories on Linux/macOS.
  const normalized = rawEntryName.replace(/\\/g, '/');

  if (normalized.startsWith('/')) {
    throw new Error(`Unsafe absolute archive entry path: ${rawEntryName}`);
  }
  if (/^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Unsafe drive-qualified archive entry path: ${rawEntryName}`);
  }

  const isDirectory = normalized.endsWith('/');
  const rawSegments = normalized.split('/');
  const segments = [];

  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      throw new Error(`Unsafe path traversal in archive entry: ${rawEntryName}`);
    }
    if (/[\x00-\x1f]/.test(seg)) {
      throw new Error(`Unsafe control character in archive entry: ${JSON.stringify(rawEntryName)}`);
    }
    if (checkWindowsReserved && WINDOWS_RESERVED_NAMES.test(seg)) {
      throw new Error(`Unsafe Windows reserved device name in archive entry: ${rawEntryName}`);
    }
    if (platform === 'win32' && (/[<>:"|?*]/.test(seg) || /[. ]$/.test(seg))) {
      throw new Error(`Unsafe Windows filename in archive entry: ${rawEntryName}`);
    }
    segments.push(seg);
  }

  if (segments.length === 0) {
    if (isDirectory) {
      return {
        relativePath: '',
        segments: [],
        resolvedPath: path.resolve(destDir),
        isDirectory: true,
        isRootOnly: true
      };
    }
    throw new Error(`Invalid empty archive entry path: ${rawEntryName}`);
  }

  const rootDir = path.resolve(destDir);
  const resolvedPath = path.resolve(rootDir, ...segments);
  const rel = path.relative(rootDir, resolvedPath);

  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Archive entry escapes destination directory: ${rawEntryName}`);
  }

  return {
    relativePath: segments.join('/'),
    segments,
    resolvedPath,
    isDirectory,
    isRootOnly: false
  };
}

// Ensure no existing path component between `rootDir` and `targetPath` is a symlink.
async function assertNoSymlinkComponents(rootDir, targetPath) {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Target path escapes root directory: ${targetPath}`);
  }
  if (!rel) return;

  const parts = rel.split(path.sep);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const st = await fsp.lstat(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to traverse symbolic link: ${current}`);
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        // Non-existent tail components are safe.
        return;
      }
      throw err;
    }
  }
}

// Inspect only the first 512 bytes of a file on disk (O(1) memory) to detect
// archive/executable/HTML file signatures.
async function detectMagicType(filePath) {
  let handle = null;
  try {
    handle = await fsp.open(filePath, 'r');
    const buf = Buffer.alloc(512);
    const { bytesRead } = await handle.read(buf, 0, 512, 0);
    const slice = buf.subarray(0, bytesRead);
    const magicHex = slice.subarray(0, Math.min(8, bytesRead)).toString('hex');

    if (bytesRead === 0) {
      return { type: 'empty', magicHex, previewText: '' };
    }

    // ZIP signatures: local file header (PK\x03\x04), empty archive (PK\x05\x06), spanned (PK\x07\x08)
    if (
      bytesRead >= 4 &&
      slice[0] === 0x50 &&
      slice[1] === 0x4b &&
      ((slice[2] === 0x03 && slice[3] === 0x04) ||
        (slice[2] === 0x05 && slice[3] === 0x06) ||
        (slice[2] === 0x07 && slice[3] === 0x08))
    ) {
      return { type: 'zip', magicHex, previewText: '' };
    }

    // 7z signature: 37 7A BC AF 27 1C
    if (
      bytesRead >= 6 &&
      slice[0] === 0x37 &&
      slice[1] === 0x7a &&
      slice[2] === 0xbc &&
      slice[3] === 0xaf &&
      slice[4] === 0x27 &&
      slice[5] === 0x1c
    ) {
      return { type: '7z', magicHex, previewText: '' };
    }

    // Windows PE executable (MZ)
    if (bytesRead >= 2 && slice[0] === 0x4d && slice[1] === 0x5a) {
      return { type: 'pe', magicHex, previewText: '' };
    }

    const previewText = slice.toString('utf8');
    const trimmed = previewText.replace(/^\uFEFF/, '').trimStart().toLowerCase();
    if (
      trimmed.startsWith('<!doctype html') ||
      trimmed.startsWith('<html') ||
      trimmed.startsWith('<head') ||
      trimmed.includes('<html')
    ) {
      return { type: 'html', magicHex, previewText };
    }

    return { type: 'unknown', magicHex, previewText };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

// Find an existing file in `dir` matching `targetName` case-insensitively on
// case-sensitive filesystems (Linux), falling back to `path.join(dir, targetName)`.
async function findExistingFileCI(dir, targetName) {
  const exact = path.join(dir, targetName);
  try {
    await fsp.access(exact);
    return exact;
  } catch {
    // Check case-insensitively.
  }

  try {
    const entries = await fsp.readdir(dir);
    const lower = targetName.toLowerCase();
    const match = entries.find((e) => e.toLowerCase() === lower);
    if (match) {
      return path.join(dir, match);
    }
  } catch {
    // Directory may not exist yet.
  }
  return exact;
}

module.exports = {
  WORKDIR_PREFIX,
  retryFsOp,
  renameWithRetry,
  removeWithRetry,
  pathExists,
  atomicWriteFile,
  replaceDirectoryAtomically,
  createWorkDir,
  cleanupStaleWorkDirs,
  resolveSafeEntryPath,
  assertNoSymlinkComponents,
  detectMagicType,
  findExistingFileCI
};
