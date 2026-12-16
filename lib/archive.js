'use strict';

// Safe, low-memory, abortable archive extraction for ZIP and 7z archives.
// - Streaming ZIP reader/extractor built on Node.js built-ins (fs + zlib):
//   reads only the Central Directory and streams each entry with real-time
//   CRC32 verification, Zip Slip / symlink / zip-bomb protection, and
//   Windows backslash normalization for Linux.
// - Safe 7za wrapper using child_process.spawn (shell: false, bounded stdio
//   buffers, pre-extraction `7za l -slt` safety inspection, stall/overall
//   timeouts, and AbortSignal process termination).

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { spawn } = require('child_process');
const {
  resolveSafeEntryPath,
  assertNoSymlinkComponents,
  detectMagicType
} = require('./fs-safe');
const { createAbortError, isAbortError } = require('./network');

const DEFAULT_MAX_ENTRIES = 50000;
const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024; // 4 GB per file
const DEFAULT_MAX_TOTAL_BYTES = 8 * 1024 * 1024 * 1024; // 8 GB total extracted
const MAX_CD_BYTES = 64 * 1024 * 1024; // 64 MB max ZIP central directory
const MAX_STDIO_CAPTURE = 16 * 1024; // 16 KB bounded ring capture for 7za output

const ZIP_SIG_EOCD = 0x06054b50;
const ZIP_SIG_ZIP64_LOCATOR = 0x07064b50;
const ZIP_SIG_ZIP64_EOCD = 0x06064b50;
const ZIP_SIG_CD = 0x02014b50;
const ZIP_SIG_LFH = 0x04034b50;

class ArchiveError extends Error {
  constructor(message, code = 'ARCHIVE_ERROR') {
    super(message);
    this.name = 'ArchiveError';
    this.code = code;
  }
}

class UnsupportedZipMethodError extends ArchiveError {
  constructor(method, entryName) {
    super(`Unsupported ZIP compression method ${method} for entry "${entryName}"`, 'UNSUPPORTED_ZIP_METHOD');
    this.name = 'UnsupportedZipMethodError';
    this.method = method;
  }
}

// IEEE 802.3 CRC32 fallback for Node builds lacking zlib.crc32 (Node 22.2+ has it).
let CRC32_TABLE = null;
function computeCrc32(chunk, prev = 0) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(chunk, prev) >>> 0;
  }
  if (!CRC32_TABLE) {
    CRC32_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      CRC32_TABLE[i] = c >>> 0;
    }
  }
  let crc = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i++) {
    crc = CRC32_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw createAbortError(
      signal.reason instanceof Error ? signal.reason.message : 'Extraction aborted'
    );
  }
}

function appendBounded(current, chunk, maxLen = MAX_STDIO_CAPTURE) {
  const next = current + chunk;
  if (next.length <= maxLen) return next;
  return next.slice(next.length - maxLen);
}

async function readExact(handle, offset, length) {
  const buf = Buffer.alloc(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(buf, totalRead, length - totalRead, offset + totalRead);
    if (bytesRead === 0) {
      throw new ArchiveError('Unexpected end of archive while reading header', 'CORRUPT_ARCHIVE');
    }
    totalRead += bytesRead;
  }
  return buf;
}

function isZipEntrySymlink(externalAttrs) {
  const unixMode = (externalAttrs >>> 16) & 0o170000;
  return unixMode === 0o120000;
}

function isZipEntryDirectory(rawName, externalAttrs, compressedSize, uncompressedSize) {
  if (rawName.endsWith('/') || rawName.endsWith('\\')) return true;
  if (compressedSize !== 0 || uncompressedSize !== 0) return false;
  const unixMode = (externalAttrs >>> 16) & 0o170000;
  if (unixMode === 0o040000) return true;
  // MS-DOS directory attribute bit (0x10)
  return (externalAttrs & 0x10) !== 0;
}

function parseZip64Extra(extraBuf, needUncompressed, needCompressed, needOffset) {
  let offset = 0;
  const result = {};
  while (offset + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(offset);
    const dataSize = extraBuf.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + dataSize > extraBuf.length) break;
    if (headerId === 0x0001) {
      let p = offset;
      if (needUncompressed && p + 8 <= offset + dataSize) {
        result.uncompressedSize = Number(extraBuf.readBigUInt64LE(p));
        p += 8;
      }
      if (needCompressed && p + 8 <= offset + dataSize) {
        result.compressedSize = Number(extraBuf.readBigUInt64LE(p));
        p += 8;
      }
      if (needOffset && p + 8 <= offset + dataSize) {
        result.localHeaderOffset = Number(extraBuf.readBigUInt64LE(p));
      }
      break;
    }
    offset += dataSize;
  }
  return result;
}

// Parse a ZIP archive's Central Directory without loading file payloads into memory.
async function readZipEntries(archivePath, options = {}) {
  const { maxEntries = DEFAULT_MAX_ENTRIES, signal } = options;
  throwIfAborted(signal);

  const handle = await fsp.open(archivePath, 'r');
  try {
    const stat = await handle.stat();
    const fileSize = stat.size;
    if (fileSize < 22) {
      throw new ArchiveError('Archive is too small to be a valid ZIP file', 'CORRUPT_ARCHIVE');
    }

    const tailSize = Math.min(fileSize, 65536 + 22);
    const tailOffset = fileSize - tailSize;
    const tail = await readExact(handle, tailOffset, tailSize);

    // Search backwards for End of Central Directory record.
    let eocdRelPos = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === ZIP_SIG_EOCD) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tail.length) {
          eocdRelPos = i;
          break;
        }
      }
    }

    if (eocdRelPos === -1) {
      throw new ArchiveError('Could not find ZIP End of Central Directory', 'CORRUPT_ARCHIVE');
    }

    const eocdFileOffset = tailOffset + eocdRelPos;
    let totalEntries = tail.readUInt16LE(eocdRelPos + 10);
    let cdSize = tail.readUInt32LE(eocdRelPos + 12);
    let cdOffset = tail.readUInt32LE(eocdRelPos + 16);

    // Handle ZIP64 EOCD when standard 32/16-bit fields are saturated.
    if (
      (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
      eocdFileOffset >= 20
    ) {
      const locator = await readExact(handle, eocdFileOffset - 20, 20);
      if (locator.readUInt32LE(0) === ZIP_SIG_ZIP64_LOCATOR) {
        const z64Offset = Number(locator.readBigUInt64LE(8));
        if (z64Offset + 56 <= fileSize) {
          const z64 = await readExact(handle, z64Offset, 56);
          if (z64.readUInt32LE(0) === ZIP_SIG_ZIP64_EOCD) {
            totalEntries = Number(z64.readBigUInt64LE(32));
            cdSize = Number(z64.readBigUInt64LE(40));
            cdOffset = Number(z64.readBigUInt64LE(48));
          }
        }
      }
    }

    if (totalEntries > maxEntries) {
      throw new ArchiveError(
        `ZIP archive exceeds maximum allowed entry count (${totalEntries} > ${maxEntries})`,
        'ARCHIVE_LIMIT_EXCEEDED'
      );
    }
    if (cdSize > MAX_CD_BYTES) {
      throw new ArchiveError(
        `ZIP Central Directory too large (${cdSize} bytes)`,
        'ARCHIVE_LIMIT_EXCEEDED'
      );
    }
    if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > fileSize) {
      throw new ArchiveError('ZIP Central Directory bounds are invalid', 'CORRUPT_ARCHIVE');
    }

    const cdBuf = cdSize > 0 ? await readExact(handle, cdOffset, cdSize) : Buffer.alloc(0);
    const entries = [];
    let pos = 0;

    while (pos < cdBuf.length && entries.length < totalEntries) {
      throwIfAborted(signal);
      if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== ZIP_SIG_CD) {
        throw new ArchiveError('Corrupt ZIP Central Directory entry', 'CORRUPT_ARCHIVE');
      }

      const flags = cdBuf.readUInt16LE(pos + 8);
      const method = cdBuf.readUInt16LE(pos + 10);
      const crc32 = cdBuf.readUInt32LE(pos + 16);
      let compressedSize = cdBuf.readUInt32LE(pos + 20);
      let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const externalAttrs = cdBuf.readUInt32LE(pos + 38);
      let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

      const nameStart = pos + 46;
      const extraStart = nameStart + nameLen;
      const nextPos = extraStart + extraLen + commentLen;
      if (nextPos > cdBuf.length) {
        throw new ArchiveError('Truncated ZIP Central Directory entry', 'CORRUPT_ARCHIVE');
      }

      const rawName = cdBuf.subarray(nameStart, extraStart).toString('utf8');
      if (
        uncompressedSize === 0xffffffff ||
        compressedSize === 0xffffffff ||
        localHeaderOffset === 0xffffffff
      ) {
        const z64Extra = parseZip64Extra(
          cdBuf.subarray(extraStart, extraStart + extraLen),
          uncompressedSize === 0xffffffff,
          compressedSize === 0xffffffff,
          localHeaderOffset === 0xffffffff
        );
        if (z64Extra.uncompressedSize !== undefined) uncompressedSize = z64Extra.uncompressedSize;
        if (z64Extra.compressedSize !== undefined) compressedSize = z64Extra.compressedSize;
        if (z64Extra.localHeaderOffset !== undefined) localHeaderOffset = z64Extra.localHeaderOffset;
      }

      entries.push({
        rawName,
        flags,
        method,
        crc32,
        compressedSize,
        uncompressedSize,
        externalAttrs,
        localHeaderOffset,
        isSymlink: isZipEntrySymlink(externalAttrs),
        isDirAttr: isZipEntryDirectory(rawName, externalAttrs, compressedSize, uncompressedSize)
      });

      pos = nextPos;
    }

    return { entries, fileSize };
  } finally {
    await handle.close().catch(() => {});
  }
}

// Stream-extract a ZIP archive safely into `destDir`.
async function extractZip(archivePath, destDir, options = {}) {
  const {
    maxEntries = DEFAULT_MAX_ENTRIES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
    platform = process.platform,
    verifyCrc = true,
    signal,
    onEntry
  } = options;

  throwIfAborted(signal);
  await fsp.mkdir(destDir, { recursive: true });

  const { entries, fileSize } = await readZipEntries(archivePath, { maxEntries, signal });

  // Pre-validate every entry before touching the filesystem.
  let declaredTotalBytes = 0;
  const validated = [];
  for (const entry of entries) {
    if ((entry.flags & 0x1) !== 0) {
      throw new ArchiveError(`Encrypted ZIP entries are not supported: ${entry.rawName}`, 'ENCRYPTED_ARCHIVE');
    }
    if (entry.isSymlink) {
      throw new ArchiveError(`Refusing to extract symbolic link from ZIP: ${entry.rawName}`, 'UNSAFE_SYMLINK');
    }
    const normalizedName =
      entry.isDirAttr && !entry.rawName.endsWith('/') && !entry.rawName.endsWith('\\')
        ? `${entry.rawName}/`
        : entry.rawName;
    const safe = resolveSafeEntryPath(destDir, normalizedName, { platform });
    if (!safe.isDirectory) {
      if (entry.method !== 0 && entry.method !== 8) {
        throw new UnsupportedZipMethodError(entry.method, entry.rawName);
      }
      if (entry.uncompressedSize > maxFileBytes) {
        throw new ArchiveError(
          `Archive entry "${entry.rawName}" exceeds per-file limit (${entry.uncompressedSize} > ${maxFileBytes})`,
          'ARCHIVE_LIMIT_EXCEEDED'
        );
      }
      declaredTotalBytes += entry.uncompressedSize;
      if (declaredTotalBytes > maxTotalBytes) {
        throw new ArchiveError(
          `Archive uncompressed size exceeds safety limit (${declaredTotalBytes} > ${maxTotalBytes})`,
          'ARCHIVE_LIMIT_EXCEEDED'
        );
      }
    }
    validated.push({ entry, safe });
  }

  let filesExtracted = 0;
  let dirsCreated = 0;
  let actualTotalBytes = 0;

  const handle = await fsp.open(archivePath, 'r');
  try {
    for (const { entry, safe } of validated) {
      throwIfAborted(signal);
      if (safe.isRootOnly) continue;

      if (safe.isDirectory) {
        await assertNoSymlinkComponents(destDir, safe.resolvedPath);
        await fsp.mkdir(safe.resolvedPath, { recursive: true });
        dirsCreated++;
        continue;
      }

      if (entry.localHeaderOffset + 30 > fileSize) {
        throw new ArchiveError(`Invalid local header offset for "${entry.rawName}"`, 'CORRUPT_ARCHIVE');
      }
      const lfh = await readExact(handle, entry.localHeaderOffset, 30);
      if (lfh.readUInt32LE(0) !== ZIP_SIG_LFH) {
        throw new ArchiveError(`Corrupt ZIP local file header for "${entry.rawName}"`, 'CORRUPT_ARCHIVE');
      }
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      const dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
      const dataEnd = dataStart + entry.compressedSize;
      if (dataEnd > fileSize) {
        throw new ArchiveError(`Truncated ZIP entry data for "${entry.rawName}"`, 'CORRUPT_ARCHIVE');
      }

      await assertNoSymlinkComponents(destDir, safe.resolvedPath);
      await fsp.mkdir(path.dirname(safe.resolvedPath), { recursive: true });

      if (entry.compressedSize === 0 && entry.method === 0) {
        await fsp.writeFile(safe.resolvedPath, Buffer.alloc(0));
        if (verifyCrc && entry.crc32 !== 0) {
          throw new ArchiveError(`CRC32 mismatch on empty entry "${entry.rawName}"`, 'CORRUPT_ARCHIVE');
        }
        filesExtracted++;
        if (onEntry) onEntry(safe.relativePath, 0);
        continue;
      }

      let entryBytes = 0;
      let crc = 0;

      const guardTransform = new Transform({
        transform(chunk, _enc, cb) {
          entryBytes += chunk.length;
          actualTotalBytes += chunk.length;
          if (entryBytes > maxFileBytes) {
            cb(
              new ArchiveError(
                `Entry "${entry.rawName}" exceeded max file size during decompression`,
                'ARCHIVE_LIMIT_EXCEEDED'
              )
            );
            return;
          }
          if (actualTotalBytes > maxTotalBytes) {
            cb(
              new ArchiveError(
                `Archive exceeded max total extracted size (${maxTotalBytes} bytes) during decompression`,
                'ARCHIVE_LIMIT_EXCEEDED'
              )
            );
            return;
          }
          if (verifyCrc) {
            crc = computeCrc32(chunk, crc);
          }
          cb(null, chunk);
        }
      });

      const readStream = fs.createReadStream(archivePath, {
        start: dataStart,
        end: dataEnd - 1,
        highWaterMark: 64 * 1024
      });
      const writeStream = fs.createWriteStream(safe.resolvedPath, {
        highWaterMark: 64 * 1024
      });

      const streams =
        entry.method === 8
          ? [readStream, zlib.createInflateRaw({ chunkSize: 64 * 1024 }), guardTransform, writeStream]
          : [readStream, guardTransform, writeStream];

      try {
        if (signal) {
          await pipeline(...streams, { signal });
        } else {
          await pipeline(...streams);
        }
      } catch (pipeErr) {
        await fsp.unlink(safe.resolvedPath).catch(() => {});
        if (isAbortError(pipeErr) || (signal && signal.aborted)) {
          throw createAbortError('ZIP extraction aborted');
        }
        throw pipeErr;
      }

      if (verifyCrc && (crc >>> 0) !== (entry.crc32 >>> 0)) {
        await fsp.unlink(safe.resolvedPath).catch(() => {});
        throw new ArchiveError(
          `CRC32 mismatch extracting "${entry.rawName}" (expected ${entry.crc32.toString(16)}, got ${(crc >>> 0).toString(16)})`,
          'CORRUPT_ARCHIVE'
        );
      }

      filesExtracted++;
      if (onEntry) onEntry(safe.relativePath, entryBytes);
    }
  } finally {
    await handle.close().catch(() => {});
  }

  return {
    format: 'zip',
    filesExtracted,
    dirsCreated,
    totalBytes: actualTotalBytes
  };
}

// Parse `7za l -slt` technical listing entries from lines streamed off stdout.
function parse7zListingBlock(block, destDir, options) {
  const entryPath = block.Path;
  if (!entryPath) return null;

  if (block['Symbolic Link'] || block['Hard Link']) {
    throw new ArchiveError(`Refusing to extract link from 7z archive: ${entryPath}`, 'UNSAFE_SYMLINK');
  }
  const mode = block.Mode || '';
  if (/^l/i.test(mode)) {
    throw new ArchiveError(`Refusing to extract symbolic link from 7z archive: ${entryPath}`, 'UNSAFE_SYMLINK');
  }
  const attrs = block.Attributes || '';
  // Reject Windows reparse points (L) and Unix symlink modes (e.g. "A_ lrwxrwxrwx" or "lrwxrwxrwx").
  if (/(^|\s)l[rwxst-]{9}/i.test(attrs) || /^[A-Z._]*L[A-Z._]*(\s|$)/.test(attrs)) {
    throw new ArchiveError(`Refusing to extract symlink/reparse point from 7z archive: ${entryPath}`, 'UNSAFE_SYMLINK');
  }

  const isFolder = block.Folder === '+' || attrs.startsWith('D');
  const safe = resolveSafeEntryPath(destDir, isFolder ? `${entryPath}/` : entryPath, {
    platform: options.platform
  });

  const rawSize = block.Size;
  const size = rawSize && /^\d+$/.test(rawSize) ? Number(rawSize) : 0;
  return { safe, isFolder, size, rawPath: entryPath };
}

function killChildProcess(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const killer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
    }
  }, 2000);
  if (typeof killer.unref === 'function') killer.unref();
}

// Run a 7za command with shell:false, bounded stdio capture, stall/overall
// timeouts, and AbortSignal termination.
function run7zaProcess(sevenZipPath, args, options = {}) {
  const {
    timeoutMs = 10 * 60 * 1000,
    stallTimeoutMs = 120 * 1000,
    signal,
    onStdoutLine
  } = options;

  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError('7z operation aborted'));
      return;
    }

    const child = spawn(sevenZipPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let settled = false;
    let stdoutTail = '';
    let stderrTail = '';
    let lineRemainder = '';
    let overallTimer = null;
    let stallTimer = null;

    const cleanup = () => {
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      killChildProcess(child);
      reject(err);
    };

    const resetStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (stallTimeoutMs > 0) {
        stallTimer = setTimeout(() => {
          fail(new ArchiveError(`7za produced no output for ${stallTimeoutMs}ms`, 'EXTRACT_TIMEOUT'));
        }, stallTimeoutMs);
      }
    };

    const onAbort = () => {
      fail(createAbortError('7z extraction aborted'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      overallTimer = setTimeout(() => {
        fail(new ArchiveError(`7za timed out after ${timeoutMs}ms`, 'EXTRACT_TIMEOUT'));
      }, timeoutMs);
    }

    resetStall();

    child.stdout.on('data', (chunk) => {
      resetStall();
      const text = chunk.toString('utf8');
      stdoutTail = appendBounded(stdoutTail, text);
      if (onStdoutLine) {
        lineRemainder += text;
        const lines = lineRemainder.split(/\r?\n/);
        lineRemainder = lines.pop();
        for (const line of lines) {
          try {
            onStdoutLine(line);
          } catch (lineErr) {
            fail(lineErr);
            return;
          }
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      resetStall();
      stderrTail = appendBounded(stderrTail, chunk.toString('utf8'));
    });

    child.on('error', (err) => {
      fail(new ArchiveError(`Failed to spawn 7za (${sevenZipPath}): ${err.message}`, 'SPAWN_ERROR'));
    });

    child.on('close', (code, termSignal) => {
      if (settled) return;
      if (onStdoutLine && lineRemainder) {
        try {
          onStdoutLine(lineRemainder);
        } catch (lineErr) {
          fail(lineErr);
          return;
        }
      }
      settled = true;
      cleanup();
      resolve({ code, signal: termSignal, stdout: stdoutTail, stderr: stderrTail });
    });
  });
}

async function verifyNoSymlinksInTree(rootDir, signal) {
  const stack = [rootDir];
  while (stack.length > 0) {
    throwIfAborted(signal);
    const dir = stack.pop();
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        await fsp.unlink(fullPath).catch(() => {});
        throw new ArchiveError(`Extracted archive contained forbidden symlink: ${entry.name}`, 'UNSAFE_SYMLINK');
      }
      if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

// Safely inspect and extract a 7z (or fallback) archive using 7za without shell.
async function extract7z(archivePath, destDir, options = {}) {
  const {
    sevenZipPath,
    maxEntries = DEFAULT_MAX_ENTRIES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
    platform = process.platform,
    timeoutMs = 10 * 60 * 1000,
    stallTimeoutMs = 120 * 1000,
    skipInspection = false,
    signal
  } = options;

  throwIfAborted(signal);
  if (!sevenZipPath) {
    throw new ArchiveError('7za executable path was not provided', 'SEVENZIP_MISSING');
  }

  // Verify the binary exists (and is executable on POSIX).
  try {
    const accessMode = process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK;
    await fsp.access(sevenZipPath, accessMode);
  } catch {
    throw new ArchiveError(
      `7za executable not found or not executable at: ${sevenZipPath}. Please ensure the app is properly built with asarUnpack configured.`,
      'SEVENZIP_MISSING'
    );
  }

  await fsp.mkdir(destDir, { recursive: true });

  // Step 1: Pre-extraction safety listing via `7za l -slt -- <archivePath>`.
  if (!skipInspection) {
    let inEntries = false;
    let currentBlock = {};
    let entryCount = 0;
    let totalBytes = 0;

    const flushBlock = () => {
      if (!currentBlock.Path) {
        currentBlock = {};
        return;
      }
      const parsed = parse7zListingBlock(currentBlock, destDir, { platform });
      currentBlock = {};
      if (!parsed) return;
      entryCount++;
      if (entryCount > maxEntries) {
        throw new ArchiveError(
          `7z archive exceeds maximum entry count (${maxEntries})`,
          'ARCHIVE_LIMIT_EXCEEDED'
        );
      }
      if (!parsed.isFolder) {
        if (parsed.size > maxFileBytes) {
          throw new ArchiveError(
            `7z entry "${parsed.rawPath}" exceeds per-file limit (${parsed.size} > ${maxFileBytes})`,
            'ARCHIVE_LIMIT_EXCEEDED'
          );
        }
        totalBytes += parsed.size;
        if (totalBytes > maxTotalBytes) {
          throw new ArchiveError(
            `7z archive uncompressed size exceeds safety limit (${totalBytes} > ${maxTotalBytes})`,
            'ARCHIVE_LIMIT_EXCEEDED'
          );
        }
      }
    };

    const listRes = await run7zaProcess(sevenZipPath, ['l', '-slt', '--', archivePath], {
      timeoutMs: Math.min(timeoutMs, 120 * 1000),
      stallTimeoutMs: Math.min(stallTimeoutMs, 60 * 1000),
      signal,
      onStdoutLine: (line) => {
        if (!inEntries) {
          if (line.trim() === '----------') {
            inEntries = true;
          }
          return;
        }
        if (line.trim() === '') {
          flushBlock();
          return;
        }
        const eqIdx = line.indexOf(' = ');
        if (eqIdx !== -1) {
          const key = line.slice(0, eqIdx).trim();
          const val = line.slice(eqIdx + 3);
          currentBlock[key] = val;
        }
      }
    });
    flushBlock();

    if (listRes.code !== 0) {
      throw new ArchiveError(
        `7za archive inspection failed (exit code ${listRes.code}): ${(listRes.stderr || listRes.stdout).trim().slice(-400)}`,
        'EXTRACT_FAILED'
      );
    }
  }

  // Step 2: Extract archive directly via spawn (no shell quoting/injection).
  const extractRes = await run7zaProcess(
    sevenZipPath,
    ['x', '-y', '-bd', `-o${destDir}`, '--', archivePath],
    {
      timeoutMs,
      stallTimeoutMs,
      signal
    }
  );

  if (extractRes.code !== 0) {
    throw new ArchiveError(
      `7za extraction failed (exit code ${extractRes.code}): ${(extractRes.stderr || extractRes.stdout).trim().slice(-400)}`,
      'EXTRACT_FAILED'
    );
  }

  // Step 3: Post-extraction defense-in-depth symlink scan.
  await verifyNoSymlinksInTree(destDir, signal);

  return {
    format: '7z',
    stdout: extractRes.stdout,
    stderr: extractRes.stderr
  };
}

// Unified archive extractor: inspects magic bytes (first 512 bytes only) and
// dispatches to streaming ZIP extractor or safe 7za extractor.
async function extractArchive(archivePath, destDir, options = {}) {
  const { get7zaPath, contentType = '', ...rest } = options;
  const magic = await detectMagicType(archivePath);

  if (magic.type === 'html') {
    throw new ArchiveError(
      'Download appears to be HTML page instead of archive file. The mod may require manual download.',
      'HTML_RESPONSE'
    );
  }

  if (magic.type === 'zip') {
    try {
      return await extractZip(archivePath, destDir, rest);
    } catch (err) {
      if (err instanceof UnsupportedZipMethodError && typeof get7zaPath === 'function') {
        return await extract7z(archivePath, destDir, {
          ...rest,
          sevenZipPath: get7zaPath()
        });
      }
      throw err;
    }
  }

  if (magic.type === '7z') {
    const sevenZipPath =
      rest.sevenZipPath || (typeof get7zaPath === 'function' ? get7zaPath() : null);
    return await extract7z(archivePath, destDir, {
      ...rest,
      sevenZipPath
    });
  }

  throw new ArchiveError(
    `Downloaded file is not a supported archive format (ZIP/7z). Detected: ${magic.type} (magic: ${magic.magicHex || 'empty'}${contentType ? `, Content-Type: ${contentType}` : ''})`,
    'UNSUPPORTED_ARCHIVE'
  );
}

module.exports = {
  ArchiveError,
  UnsupportedZipMethodError,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  computeCrc32,
  readZipEntries,
  extractZip,
  extract7z,
  extractArchive,
  verifyNoSymlinksInTree
};
