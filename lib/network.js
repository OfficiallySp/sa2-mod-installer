'use strict';

// Low-memory, resilient HTTP/HTTPS client built on Node.js built-ins.
// Features: streaming downloads to `.part` files, inactivity/stall timeouts,
// exponential backoff retries with Retry-After, HTTP Range resume with If-Range
// validation, truncation & checksum verification, redirect safety, and full
// AbortSignal cancellation.

const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { renameWithRetry, removeWithRetry } = require('./fs-safe');

const DEFAULT_USER_AGENT = 'SA2ModInstaller/1.0';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_NET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ERR_SOCKET_CLOSED',
  'ERR_HTTP_REQUEST_TIMEOUT',
  'ECONNABORTED',
  'STALL_TIMEOUT',
  'CONNECT_TIMEOUT',
  'TRUNCATED_DOWNLOAD'
]);

class NetworkError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'NetworkError';
    this.code = details.code || 'NETWORK_ERROR';
    this.statusCode = details.statusCode ?? null;
    this.retryable = Boolean(details.retryable);
    this.retryAfterMs = details.retryAfterMs ?? null;
    this.url = details.url || null;
    this.headers = details.headers || null;
    this.responseSnippet = details.responseSnippet || null;
    if (details.cause) this.cause = details.cause;
  }
}

function createAbortError(message = 'Operation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw createAbortError(
      signal.reason instanceof Error ? signal.reason.message : 'Operation aborted'
    );
  }
}

function validateHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new NetworkError(`Invalid URL: ${rawUrl}`, { code: 'INVALID_URL', url: rawUrl });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new NetworkError(`Unsupported URL protocol: ${parsed.protocol}`, {
      code: 'UNSUPPORTED_PROTOCOL',
      url: rawUrl
    });
  }
  return parsed;
}

function parseRetryAfter(headerValue, maxDelayMs = 30000) {
  if (!headerValue) return null;
  const raw = String(headerValue).trim();
  if (/^\d+$/.test(raw)) {
    return Math.min(Number(raw) * 1000, maxDelayMs);
  }
  const dateMs = Date.parse(raw);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.min(dateMs - Date.now(), maxDelayMs));
  }
  return null;
}

function parseContentRange(headerValue) {
  if (!headerValue) return null;
  // bytes 100-199/500 or bytes 100-199/* or bytes */500
  const m = String(headerValue)
    .trim()
    .match(/^bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/i);
  if (!m) return null;
  return {
    start: m[1] !== undefined ? Number(m[1]) : null,
    end: m[2] !== undefined ? Number(m[2]) : null,
    total: m[3] !== '*' ? Number(m[3]) : null
  };
}

function sleepWithAbort(ms, signal) {
  if (ms <= 0) {
    throwIfAborted(signal);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    function onAbort() {
      cleanup();
      reject(createAbortError());
    }
    function cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function computeBackoffMs(attempt, { baseDelayMs = 400, maxDelayMs = 15000, retryAfterMs = null } = {}) {
  if (retryAfterMs !== null && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, maxDelayMs);
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
  // Add up to 25% jitter so retries don't synchronize.
  const jitter = Math.floor(Math.random() * Math.max(1, exp * 0.25));
  return Math.min(maxDelayMs, exp + jitter);
}

function isRetryableError(err) {
  if (!err || isAbortError(err)) return false;
  if (err instanceof NetworkError) return err.retryable;
  if (err.code && RETRYABLE_NET_CODES.has(err.code)) return true;
  if (err.message && /socket hang up|ECONNRESET|ETIMEDOUT|aborted/i.test(err.message)) {
    return true;
  }
  return false;
}

// Single HTTP/HTTPS request with redirect resolution, connect/header timeout,
// and AbortSignal cancellation. Returns the raw IncomingMessage on any final
// non-redirect status.
async function openHttpResponse(initialUrl, options = {}) {
  const {
    headers = {},
    maxRedirects = 5,
    connectTimeoutMs = 30000,
    signal
  } = options;

  let currentUrl = validateHttpUrl(initialUrl);
  let activeHeaders = {
    'User-Agent': DEFAULT_USER_AGENT,
    ...headers
  };

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    throwIfAborted(signal);

    const result = await new Promise((resolve, reject) => {
      const transport = currentUrl.protocol === 'https:' ? https : http;
      let settled = false;
      let connectTimer = null;

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        if (signal) signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(value);
      };

      const req = transport.request(
        currentUrl,
        {
          method: 'GET',
          headers: activeHeaders
        },
        (res) => {
          finish(null, { req, res, finalUrl: currentUrl.toString() });
        }
      );

      const onAbort = () => {
        req.destroy();
        finish(createAbortError());
      };

      if (signal) {
        if (signal.aborted) {
          req.destroy();
          finish(createAbortError());
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (connectTimeoutMs > 0) {
        connectTimer = setTimeout(() => {
          const timeoutErr = new NetworkError(
            `Connection timed out after ${connectTimeoutMs}ms`,
            {
              code: 'CONNECT_TIMEOUT',
              retryable: true,
              url: currentUrl.toString()
            }
          );
          req.destroy(timeoutErr);
          finish(timeoutErr);
        }, connectTimeoutMs);
      }

      req.on('error', (err) => {
        if (settled) return;
        if (isAbortError(err)) {
          finish(err);
          return;
        }
        if (err instanceof NetworkError) {
          finish(err);
          return;
        }
        finish(
          new NetworkError(`Network error requesting ${currentUrl.hostname}: ${err.message}`, {
            code: err.code || 'REQUEST_ERROR',
            retryable: isRetryableError(err),
            url: currentUrl.toString(),
            cause: err
          })
        );
      });

      req.end();
    });

    const { res, finalUrl } = result;
    const statusCode = res.statusCode || 0;

    if (REDIRECT_STATUSES.has(statusCode)) {
      const location = res.headers.location;
      // Drain/discard redirect body immediately so the socket is freed.
      res.resume();
      if (!location) {
        throw new NetworkError(`Redirect (${statusCode}) missing Location header`, {
          code: 'INVALID_REDIRECT',
          statusCode,
          url: finalUrl
        });
      }
      if (redirects === maxRedirects) {
        throw new NetworkError(`Too many redirects (max ${maxRedirects})`, {
          code: 'TOO_MANY_REDIRECTS',
          statusCode,
          url: finalUrl
        });
      }
      let nextUrl;
      try {
        nextUrl = validateHttpUrl(new URL(location, currentUrl).toString());
      } catch (err) {
        throw new NetworkError(`Invalid redirect target: ${location}`, {
          code: 'INVALID_REDIRECT',
          statusCode,
          url: finalUrl,
          cause: err
        });
      }
      // Drop sensitive headers if redirected to a different origin.
      if (nextUrl.origin !== currentUrl.origin) {
        const cleaned = {};
        for (const [k, v] of Object.entries(activeHeaders)) {
          const lower = k.toLowerCase();
          if (lower === 'authorization' || lower === 'cookie') continue;
          cleaned[k] = v;
        }
        activeHeaders = cleaned;
      }
      currentUrl = nextUrl;
      continue;
    }

    return {
      res,
      req: result.req,
      finalUrl,
      statusCode,
      headers: res.headers
    };
  }

  throw new NetworkError(`Too many redirects (max ${maxRedirects})`, {
    code: 'TOO_MANY_REDIRECTS',
    url: initialUrl
  });
}

function wrapDecompressionStream(res) {
  const encoding = String(res.headers['content-encoding'] || '').toLowerCase().trim();
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    const gunzip = zlib.createGunzip();
    res.pipe(gunzip);
    return gunzip;
  }
  if (encoding === 'deflate') {
    const inflate = zlib.createInflate();
    res.pipe(inflate);
    return inflate;
  }
  if (encoding === 'br' && typeof zlib.createBrotliDecompress === 'function') {
    const brotli = zlib.createBrotliDecompress();
    res.pipe(brotli);
    return brotli;
  }
  return res;
}

// Read an HTTP response stream into a bounded Buffer (for JSON/error snippets).
function readBoundedStream(res, { maxBytes = 4 * 1024 * 1024, stallTimeoutMs = 30000, signal, url } = {}) {
  return new Promise((resolve, reject) => {
    const source = wrapDecompressionStream(res);
    const chunks = [];
    let total = 0;
    let settled = false;
    let stallTimer = null;

    const cleanup = () => {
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
      res.destroy();
      if (source !== res) source.destroy();
      reject(err);
    };

    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (stallTimeoutMs > 0) {
        stallTimer = setTimeout(() => {
          fail(
            new NetworkError(`Response stalled for ${stallTimeoutMs}ms`, {
              code: 'STALL_TIMEOUT',
              retryable: true,
              url
            })
          );
        }, stallTimeoutMs);
      }
    };

    const onAbort = () => fail(createAbortError());

    if (signal) {
      if (signal.aborted) {
        fail(createAbortError());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    resetStallTimer();

    source.on('data', (chunk) => {
      resetStallTimer();
      total += chunk.length;
      if (total > maxBytes) {
        fail(
          new NetworkError(`Response exceeded maximum allowed size (${maxBytes} bytes)`, {
            code: 'RESPONSE_TOO_LARGE',
            retryable: false,
            url
          })
        );
        return;
      }
      chunks.push(chunk);
    });

    source.on('error', (err) => {
      fail(
        new NetworkError(`Stream error: ${err.message}`, {
          code: err.code || 'STREAM_ERROR',
          retryable: isRetryableError(err),
          url,
          cause: err
        })
      );
    });

    res.on('aborted', () => {
      fail(
        new NetworkError('Response stream terminated prematurely', {
          code: 'TRUNCATED_DOWNLOAD',
          retryable: true,
          url
        })
      );
    });

    source.on('end', () => {
      if (settled) return;
      if (!res.complete) {
        fail(
          new NetworkError('Response stream ended before completion', {
            code: 'TRUNCATED_DOWNLOAD',
            retryable: true,
            url
          })
        );
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    });
  });
}

// Fetch JSON with bounded response size, decompression, retries, Retry-After,
// and AbortSignal cancellation.
async function fetchJson(url, options = {}) {
  const {
    headers = {},
    maxRetries = 3,
    baseDelayMs = 400,
    maxDelayMs = 15000,
    connectTimeoutMs = 30000,
    stallTimeoutMs = 30000,
    maxRedirects = 5,
    maxBytes = 4 * 1024 * 1024,
    signal
  } = options;

  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    throwIfAborted(signal);
    try {
      const { res, finalUrl, statusCode, headers: resHeaders } = await openHttpResponse(url, {
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'gzip, deflate',
          ...headers
        },
        maxRedirects,
        connectTimeoutMs,
        signal
      });

      if (statusCode < 200 || statusCode >= 300) {
        let snippet = '';
        try {
          const buf = await readBoundedStream(res, {
            maxBytes: 4096,
            stallTimeoutMs: 5000,
            signal,
            url: finalUrl
          });
          snippet = buf.toString('utf8');
        } catch {
          res.destroy();
        }
        const retryAfterMs = parseRetryAfter(resHeaders['retry-after'], maxDelayMs);
        const retryable = RETRYABLE_HTTP_STATUSES.has(statusCode);
        throw new NetworkError(`HTTP ${statusCode} requesting ${finalUrl}`, {
          code: `HTTP_${statusCode}`,
          statusCode,
          retryable,
          retryAfterMs,
          url: finalUrl,
          headers: resHeaders,
          responseSnippet: snippet
        });
      }

      const bodyBuf = await readBoundedStream(res, {
        maxBytes,
        stallTimeoutMs,
        signal,
        url: finalUrl
      });

      const text = bodyBuf.toString('utf8');
      try {
        return {
          data: JSON.parse(text),
          statusCode,
          headers: resHeaders,
          finalUrl
        };
      } catch (parseErr) {
        throw new NetworkError(`Invalid JSON response from ${finalUrl}: ${parseErr.message}`, {
          code: 'INVALID_JSON',
          statusCode,
          retryable: false,
          url: finalUrl,
          headers: resHeaders,
          responseSnippet: text.slice(0, 500),
          cause: parseErr
        });
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
      lastError = err;
      if (attempt < maxRetries && isRetryableError(err)) {
        const waitMs = computeBackoffMs(attempt, {
          baseDelayMs,
          maxDelayMs,
          retryAfterMs: err.retryAfterMs ?? null
        });
        await sleepWithAbort(waitMs, signal);
        continue;
      }
      throw err;
    }
  }

  throw lastError;
}

// Compute a file's cryptographic hash incrementally in O(1) memory.
function hashFileStream(filePath, algorithm = 'md5', signal) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    let settled = false;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      stream.destroy();
      reject(createAbortError());
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(hash.digest('hex'));
    });
  });
}

// Stream a single HTTP response into `partPath` with stall timeout, byte limit,
// backpressure, and throttled progress reporting.
function streamResponseToFile(res, partPath, options) {
  const {
    append,
    startOffset,
    expectedTotal,
    maxBytes,
    stallTimeoutMs,
    progressIntervalMs,
    onProgress,
    signal,
    url
  } = options;

  return new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(partPath, {
      flags: append ? 'a' : 'w',
      highWaterMark: 64 * 1024
    });

    let writtenThisAttempt = 0;
    let totalWritten = startOffset;
    let settled = false;
    let stallTimer = null;
    const startTime = Date.now();
    let lastReportTime = 0;
    let lastReportPercent = -1;

    const reportProgress = (force = false) => {
      if (!onProgress) return;
      const now = Date.now();
      const total = expectedTotal && expectedTotal > 0 ? expectedTotal : null;
      const percent = total ? Math.min(100, Math.round((totalWritten * 100) / total)) : null;
      if (
        !force &&
        now - lastReportTime < progressIntervalMs &&
        (percent === null || percent === lastReportPercent)
      ) {
        return;
      }
      lastReportTime = now;
      lastReportPercent = percent;
      const elapsedSec = Math.max(0.001, (now - startTime) / 1000);
      onProgress({
        loaded: totalWritten,
        total,
        percent,
        bytesPerSec: Math.round(writtenThisAttempt / elapsedSec),
        resumed: append
      });
    };

    const cleanup = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const closeWriterAndReject = (err, flushBeforeClose) => {
      let done = false;
      const finishReject = () => {
        if (done) return;
        done = true;
        reject(err);
      };

      if (writer.closed || writer.destroyed) {
        finishReject();
        return;
      }

      const guard = setTimeout(finishReject, 1500);
      if (typeof guard.unref === 'function') guard.unref();

      const onClosed = () => {
        clearTimeout(guard);
        finishReject();
      };

      writer.once('close', onClosed);
      writer.once('error', onClosed);

      if (flushBeforeClose && !writer.writableEnded) {
        try {
          writer.end();
        } catch {
          writer.destroy();
        }
      } else {
        writer.destroy();
      }
    };

    const fail = (err, { flushWriter = false } = {}) => {
      if (settled) return;
      settled = true;
      cleanup();
      res.unpipe(writer);
      res.destroy();
      closeWriterAndReject(err, flushWriter);
    };

    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (stallTimeoutMs > 0) {
        stallTimer = setTimeout(() => {
          fail(
            new NetworkError(`Download stalled with no data for ${stallTimeoutMs}ms`, {
              code: 'STALL_TIMEOUT',
              retryable: true,
              url
            }),
            { flushWriter: true }
          );
        }, stallTimeoutMs);
      }
    };

    const onAbort = () => fail(createAbortError(), { flushWriter: false });

    if (signal) {
      if (signal.aborted) {
        fail(createAbortError(), { flushWriter: false });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    resetStallTimer();

    res.on('data', (chunk) => {
      resetStallTimer();
      writtenThisAttempt += chunk.length;
      totalWritten += chunk.length;

      if (maxBytes > 0 && totalWritten > maxBytes) {
        fail(
          new NetworkError(`Download exceeded maximum allowed size (${maxBytes} bytes)`, {
            code: 'DOWNLOAD_TOO_LARGE',
            retryable: false,
            url
          }),
          { flushWriter: false }
        );
        return;
      }

      if (!writer.write(chunk)) {
        res.pause();
      }
      reportProgress(false);
    });

    writer.on('drain', () => {
      if (!settled) res.resume();
    });

    writer.on('error', (err) => {
      fail(
        new NetworkError(`Failed writing download to disk: ${err.message}`, {
          code: err.code || 'DISK_WRITE_ERROR',
          retryable: false,
          url,
          cause: err
        }),
        { flushWriter: false }
      );
    });

    res.on('error', (err) => {
      fail(
        new NetworkError(`Download stream interrupted: ${err.message}`, {
          code: err.code || 'STREAM_ERROR',
          retryable: true,
          url,
          cause: err
        }),
        { flushWriter: true }
      );
    });

    res.on('aborted', () => {
      fail(
        new NetworkError('Download connection dropped prematurely', {
          code: 'TRUNCATED_DOWNLOAD',
          retryable: true,
          url
        }),
        { flushWriter: true }
      );
    });

    res.on('end', () => {
      if (settled) return;
      if (!res.complete) {
        fail(
          new NetworkError('Download stream ended before server completed transfer', {
            code: 'TRUNCATED_DOWNLOAD',
            retryable: true,
            url
          }),
          { flushWriter: true }
        );
        return;
      }
      writer.end();
    });

    writer.on('close', () => {
      if (settled) return;
      if (writer.writableFinished) {
        settled = true;
        cleanup();
        reportProgress(true);
        resolve({
          bytesWritten: totalWritten,
          writtenThisAttempt
        });
      }
    });
  });
}

// Stream a remote file directly to `destPath` via `${destPath}.part`.
// Supports retries, HTTP Range resume (with If-Range), inactivity timeout,
// truncation checks, optional size/MD5/SHA256 verification, and AbortSignal.
async function downloadToFile(url, destPath, options = {}) {
  const {
    headers = {},
    maxRetries = 4,
    baseDelayMs = 500,
    maxDelayMs = 15000,
    connectTimeoutMs = 30000,
    stallTimeoutMs = 30000,
    maxRedirects = 5,
    maxBytes = 4 * 1024 * 1024 * 1024, // 4 GB safety ceiling
    expectedSize = null,
    expectedMd5 = null,
    expectedSha256 = null,
    progressIntervalMs = 100,
    resumeExisting = false,
    onProgress,
    signal
  } = options;

  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;

  if (!resumeExisting) {
    await removeWithRetry(partPath).catch(() => {});
  }

  let savedEtag = null;
  let savedLastModified = null;
  let serverKnownTotal = null;
  let finalHeaders = {};
  let finalUrl = url;
  let resumeAttempts = 0;
  let lastError = null;

  const getPartSize = async () => {
    try {
      const st = await fsp.stat(partPath);
      return st.isFile() ? st.size : 0;
    } catch {
      return 0;
    }
  };

  try {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      throwIfAborted(signal);

      let existingBytes = await getPartSize();
      const reqHeaders = {
        Accept: 'application/octet-stream, application/zip, */*',
        ...headers
      };

      const tryingResume = existingBytes > 0;
      if (tryingResume) {
        reqHeaders.Range = `bytes=${existingBytes}-`;
        const validator = savedEtag || savedLastModified;
        if (validator) {
          reqHeaders['If-Range'] = validator;
        }
      }

      try {
        const opened = await openHttpResponse(url, {
          headers: reqHeaders,
          maxRedirects,
          connectTimeoutMs,
          signal
        });

        const { res, statusCode, headers: resHeaders } = opened;
        finalUrl = opened.finalUrl;
        finalHeaders = resHeaders;

        if (resHeaders.etag) savedEtag = resHeaders.etag;
        if (resHeaders['last-modified']) savedLastModified = resHeaders['last-modified'];

        // 416 Range Not Satisfiable: check if `.part` already has all bytes.
        if (statusCode === 416 && tryingResume) {
          res.resume();
          const cr = parseContentRange(resHeaders['content-range']);
          if (cr && cr.total !== null && cr.total === existingBytes) {
            serverKnownTotal = cr.total;
            // Already complete; fall through to post-download verification.
          } else {
            await removeWithRetry(partPath).catch(() => {});
            savedEtag = null;
            savedLastModified = null;
            serverKnownTotal = null;
            if (attempt < maxRetries) {
              continue;
            }
            throw new NetworkError(`HTTP 416 Range Not Satisfiable for ${finalUrl}`, {
              code: 'HTTP_416',
              statusCode: 416,
              retryable: false,
              url: finalUrl,
              headers: resHeaders
            });
          }
        } else if (statusCode !== 200 && statusCode !== 206) {
          let snippet = '';
          try {
            const buf = await readBoundedStream(res, {
              maxBytes: 2048,
              stallTimeoutMs: 5000,
              signal,
              url: finalUrl
            });
            snippet = buf.toString('utf8');
          } catch {
            res.destroy();
          }
          const retryAfterMs = parseRetryAfter(resHeaders['retry-after'], maxDelayMs);
          throw new NetworkError(`HTTP ${statusCode} downloading ${finalUrl}`, {
            code: `HTTP_${statusCode}`,
            statusCode,
            retryable: RETRYABLE_HTTP_STATUSES.has(statusCode),
            retryAfterMs,
            url: finalUrl,
            headers: resHeaders,
            responseSnippet: snippet
          });
        } else {
          let append = false;
          let startOffset = 0;
          let expectedTotal = null;

          if (statusCode === 206 && tryingResume) {
            const cr = parseContentRange(resHeaders['content-range']);
            if (!cr || cr.start !== existingBytes) {
              // Server returned an unexpected range; discard partial and restart cleanly.
              res.destroy();
              await removeWithRetry(partPath).catch(() => {});
              throw new NetworkError(
                `Unexpected Content-Range "${resHeaders['content-range'] || ''}" (expected start ${existingBytes})`,
                {
                  code: 'INVALID_CONTENT_RANGE',
                  statusCode: 206,
                  retryable: true,
                  url: finalUrl
                }
              );
            }
            append = true;
            startOffset = existingBytes;
            resumeAttempts++;
            if (cr.total !== null) {
              expectedTotal = cr.total;
            } else if (resHeaders['content-length'] && /^\d+$/.test(resHeaders['content-length'])) {
              expectedTotal = existingBytes + Number(resHeaders['content-length']);
            }
          } else {
            // 200 OK (full transfer from byte 0)
            append = false;
            startOffset = 0;
            if (resHeaders['content-length'] && /^\d+$/.test(resHeaders['content-length'])) {
              expectedTotal = Number(resHeaders['content-length']);
            }
          }

          if (expectedTotal !== null) {
            serverKnownTotal = expectedTotal;
            if (maxBytes > 0 && expectedTotal > maxBytes) {
              res.destroy();
              throw new NetworkError(
                `Remote file size (${expectedTotal} bytes) exceeds limit (${maxBytes} bytes)`,
                {
                  code: 'DOWNLOAD_TOO_LARGE',
                  retryable: false,
                  url: finalUrl
                }
              );
            }
          }

          await streamResponseToFile(res, partPath, {
            append,
            startOffset,
            expectedTotal: expectedTotal || expectedSize || null,
            maxBytes,
            stallTimeoutMs,
            progressIntervalMs,
            onProgress,
            signal,
            url: finalUrl
          });
        }

        // Verify downloaded byte length against server Content-Length / Content-Range
        // and caller's expectedSize (when supplied).
        const finalSize = await getPartSize();
        if (serverKnownTotal !== null && finalSize !== serverKnownTotal) {
          if (finalSize > serverKnownTotal) {
            // Oversized corruption: discard `.part` before retrying.
            await removeWithRetry(partPath).catch(() => {});
          }
          throw new NetworkError(
            `Incomplete download: received ${finalSize} of ${serverKnownTotal} bytes`,
            {
              code: 'TRUNCATED_DOWNLOAD',
              retryable: true,
              url: finalUrl
            }
          );
        }

        if (expectedSize && expectedSize > 0 && finalSize !== expectedSize) {
          // If server sent no Content-Length and we got fewer bytes than expected,
          // treat as truncated; if larger, discard `.part`.
          if (finalSize > expectedSize || serverKnownTotal !== null) {
            await removeWithRetry(partPath).catch(() => {});
          }
          throw new NetworkError(
            `Downloaded file size mismatch: got ${finalSize} bytes, expected ${expectedSize} bytes`,
            {
              code: 'SIZE_MISMATCH',
              retryable: finalSize < expectedSize,
              url: finalUrl
            }
          );
        }

        // Optional streaming hash verification (zero extra RAM).
        if (expectedMd5) {
          const actualMd5 = await hashFileStream(partPath, 'md5', signal);
          if (actualMd5.toLowerCase() !== String(expectedMd5).trim().toLowerCase()) {
            await removeWithRetry(partPath).catch(() => {});
            throw new NetworkError(
              `MD5 checksum mismatch (expected ${expectedMd5}, got ${actualMd5})`,
              {
                code: 'CHECKSUM_MISMATCH',
                retryable: true,
                url: finalUrl
              }
            );
          }
        }

        if (expectedSha256) {
          const actualSha256 = await hashFileStream(partPath, 'sha256', signal);
          if (actualSha256.toLowerCase() !== String(expectedSha256).trim().toLowerCase()) {
            await removeWithRetry(partPath).catch(() => {});
            throw new NetworkError(
              `SHA-256 checksum mismatch (expected ${expectedSha256}, got ${actualSha256})`,
              {
                code: 'CHECKSUM_MISMATCH',
                retryable: true,
                url: finalUrl
              }
            );
          }
        }

        // Atomically commit verified `.part` file into `destPath`.
        await renameWithRetry(partPath, destPath);
        return {
          path: destPath,
          bytes: finalSize,
          headers: finalHeaders,
          finalUrl,
          resumed: resumeAttempts > 0,
          attempts: attempt + 1
        };
      } catch (err) {
        if (isAbortError(err)) {
          throw err;
        }
        lastError = err;
        if (attempt < maxRetries && isRetryableError(err)) {
          const waitMs = computeBackoffMs(attempt, {
            baseDelayMs,
            maxDelayMs,
            retryAfterMs: err.retryAfterMs ?? null
          });
          await sleepWithAbort(waitMs, signal);
          continue;
        }
        throw err;
      }
    }

    throw lastError;
  } catch (err) {
    // Always clean up partial download on abort or unrecoverable failure.
    await removeWithRetry(partPath).catch(() => {});
    throw err;
  }
}

module.exports = {
  DEFAULT_USER_AGENT,
  NetworkError,
  createAbortError,
  isAbortError,
  validateHttpUrl,
  parseRetryAfter,
  parseContentRange,
  fetchJson,
  downloadToFile,
  hashFileStream
};
