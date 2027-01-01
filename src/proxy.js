'use strict';

const crypto = require('crypto');
const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const net = require('net');
const axios = require('axios');
const NodeCache = require('node-cache');
const { COMMON_HEADERS } = require('./vegaLoader');
const { IS_TERMUX } = require('./runtimeEnv');

const PROXY_SECRET =
  process.env.PROXY_SECRET || crypto.randomBytes(24).toString('hex');

const DEFAULT_TURBO_CONNS = IS_TERMUX ? 4 : 2;
const TURBO_CONNECTIONS = Math.max(
  1,
  Math.min(6, parseInt(process.env.TURBO_CONNECTIONS || String(DEFAULT_TURBO_CONNS), 10) || DEFAULT_TURBO_CONNS)
);
const TURBO_CHUNK_BYTES = Math.max(
  512 * 1024,
  Math.min(4 * 1024 * 1024, parseInt(process.env.TURBO_CHUNK_BYTES || String(2 * 1024 * 1024), 10) || 2 * 1024 * 1024)
);
const TURBO_MIN_TOTAL_BYTES = 4 * 1024 * 1024;
const FORWARD_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control'];

const dnsCache = new NodeCache({ stdTTL: 60 * 5, checkperiod: 60 }); // 5m DNS SSRF validation cache
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 96, maxFreeSockets: 24 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 96, maxFreeSockets: 24 });
const proxyHttp = axios.create({
  httpAgent,
  httpsAgent,
  maxRedirects: 5,
});

function signPayload(payloadB64) {
  return crypto
    .createHmac('sha256', PROXY_SECRET)
    .update(payloadB64)
    .digest('base64url')
    .slice(0, 22);
}

function createSignedProxyUrl(baseUrl, targetUrl, headers = {}, type = '') {
  const payload = Buffer.from(JSON.stringify({ u: targetUrl, h: headers, t: type }), 'utf8').toString('base64url');
  const sig = signPayload(payload);
  const isHls = String(type).toLowerCase().includes('m3u8') || /\.m3u8(\?|$)/i.test(targetUrl);
  const route = isHls ? '/proxy/hls' : '/proxy/media';
  return `${baseUrl}${route}?d=${encodeURIComponent(payload)}&s=${encodeURIComponent(sig)}`;
}

function createSignedTurboUrl(baseUrl, targetUrl, headers = {}, type = '') {
  const isHls = String(type).toLowerCase().includes('m3u8') || /\.m3u8(\?|$)/i.test(targetUrl);
  if (isHls) return createSignedProxyUrl(baseUrl, targetUrl, headers, type);
  const payload = Buffer.from(JSON.stringify({ u: targetUrl, h: headers, t: type }), 'utf8').toString('base64url');
  const sig = signPayload(payload);
  return `${baseUrl}/proxy/turbo?d=${encodeURIComponent(payload)}&s=${encodeURIComponent(sig)}`;
}

function verifyAndDecodePayload(payloadB64, sig) {
  if (!payloadB64 || !sig) return null;
  const expected = signPayload(payloadB64);
  const a = Buffer.from(expected);
  const b = Buffer.from(String(sig));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.u !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function isPrivateIp(ip) {
  if (!net.isIP(ip)) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
  return false;
}

async function assertSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Unsupported protocol');
  }
  const host = parsed.hostname;
  if (!host || host === 'localhost' || host.endsWith('.local')) {
    throw new Error('Blocked host');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Blocked private IP');
    return parsed.href;
  }
  const cachedSafe = dnsCache.get(host);
  if (cachedSafe === true) return parsed.href;
  if (cachedSafe === false) throw new Error('Blocked resolved private IP');

  const records = await dns.lookup(host, { all: true });
  for (const r of records) {
    if (isPrivateIp(r.address)) {
      dnsCache.set(host, false, 60);
      throw new Error('Blocked resolved private IP');
    }
  }
  dnsCache.set(host, true);
  return parsed.href;
}

function rewriteHlsPlaylist(content, playlistUrl, headers, baseUrl) {
  return content
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." attributes inside EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA
        return line.replace(/URI="([^"]+)"/g, (_, uri) => {
          try {
            const abs = new URL(uri, playlistUrl).href;
            return `URI="${createSignedProxyUrl(baseUrl, abs, headers, /\.m3u8/i.test(abs) ? 'm3u8' : 'bin')}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }
      try {
        const abs = new URL(trimmed, playlistUrl).href;
        const type = /\.m3u8(\?|$)/i.test(abs) ? 'm3u8' : 'ts';
        return createSignedProxyUrl(baseUrl, abs, headers, type);
      } catch {
        return line;
      }
    })
    .join('\n');
}

function parseRangeHeader(rangeHeader) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const m = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return null;
  const rawStart = m[1];
  const rawEnd = m[2];
  if (rawStart === '' && rawEnd === '') return null;
  if (rawStart === '') return { suffix: parseInt(rawEnd, 10) };
  const start = parseInt(rawStart, 10);
  const end = rawEnd !== '' ? parseInt(rawEnd, 10) : null;
  if (!Number.isFinite(start) || start < 0) return null;
  if (end !== null && (!Number.isFinite(end) || end < start)) return null;
  return { start, end };
}

function parseContentRange(header) {
  if (!header || typeof header !== 'string') return null;
  const m = header.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
  if (!m) return null;
  const start = parseInt(m[1], 10);
  const end = parseInt(m[2], 10);
  const total = m[3] === '*' ? null : parseInt(m[3], 10);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  if (total !== null && (!Number.isFinite(total) || total <= 0)) return null;
  return { start, end, total };
}

function copyForwardHeaders(upstreamHeaders, res, ensureAcceptRanges = true) {
  for (const h of FORWARD_HEADERS) {
    if (upstreamHeaders[h]) res.setHeader(h, upstreamHeaders[h]);
  }
  if (ensureAcceptRanges && !upstreamHeaders['accept-ranges']) {
    res.setHeader('Accept-Ranges', 'bytes');
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Connection', 'keep-alive');
}

function writeWithBackpressure(res, chunk, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted || res.destroyed || res.writableEnded) {
      return resolve(false);
    }
    const ok = res.write(chunk);
    if (ok) return resolve(true);
    const onDrain = () => { cleanup(); resolve(true); };
    const onClose = () => { cleanup(); resolve(false); };
    const onErr = (err) => { cleanup(); reject(err); };
    const onAbort = () => { cleanup(); resolve(false); };
    const cleanup = () => {
      res.removeListener('drain', onDrain);
      res.removeListener('close', onClose);
      res.removeListener('error', onErr);
      signal.removeEventListener('abort', onAbort);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onErr);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function pipeStreamAsync(stream, res, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (err) {
        try { stream.destroy(); } catch {}
        reject(err);
      } else {
        resolve();
      }
    };
    const onAbort = () => {
      try { stream.destroy(); } catch {}
      finish(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    stream.on('data', (chunk) => {
      if (signal.aborted || res.destroyed || res.writableEnded) {
        try { stream.destroy(); } catch {}
        return finish(null);
      }
      if (!res.write(chunk)) {
        stream.pause();
        const resume = () => {
          res.removeListener('close', onResClose);
          if (!signal.aborted && !res.destroyed) stream.resume();
        };
        const onResClose = () => {
          res.removeListener('drain', resume);
          try { stream.destroy(); } catch {}
          finish(null);
        };
        res.once('drain', resume);
        res.once('close', onResClose);
      }
    });
    stream.once('end', () => finish(null));
    stream.once('error', (err) => finish(err));
  });
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function attachAbortCleanup(req, res, ac, onCancel) {
  const onClose = () => {
    if (!res.writableEnded) {
      ac.abort();
      if (typeof onCancel === 'function') onCancel();
    }
  };
  res.on('close', onClose);
  req.on('aborted', onClose);
}

function registerProxyRoutes(app, getPublicBaseUrl) {
  app.get('/proxy/media', async (req, res) => {
    const decoded = verifyAndDecodePayload(req.query.d, req.query.s);
    if (!decoded) return res.status(403).send('Invalid proxy signature');
    if (req.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);
    const ac = new AbortController();
    let upstreamStream = null;
    attachAbortCleanup(req, res, ac, () => {
      if (upstreamStream && typeof upstreamStream.destroy === 'function') {
        upstreamStream.destroy();
      }
    });

    try {
      const safeUrl = await assertSafePublicUrl(decoded.u);
      const reqHeaders = {
        ...COMMON_HEADERS,
        ...(decoded.h || {}),
      };
      if (req.headers.range) reqHeaders.Range = req.headers.range;

      const upstream = await proxyHttp.get(safeUrl, {
        headers: reqHeaders,
        responseType: 'stream',
        timeout: 20000,
        signal: ac.signal,
        validateStatus: (s) => s >= 200 && s < 400,
      });
      upstreamStream = upstream.data;

      if (res.destroyed || ac.signal.aborted) {
        if (upstreamStream && typeof upstreamStream.destroy === 'function') upstreamStream.destroy();
        return;
      }

      res.status(upstream.status);
      copyForwardHeaders(upstream.headers, res, true);
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      upstreamStream.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      upstreamStream.pipe(res);
    } catch (err) {
      if (ac.signal.aborted || res.destroyed) return;
      if (!res.headersSent) {
        res.status(502).send(`Proxy error: ${err.message}`);
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  });

  app.head('/proxy/turbo', async (req, res) => {
    const decoded = verifyAndDecodePayload(req.query.d, req.query.s);
    if (!decoded) return res.status(403).end();
    try {
      const safeUrl = await assertSafePublicUrl(decoded.u);
      const reqHeaders = { ...COMMON_HEADERS, ...(decoded.h || {}) };
      let upstream = await proxyHttp.head(safeUrl, {
        headers: reqHeaders,
        timeout: 10000,
        validateStatus: () => true,
      });
      if (upstream.status === 403 || upstream.status === 405 || upstream.status === 501) {
        const probe = await proxyHttp.get(safeUrl, {
          headers: { ...reqHeaders, Range: 'bytes=0-0' },
          responseType: 'stream',
          timeout: 10000,
          validateStatus: () => true,
        });
        if (probe.data && typeof probe.data.destroy === 'function') probe.data.destroy();
        const cr = parseContentRange(probe.headers['content-range']);
        res.status(probe.status === 206 ? 200 : probe.status);
        copyForwardHeaders(probe.headers, res, true);
        if (cr && cr.total) res.setHeader('Content-Length', String(cr.total));
        res.removeHeader('content-range');
        return res.end();
      }
      res.status(upstream.status);
      copyForwardHeaders(upstream.headers, res, true);
      return res.end();
    } catch {
      if (!res.headersSent) return res.status(502).end();
      return res.end();
    }
  });

  app.get('/proxy/turbo', async (req, res) => {
    const decoded = verifyAndDecodePayload(req.query.d, req.query.s);
    if (!decoded) return res.status(403).send('Invalid proxy signature');
    if (req.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);

    const ac = new AbortController();
    const activeStreams = new Set();
    const chunkCache = new Map();
    const trackStream = (s) => {
      if (s && typeof s.destroy === 'function') activeStreams.add(s);
    };
    const untrackStream = (s) => {
      activeStreams.delete(s);
    };
    attachAbortCleanup(req, res, ac, () => {
      for (const s of activeStreams) {
        try { s.destroy(); } catch {}
      }
      activeStreams.clear();
      chunkCache.clear();
    });

    try {
      const safeUrl = await assertSafePublicUrl(decoded.u);
      const baseHeaders = {
        ...COMMON_HEADERS,
        ...(decoded.h || {}),
      };

      const parsedRange = parseRangeHeader(req.headers.range);

      // Suffix ranges (e.g. bytes=-500) pass through directly in a single request
      if (parsedRange && parsedRange.suffix !== undefined) {
        const upstream = await proxyHttp.get(safeUrl, {
          headers: { ...baseHeaders, Range: req.headers.range },
          responseType: 'stream',
          timeout: 20000,
          signal: ac.signal,
          validateStatus: (s) => (s >= 200 && s < 400) || s === 416,
        });
        trackStream(upstream.data);
        if (ac.signal.aborted || res.destroyed) return upstream.data.destroy();
        res.status(upstream.status);
        copyForwardHeaders(upstream.headers, res, true);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        upstream.data.on('error', () => { if (!res.writableEnded) res.destroy(); });
        return upstream.data.pipe(res);
      }

      const hasRangeHeader = Boolean(parsedRange);
      const reqStart = parsedRange ? parsedRange.start : 0;
      const reqEnd = parsedRange && parsedRange.end !== null ? parsedRange.end : null;
      const firstChunkEnd =
        reqEnd !== null ? Math.min(reqEnd, reqStart + TURBO_CHUNK_BYTES - 1) : reqStart + TURBO_CHUNK_BYTES - 1;

      const firstRes = await proxyHttp.get(safeUrl, {
        headers: { ...baseHeaders, Range: `bytes=${reqStart}-${firstChunkEnd}` },
        responseType: 'stream',
        timeout: 20000,
        signal: ac.signal,
        validateStatus: (s) => (s >= 200 && s < 400) || s === 416,
      });
      trackStream(firstRes.data);

      if (ac.signal.aborted || res.destroyed) {
        firstRes.data.destroy();
        untrackStream(firstRes.data);
        return;
      }

      if (firstRes.status === 416) {
        res.status(416);
        copyForwardHeaders(firstRes.headers, res, true);
        firstRes.data.destroy();
        untrackStream(firstRes.data);
        return res.end();
      }

      const firstCr = firstRes.status === 206 ? parseContentRange(firstRes.headers['content-range']) : null;
      const total = firstCr ? firstCr.total : null;
      const targetEnd =
        total !== null
          ? (reqEnd !== null ? Math.min(reqEnd, total - 1) : total - 1)
          : null;
      const totalToSend = targetEnd !== null ? targetEnd - reqStart + 1 : 0;

      // Single-stream fallback when upstream doesn't support Range, file is small, or request fits in 1 chunk
      const canTurbo =
        TURBO_CONNECTIONS > 1 &&
        firstRes.status === 206 &&
        firstCr !== null &&
        total !== null &&
        total >= TURBO_MIN_TOTAL_BYTES &&
        firstCr.start === reqStart &&
        firstCr.end < targetEnd &&
        totalToSend > TURBO_CHUNK_BYTES;

      if (!canTurbo) {
        res.status(firstRes.status);
        copyForwardHeaders(firstRes.headers, res, true);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        firstRes.data.on('error', () => { if (!res.writableEnded) res.destroy(); });
        firstRes.data.once('close', () => untrackStream(firstRes.data));
        return firstRes.data.pipe(res);
      }

      // Reuse final redirected CDN URL for subsequent chunks (avoids repeating 302 per chunk)
      let chunkUrl = safeUrl;
      const redirectedUrl =
        firstRes.request && firstRes.request.res && firstRes.request.res.responseUrl;
      if (redirectedUrl && redirectedUrl !== safeUrl) {
        chunkUrl = await assertSafePublicUrl(redirectedUrl);
      }

      // Build response headers immediately so first byte of chunk 0 reaches player with zero wait
      const responseStatus = hasRangeHeader ? 206 : 200;
      res.status(responseStatus);
      if (firstRes.headers['content-type']) res.setHeader('Content-Type', firstRes.headers['content-type']);
      if (firstRes.headers['cache-control']) res.setHeader('Cache-Control', firstRes.headers['cache-control']);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('Content-Length', String(totalToSend));
      res.setHeader('X-Turbo-Boost', `${TURBO_CONNECTIONS}x`);
      if (hasRangeHeader) {
        res.setHeader('Content-Range', `bytes ${reqStart}-${targetEnd}/${total}`);
      }
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      // Prepare chunk queue starting immediately after chunk 0
      const chunks = [];
      let cursor = firstCr.end + 1;
      while (cursor <= targetEnd) {
        const end = Math.min(targetEnd, cursor + TURBO_CHUNK_BYTES - 1);
        chunks.push({ start: cursor, end });
        cursor = end + 1;
      }

      let maxConcurrency = TURBO_CONNECTIONS;
      let nextToFetch = 0;
      let nextToWrite = 0;
      let inFlight = 0;
      let fatalError = null;
      let notify = null;

      const wake = () => {
        if (notify) {
          const fn = notify;
          notify = null;
          fn();
        }
      };
      const waitEvent = () =>
        new Promise((resolve) => {
          notify = resolve;
        });

      const fetchChunkWithRetry = async (start, end) => {
        const expectedLen = end - start + 1;
        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (ac.signal.aborted || res.destroyed) return null;
          try {
            const resp = await proxyHttp.get(chunkUrl, {
              headers: { ...baseHeaders, Range: `bytes=${start}-${end}` },
              responseType: 'arraybuffer',
              timeout: 25000,
              signal: ac.signal,
              maxContentLength: expectedLen + 4096,
              validateStatus: () => true,
            });
            if (resp.status === 206) {
              const buf = Buffer.from(resp.data);
              if (buf.length === expectedLen) return buf;
              lastErr = new Error(`Short chunk (${buf.length}/${expectedLen})`);
            } else if (resp.status === 429 || resp.status === 403 || resp.status === 503) {
              // Adaptive backoff: drop to single connection if CDN rate-limits parallel requests
              maxConcurrency = 1;
              lastErr = new Error(`Upstream HTTP ${resp.status}`);
              await sleepAbortable(250 * (attempt + 1), ac.signal);
              continue;
            } else {
              lastErr = new Error(`Unexpected chunk status ${resp.status}`);
              break;
            }
          } catch (err) {
            if (ac.signal.aborted || res.destroyed) return null;
            lastErr = err;
            await sleepAbortable(200 * (attempt + 1), ac.signal);
          }
        }
        throw lastErr || new Error('Chunk fetch failed');
      };

      const pumpWorkers = () => {
        if (ac.signal.aborted || fatalError || res.destroyed) return;
        const maxWindow = maxConcurrency;
        while (
          inFlight < maxConcurrency &&
          nextToFetch < chunks.length &&
          nextToFetch - nextToWrite < maxWindow
        ) {
          const idx = nextToFetch++;
          const { start, end } = chunks[idx];
          inFlight++;
          fetchChunkWithRetry(start, end)
            .then((buf) => {
              inFlight--;
              if (buf && !ac.signal.aborted && !res.destroyed) {
                chunkCache.set(idx, buf);
              }
              wake();
              pumpWorkers();
            })
            .catch((err) => {
              inFlight--;
              if (!ac.signal.aborted && !fatalError) {
                fatalError = err;
                ac.abort();
              }
              wake();
            });
        }
      };

      // Start prefetching chunks 1..N while streaming chunk 0 directly to Nuvio
      pumpWorkers();
      try {
        await pipeStreamAsync(firstRes.data, res, ac.signal);
      } finally {
        untrackStream(firstRes.data);
      }

      // Sequentially write prefetched chunks in strict order with backpressure
      while (nextToWrite < chunks.length && !ac.signal.aborted && !res.destroyed) {
        if (fatalError) throw fatalError;
        if (!chunkCache.has(nextToWrite)) {
          pumpWorkers();
          await waitEvent();
          continue;
        }
        const buf = chunkCache.get(nextToWrite);
        chunkCache.delete(nextToWrite);
        nextToWrite++;
        pumpWorkers();
        const keepGoing = await writeWithBackpressure(res, buf, ac.signal);
        if (!keepGoing) break;
      }

      if (fatalError && !ac.signal.aborted) throw fatalError;
      if (!ac.signal.aborted && !res.destroyed && !res.writableEnded) {
        res.end();
      }
    } catch (err) {
      chunkCache.clear();
      if (ac.signal.aborted || res.destroyed) {
        if (!res.writableEnded) res.destroy();
        return;
      }
      if (!res.headersSent) {
        res.status(502).send(`Turbo proxy error: ${err.message}`);
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  });

  app.get('/proxy/hls', async (req, res) => {
    const decoded = verifyAndDecodePayload(req.query.d, req.query.s);
    if (!decoded) return res.status(403).send('Invalid proxy signature');
    try {
      const safeUrl = await assertSafePublicUrl(decoded.u);
      const upstream = await proxyHttp.get(safeUrl, {
        headers: { ...COMMON_HEADERS, ...(decoded.h || {}) },
        responseType: 'text',
        timeout: 15000,
      });
      const baseUrl = getPublicBaseUrl(req);
      const rewritten = rewriteHlsPlaylist(String(upstream.data), safeUrl, decoded.h || {}, baseUrl);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      res.send(rewritten);
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).send(`HLS proxy error: ${err.message}`);
      }
    }
  });
}

module.exports = {
  createSignedProxyUrl,
  createSignedTurboUrl,
  registerProxyRoutes,
  assertSafePublicUrl,
};
