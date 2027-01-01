'use strict';

const axios = require('axios');
const NodeCache = require('node-cache');
const { COMMON_HEADERS } = require('./vegaLoader');
const { IS_TERMUX, RUNTIME_DEFAULTS } = require('./runtimeEnv');

const SPEED_PROBE_ENABLED =
  process.env.SPEED_PROBE === '1'
    ? true
    : process.env.SPEED_PROBE === '0'
      ? false
      : IS_TERMUX;
const SPEED_SAMPLE_BYTES = Math.max(
  128 * 1024,
  Math.min(2 * 1024 * 1024, parseInt(process.env.SPEED_SAMPLE_BYTES || String(512 * 1024), 10) || 512 * 1024)
); // 512 KB real throughput sample (Termux only)
const SPEED_SAMPLE_MS = Math.max(
  800,
  Math.min(4000, parseInt(process.env.SPEED_SAMPLE_MS || '1800', 10) || 1800)
); // cap speed read window per stream
const OK_CACHE_TTL_SEC = SPEED_PROBE_ENABLED ? 60 * 30 : 60 * 60; // 30m on Termux (mobile speed fluctuates), 60m on Cloud

const probeCache = new NodeCache({ stdTTL: OK_CACHE_TTL_SEC, checkperiod: 300 });
const DEAD_CACHE_TTL_SEC = 60 * 10; // 10m cache for dead/blocked so recovered CDNs come back quickly
const PROBE_TIMEOUT_MS = 2200;
const MAX_PROBED_STREAMS = RUNTIME_DEFAULTS.maxProbedStreams;
const PROBE_CONCURRENCY = RUNTIME_DEFAULTS.probeConcurrency;
const MAX_TOTAL_PROBE_MS = RUNTIME_DEFAULTS.maxTotalProbeMs;

function parseContentDispositionFilename(header) {
  if (!header || typeof header !== 'string') return '';
  // RFC 5987: filename*=UTF-8''encoded%20name.mkv
  const utf8Match = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      return utf8Match[1].trim();
    }
  }
  const plainMatch = header.match(/filename\s*=\s*["']?([^"';\r\n]+)["']?/i);
  if (plainMatch) {
    try {
      return decodeURIComponent(plainMatch[1].trim());
    } catch {
      return plainMatch[1].trim();
    }
  }
  return '';
}

function extractFilenameFromUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl);
    for (const key of ['response-content-disposition', 'filename', 'file', 'title', 'name']) {
      const val = parsed.searchParams.get(key);
      if (!val) continue;
      const fromCd = parseContentDispositionFilename(val);
      if (fromCd) return fromCd;
      if (/\.(mkv|mp4|avi|mov|webm|m4v|ts)$/i.test(val) || /(2160p|1080p|720p|480p|360p|4k)/i.test(val)) {
        return val.trim();
      }
    }
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] || '';
    if (last) {
      const decoded = decodeURIComponent(last);
      if (
        /\.(mkv|mp4|avi|mov|webm|m4v|ts)$/i.test(decoded) ||
        /(2160p|1080p|720p|480p|360p|x264|x265|hevc|web-?dl|bluray)/i.test(decoded)
      ) {
        return decoded;
      }
    }
  } catch {
    // Ignore malformed URLs
  }
  return '';
}

function parseContentRangeTotal(contentRange) {
  if (!contentRange || typeof contentRange !== 'string') return 0;
  const m = contentRange.match(/\/\s*(\d+)\s*$/);
  if (!m) return 0;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function getCacheKey(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const id = parsed.searchParams.get('id') || parsed.searchParams.get('file') || '';
    return `${parsed.origin}${parsed.pathname}${id ? `?id=${id}` : ''}`;
  } catch {
    return String(rawUrl);
  }
}

const EXPLICIT_QUALITY_RE = /(?:^|[\s._\-(\[{/])(2160p?|4k|uhd|1080p?|fhd|720p?|480p?|360p?)(?:$|[\s._\-)\]}])/i;
const EXPLICIT_SIZE_RE = /\d+(?:\.\d+)?\s*(?:gb|mb|gib|mib)\b/i;

function hasSufficientMetadata(stream, urlFilename) {
  if (stream.sizeBytes && stream.sizeBytes > 0) return true;
  const metaText = [urlFilename, stream.filename, stream.titleHint, stream.quality, stream.tag]
    .filter(Boolean)
    .join(' ');
  const hasQuality = EXPLICIT_QUALITY_RE.test(metaText);
  const hasSize = EXPLICIT_SIZE_RE.test(metaText);
  if (hasQuality && hasSize) return true;
  if (String(stream.providerValue || '').startsWith('ec_') && (hasQuality || hasSize)) {
    return true;
  }
  return false;
}

function classifyProbeStatus(status, headers, bodySnippet, url, isM3u8) {
  const ct = String((headers && headers['content-type']) || '').toLowerCase();
  const cfMitigated = String((headers && headers['cf-mitigated']) || '').toLowerCase();
  const snippet = String(bodySnippet || '').toLowerCase();
  const urlLower = String(url || '').toLowerCase();

  if (status >= 200 && status < 300) {
    // Reject HTML error pages returned with 200 OK (e.g. Gofile without headers or dead embeds)
    if (ct.includes('text/html') && !isM3u8) {
      return 'blocked';
    }
    return 'ok';
  }
  if (status === 410) return 'dead';
  if (status === 404) {
    if (cfMitigated === 'challenge') return 'blocked';
    return 'dead';
  }
  if (status === 401) {
    if (
      urlLower.includes('r2.cloudflarestorage.com') ||
      ct.includes('application/xml') ||
      snippet.includes('<code') ||
      snippet.includes('unauthorized')
    ) {
      return 'dead';
    }
    return 'blocked';
  }
  if (status === 403) {
    if (cfMitigated === 'challenge') return 'blocked';
    if (/file not found|no such file|has been deleted|does not exist|removed/i.test(snippet)) {
      return 'dead';
    }
    return 'blocked';
  }
  if (status === 426 || status === 429 || status === 451 || status >= 500) {
    return 'blocked';
  }
  return 'unknown';
}

async function readTinySnippet(stream, maxBytes = 512) {
  if (!stream || typeof stream.on !== 'function') return '';
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { stream.destroy(); } catch {}
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, 600);
    stream.on('data', (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= maxBytes) {
        clearTimeout(timer);
        finish();
      }
    });
    stream.on('end', () => { clearTimeout(timer); finish(); });
    stream.on('error', () => { clearTimeout(timer); finish(); });
  });
}

async function measureStreamSpeed(stream, maxBytes = SPEED_SAMPLE_BYTES, maxMs = SPEED_SAMPLE_MS) {
  if (!stream || typeof stream.on !== 'function') return 0;
  return new Promise((resolve) => {
    let bytes = 0;
    let firstByteAt = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { stream.destroy(); } catch {}
      if (!firstByteAt || bytes < 32 * 1024) return resolve(0);
      const elapsedSec = Math.max(0.05, (Date.now() - firstByteAt) / 1000);
      const kbPs = Math.round((bytes / 1024) / elapsedSec);
      resolve(Math.min(kbPs, 50000));
    };
    const timer = setTimeout(finish, maxMs);
    stream.on('data', (chunk) => {
      if (!firstByteAt) firstByteAt = Date.now();
      bytes += chunk.length;
      if (bytes >= maxBytes) {
        clearTimeout(timer);
        finish();
      }
    });
    stream.on('end', () => { clearTimeout(timer); finish(); });
    stream.on('error', () => { clearTimeout(timer); finish(); });
  });
}

async function probeSingleStream(stream) {
  const url = stream && stream.link;
  if (!url || !/^https?:\/\//i.test(url)) return {};

  const urlFilename = extractFilenameFromUrl(url);
  const typeLower = String(stream.type || '').toLowerCase();
  const isM3u8 = typeLower.includes('m3u8') || /\.m3u8(\?|$)/i.test(url);
  const isEclipsia = String(stream.providerValue || '').startsWith('ec_');

  // On Cloud (Render Free), keep Eclipsia ultra-fast by skipping probing when metadata is present.
  // On Termux (SPEED_PROBE_ENABLED), probe Eclipsia too so dead 401/403/500 links are caught!
  if (!SPEED_PROBE_ENABLED && isEclipsia && (isM3u8 || hasSufficientMetadata(stream, urlFilename))) {
    return {
      filename: urlFilename,
      sizeBytes: stream.sizeBytes || 0,
      probeState: 'unknown',
      probeStatus: 0,
      speedKbPs: 0,
    };
  }

  const cacheKey = getCacheKey(url);
  const cached = probeCache.get(cacheKey);
  if (cached) {
    return {
      filename: cached.filename || urlFilename,
      sizeBytes: cached.sizeBytes || stream.sizeBytes || 0,
      probeState: cached.probeState || 'unknown',
      probeStatus: cached.probeStatus || 0,
      speedKbPs: cached.speedKbPs || 0,
    };
  }

  const headers = {
    'User-Agent': COMMON_HEADERS['User-Agent'],
    ...(stream.headers && typeof stream.headers === 'object' ? stream.headers : {}),
  };

  let sizeBytes = stream.sizeBytes || 0;
  let filename = urlFilename;
  let probeState = 'unknown';
  let probeStatus = 0;
  let speedKbPs = 0;

  // Attempt 1: fast HEAD for non-HLS when metadata is missing (skip on speed-probe mode so GET measures both)
  if (!SPEED_PROBE_ENABLED && !isM3u8 && !hasSufficientMetadata(stream, urlFilename)) {
    try {
      const head = await axios.head(url, {
        headers,
        timeout: PROBE_TIMEOUT_MS,
        maxRedirects: 5,
        validateStatus: () => true,
      });
      probeStatus = head.status;
      if (head.status >= 200 && head.status < 300) {
        const cl = parseInt(head.headers['content-length'] || '0', 10);
        if (Number.isFinite(cl) && cl > 1024 * 1024) sizeBytes = cl;
        const cdName = parseContentDispositionFilename(head.headers['content-disposition']);
        if (cdName) filename = cdName;
        probeState = classifyProbeStatus(head.status, head.headers, '', url, false);
      } else if (head.status === 401 || head.status === 404 || head.status === 410 || head.status === 426 || head.status === 429) {
        probeState = classifyProbeStatus(head.status, head.headers, '', url, false);
      }
    } catch {
      // Fall through to Range GET probe
    }
  }

  // Attempt 2: Range GET (512 B on Cloud, 256 KB speed sample on Termux for non-HLS)
  const shouldMeasureSpeed = SPEED_PROBE_ENABLED && !isM3u8;
  const rangeEnd = shouldMeasureSpeed ? SPEED_SAMPLE_BYTES - 1 : 511;
  if (probeState === 'unknown' || (!sizeBytes && !isM3u8 && probeState === 'ok')) {
    try {
      const res = await axios.get(url, {
        headers: { ...headers, Range: `bytes=0-${rangeEnd}` },
        responseType: 'stream',
        timeout: PROBE_TIMEOUT_MS,
        maxRedirects: 5,
        validateStatus: () => true,
      });
      probeStatus = res.status;

      let snippet = '';
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        snippet = await readTinySnippet(res.data, 512);
      }

      if (res.status >= 200 && res.status < 300 && !isM3u8) {
        const total = parseContentRangeTotal(res.headers['content-range']);
        if (total > 1024 * 1024) {
          sizeBytes = total;
        } else if (res.status === 200) {
          const cl = parseInt(res.headers['content-length'] || '0', 10);
          if (Number.isFinite(cl) && cl > 1024 * 1024) sizeBytes = cl;
        }
        const cdName = parseContentDispositionFilename(res.headers['content-disposition']);
        if (cdName && !filename) filename = cdName;
      }

      probeState = classifyProbeStatus(res.status, res.headers, snippet, url, isM3u8);

      if (shouldMeasureSpeed && probeState === 'ok') {
        speedKbPs = await measureStreamSpeed(res.data);
      } else if (res.data && typeof res.data.destroy === 'function') {
        res.data.destroy();
      }
    } catch {
      // Non-fatal: leave as 'unknown' so we never falsely drop working streams on timeouts
    }
  }

  const info = { filename, sizeBytes, probeState, probeStatus, speedKbPs };
  const ttl = probeState === 'ok' ? OK_CACHE_TTL_SEC : DEAD_CACHE_TTL_SEC;
  if (probeState !== 'unknown') {
    probeCache.set(cacheKey, info, ttl);
  }
  return info;
}

async function runPool(items, limit, worker) {
  let nextIdx = 0;
  const count = Math.min(limit, items.length);
  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

async function enrichStreamsWithProbe(rawStreams) {
  if (!Array.isArray(rawStreams) || rawStreams.length === 0) return rawStreams;
  const toProbe = rawStreams.slice(0, MAX_PROBED_STREAMS);
  const partialResults = new Array(toProbe.length).fill(null);

  const allProbes = runPool(toProbe, PROBE_CONCURRENCY, async (s, idx) => {
    try {
      partialResults[idx] = await probeSingleStream(s);
    } catch {
      partialResults[idx] = null;
    }
  });

  let timerId = null;
  await Promise.race([
    allProbes,
    new Promise((resolve) => {
      timerId = setTimeout(resolve, MAX_TOTAL_PROBE_MS);
    }),
  ]);
  if (timerId) clearTimeout(timerId);

  return rawStreams.map((s, idx) => {
    const urlFilename = extractFilenameFromUrl(s && s.link);
    const probed = idx < partialResults.length ? partialResults[idx] : null;
    return {
      ...s,
      filename: (probed && probed.filename) || s.filename || urlFilename || '',
      sizeBytes: (probed && probed.sizeBytes) || s.sizeBytes || 0,
      probeState: (probed && probed.probeState) || s.probeState || 'unknown',
      probeStatus: (probed && probed.probeStatus) || s.probeStatus || 0,
      speedKbPs: (probed && probed.speedKbPs) || s.speedKbPs || 0,
    };
  });
}

module.exports = {
  extractFilenameFromUrl,
  parseContentDispositionFilename,
  parseContentRangeTotal,
  classifyProbeStatus,
  enrichStreamsWithProbe,
};
