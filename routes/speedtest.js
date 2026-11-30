const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const MAX_DOWN_BYTES = 25 * 1024 * 1024;
const MAX_UP_BYTES = 25 * 1024 * 1024;
const CHUNK = 64 * 1024;

// A single pre-generated random chunk, reused for every response. Random bytes
// are incompressible, so a proxy or gzip layer can't inflate the measured rate.
const CHUNK_BUF = crypto.randomBytes(CHUNK);

// GET /api/speedtest/ping — tiny response for the latency baseline
router.get('/ping', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ t: Date.now() });
});

// GET /api/speedtest/down?bytes=N — streams N incompressible bytes
router.get('/down', (req, res) => {
  const requested = parseInt(req.query.bytes, 10);
  if (!Number.isFinite(requested) || requested <= 0) {
    return res.status(400).json({ error: 'bytes must be a positive integer' });
  }
  const total = Math.min(requested, MAX_DOWN_BYTES);

  res.set({
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(total),
    'Cache-Control': 'no-store',
    // Never let a compression layer touch this — it would fake the throughput
    'Content-Encoding': 'identity',
  });

  let sent = 0;
  function pump() {
    while (sent < total) {
      const size = Math.min(CHUNK, total - sent);
      const buf = size === CHUNK ? CHUNK_BUF : CHUNK_BUF.subarray(0, size);
      sent += size;
      // write() returning false means the socket buffer is full; resume on drain
      if (!res.write(buf)) {
        res.once('drain', pump);
        return;
      }
    }
    res.end();
  }
  pump();
});

// POST /api/speedtest/up — drains the request body and reports what it received
router.post('/up', (req, res) => {
  let received = 0;
  let aborted = false;

  req.on('data', (chunk) => {
    received += chunk.length;
    if (received > MAX_UP_BYTES && !aborted) {
      aborted = true;
      res.status(413).json({ error: 'payload too large' });
      req.destroy();
    }
  });

  req.on('end', () => {
    if (aborted) return;
    res.set('Cache-Control', 'no-store');
    res.json({ bytes: received });
  });

  req.on('error', () => {
    if (!aborted && !res.headersSent) res.status(400).end();
  });
});

module.exports = router;
