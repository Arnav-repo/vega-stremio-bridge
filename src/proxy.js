'use strict';

const crypto = require('crypto');
const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const net = require('net');
const axios = require('axios');
const NodeCache = require('node-cache');
const { COMMON_HEADERS } = require('./vegaLoader');

const PROXY_SECRET =
  process.env.PROXY_SECRET || crypto.randomBytes(24).toString('hex');

const dnsCache = new NodeCache({ stdTTL: 60 * 5, checkperiod: 60 }); // 5m DNS SSRF validation cache
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 });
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

function registerProxyRoutes(app, getPublicBaseUrl) {
  app.get('/proxy/media', async (req, res) => {
    const decoded = verifyAndDecodePayload(req.query.d, req.query.s);
    if (!decoded) return res.status(403).send('Invalid proxy signature');
    const ac = new AbortController();
    let upstreamStream = null;
    const onClose = () => {
      if (!res.writableEnded) {
        ac.abort();
        if (upstreamStream && typeof upstreamStream.destroy === 'function') {
          upstreamStream.destroy();
        }
      }
    };
    req.on('close', onClose);
    res.on('close', onClose);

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
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
        if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
      }
      if (!upstream.headers['accept-ranges']) res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Connection', 'keep-alive');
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
  registerProxyRoutes,
  assertSafePublicUrl,
};
