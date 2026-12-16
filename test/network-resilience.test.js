'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const {
  fetchJson,
  downloadToFile,
  NetworkError,
  isAbortError
} = require('../lib/network');

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-net-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl, server);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('network: streams multi-MB download to disk with integrity and progress', async () => {
  const payload = crypto.randomBytes(3 * 1024 * 1024 + 137);
  const expectedMd5 = crypto.createHash('md5').update(payload).digest('hex');

  await withTempDir(async (dir) => {
    await withServer((req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length)
      });
      res.end(payload);
    }, async (baseUrl) => {
      const dest = path.join(dir, 'mod.zip');
      const progressEvents = [];
      const result = await downloadToFile(`${baseUrl}/mod.zip`, dest, {
        expectedSize: payload.length,
        expectedMd5,
        progressIntervalMs: 0,
        onProgress: (p) => progressEvents.push(p)
      });

      assert.equal(result.bytes, payload.length);
      assert.equal(result.resumed, false);
      const written = await fs.readFile(dest);
      assert.ok(written.equals(payload));
      assert.ok(progressEvents.length >= 1);
      assert.equal(progressEvents[progressEvents.length - 1].percent, 100);

      // No leftover .part file
      await assert.rejects(fs.access(`${dest}.part`));
    });
  });
});

test('network: resumes interrupted download via HTTP Range + If-Range', async () => {
  const payload = crypto.randomBytes(512 * 1024);
  const etag = '"sa2-etag-v1"';
  const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex');
  let requests = 0;
  let sawIfRange = null;

  await withTempDir(async (dir) => {
    await withServer((req, res) => {
      requests++;
      const rangeHeader = req.headers.range;
      if (requests === 1) {
        // Send first 128 KB then abruptly drop TCP connection mid-transfer.
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(payload.length),
          'Accept-Ranges': 'bytes',
          ETag: etag
        });
        res.write(payload.subarray(0, 128 * 1024), () => {
          req.socket.destroy();
        });
        return;
      }

      assert.ok(rangeHeader && rangeHeader.startsWith('bytes='), `expected Range header, got ${rangeHeader}`);
      sawIfRange = req.headers['if-range'];
      const start = Number(rangeHeader.replace(/^bytes=(\d+)-$/, '$1'));
      const slice = payload.subarray(start);
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
        ETag: etag
      });
      res.end(slice);
    }, async (baseUrl) => {
      const dest = path.join(dir, 'resumed.bin');
      const result = await downloadToFile(`${baseUrl}/file`, dest, {
        expectedSize: payload.length,
        expectedSha256,
        maxRetries: 3,
        baseDelayMs: 10
      });

      assert.equal(requests, 2);
      assert.equal(sawIfRange, etag);
      assert.equal(result.resumed, true);
      assert.equal(result.bytes, payload.length);
      const written = await fs.readFile(dest);
      assert.ok(written.equals(payload));
    });
  });
});

test('network: handles server ignoring Range (returns 200 OK) without duplicating bytes', async () => {
  const payload = crypto.randomBytes(200 * 1024);
  let requests = 0;

  await withTempDir(async (dir) => {
    await withServer((req, res) => {
      requests++;
      if (requests === 1) {
        res.writeHead(200, { 'Content-Length': String(payload.length) });
        res.write(payload.subarray(0, 50 * 1024), () => req.socket.destroy());
        return;
      }
      // Ignore Range header and send full 200 OK
      res.writeHead(200, { 'Content-Length': String(payload.length) });
      res.end(payload);
    }, async (baseUrl) => {
      const dest = path.join(dir, 'full-restart.bin');
      const result = await downloadToFile(`${baseUrl}/file`, dest, {
        expectedSize: payload.length,
        maxRetries: 2,
        baseDelayMs: 10
      });

      assert.equal(requests, 2);
      assert.equal(result.resumed, false);
      assert.equal(result.bytes, payload.length);
      const written = await fs.readFile(dest);
      assert.ok(written.equals(payload));
    });
  });
});

test('network: retries 429/503 with Retry-After and fails fast on 404', async () => {
  let retryHits = 0;
  let notFoundHits = 0;

  await withServer((req, res) => {
    if (req.url === '/flaky') {
      retryHits++;
      if (retryHits === 1) {
        res.writeHead(503, { 'Retry-After': '0' });
        res.end('Service Unavailable');
        return;
      }
      if (retryHits === 2) {
        res.writeHead(429, { 'Retry-After': '0' });
        res.end('Rate Limited');
        return;
      }
      const body = zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, attempt: retryHits })));
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip'
      });
      res.end(body);
      return;
    }

    if (req.url === '/missing') {
      notFoundHits++;
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
  }, async (baseUrl) => {
    const okRes = await fetchJson(`${baseUrl}/flaky`, {
      maxRetries: 3,
      baseDelayMs: 10
    });
    assert.deepEqual(okRes.data, { ok: true, attempt: 3 });
    assert.equal(retryHits, 3);

    await assert.rejects(
      fetchJson(`${baseUrl}/missing`, { maxRetries: 3, baseDelayMs: 10 }),
      (err) => err instanceof NetworkError && err.statusCode === 404
    );
    assert.equal(notFoundHits, 1);
  });
});

test('network: stall timeout aborts hung stream, while steady trickle completes', async () => {
  let hungHits = 0;

  await withTempDir(async (dir) => {
    await withServer((req, res) => {
      if (req.url === '/hung') {
        hungHits++;
        res.writeHead(200, { 'Content-Length': '10000' });
        res.write(Buffer.alloc(100, 0x41));
        // Never send the rest
        return;
      }
      if (req.url === '/trickle') {
        res.writeHead(200, { 'Content-Length': '500' });
        let sent = 0;
        const iv = setInterval(() => {
          if (res.destroyed) {
            clearInterval(iv);
            return;
          }
          res.write(Buffer.alloc(100, 0x42));
          sent += 100;
          if (sent >= 500) {
            clearInterval(iv);
            res.end();
          }
        }, 40);
      }
    }, async (baseUrl) => {
      const hungDest = path.join(dir, 'hung.bin');
      await assert.rejects(
        downloadToFile(`${baseUrl}/hung`, hungDest, {
          stallTimeoutMs: 120,
          maxRetries: 1,
          baseDelayMs: 10
        }),
        (err) => err instanceof NetworkError && err.code === 'STALL_TIMEOUT'
      );
      assert.equal(hungHits, 2);
      await assert.rejects(fs.access(`${hungDest}.part`));

      // Total duration (~200ms) > stallTimeoutMs (120ms), yet succeeds because chunks keep arriving.
      const trickleDest = path.join(dir, 'trickle.bin');
      const res = await downloadToFile(`${baseUrl}/trickle`, trickleDest, {
        stallTimeoutMs: 120,
        maxRetries: 0
      });
      assert.equal(res.bytes, 500);
    });
  });
});

test('network: AbortSignal cancels active download and removes .part file', async () => {
  await withTempDir(async (dir) => {
    await withServer((req, res) => {
      res.writeHead(200, { 'Content-Length': '1000000' });
      res.write(Buffer.alloc(4096, 0x55));
      // Hold open until aborted
    }, async (baseUrl) => {
      const controller = new AbortController();
      const dest = path.join(dir, 'aborted.bin');
      setTimeout(() => controller.abort(new Error('user closed window')), 60);

      await assert.rejects(
        downloadToFile(`${baseUrl}/slow`, dest, {
          signal: controller.signal,
          stallTimeoutMs: 5000,
          maxRetries: 3
        }),
        (err) => isAbortError(err)
      );

      await assert.rejects(fs.access(dest));
      await assert.rejects(fs.access(`${dest}.part`));
    });
  });
});

test('network: validates redirects, protocol, checksum mismatch, and JSON size cap', async () => {
  const payload = Buffer.from('hello world payload');

  await withTempDir(async (dir) => {
    await withServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/target' });
        res.end();
        return;
      }
      if (req.url === '/target') {
        res.writeHead(200, { 'Content-Length': String(payload.length) });
        res.end(payload);
        return;
      }
      if (req.url === '/loop') {
        res.writeHead(302, { Location: '/loop' });
        res.end();
        return;
      }
      if (req.url === '/huge-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ blob: 'x'.repeat(20000) }));
      }
    }, async (baseUrl) => {
      // Relative redirect succeeds
      const okPath = path.join(dir, 'redirected.bin');
      const r = await downloadToFile(`${baseUrl}/redirect`, okPath);
      assert.equal(r.bytes, payload.length);

      // MD5 mismatch fails and deletes .part
      const badMd5Path = path.join(dir, 'bad-md5.bin');
      await assert.rejects(
        downloadToFile(`${baseUrl}/target`, badMd5Path, {
          expectedMd5: '0'.repeat(32),
          maxRetries: 0
        }),
        (err) => err instanceof NetworkError && err.code === 'CHECKSUM_MISMATCH'
      );
      await assert.rejects(fs.access(`${badMd5Path}.part`));

      // Redirect loop rejected
      await assert.rejects(
        fetchJson(`${baseUrl}/loop`, { maxRedirects: 3, maxRetries: 0 }),
        (err) => err instanceof NetworkError && err.code === 'TOO_MANY_REDIRECTS'
      );

      // Oversized JSON rejected
      await assert.rejects(
        fetchJson(`${baseUrl}/huge-json`, { maxBytes: 1024, maxRetries: 0 }),
        (err) => err instanceof NetworkError && err.code === 'RESPONSE_TOO_LARGE'
      );

      // Non-HTTP protocol rejected
      await assert.rejects(
        fetchJson('file:///etc/passwd', { maxRetries: 0 }),
        (err) => err instanceof NetworkError && err.code === 'UNSUPPORTED_PROTOCOL'
      );
    });
  });
});
