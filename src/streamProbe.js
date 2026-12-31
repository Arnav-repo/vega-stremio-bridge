'use strict';

const axios = require('axios');
const NodeCache = require('node-cache');
const { COMMON_HEADERS } = require('./vegaLoader');

const probeCache = new NodeCache({ stdTTL: 60 * 60, checkperiod: 300 }); // 1h cache
const PROBE_TIMEOUT_MS = 2000;
const MAX_PROBED_STREAMS = 18;
const MAX_TOTAL_PROBE_MS = 2500;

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
    // 1. Check response-content-disposition / filename query params (e.g. R2/S3 CF Storage)
    for (const key of ['response-content-disposition', 'filename', 'file', 'title', 'name']) {
      const val = parsed.searchParams.get(key);
      if (!val) continue;
      const fromCd = parseContentDispositionFilename(val);
      if (fromCd) return fromCd;
      if (/\.(mkv|mp4|avi|mov|webm|m4v|ts)$/i.test(val) || /(2160p|1080p|720p|480p|360p|4k)/i.test(val)) {
        return val.trim();
      }
    }
    // 2. Check last pathname segment if it looks like a media filename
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
    // Include pathname + file id param, drop expiring signatures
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
  // Eclipsia scrapers typically supply quality/size directly; skip slow extra CDN probes for them
  if (String(stream.providerValue || '').startsWith('ec_') && (hasQuality || hasSize)) {
    return true;
  }
  return false;
}

async function probeSingleStream(stream) {
  const url = stream && stream.link;
  if (!url || !/^https?:\/\//i.test(url)) return {};

  const urlFilename = extractFilenameFromUrl(url);
  const typeLower = String(stream.type || '').toLowerCase();
  // Skip probing live/HLS playlists (no single Content-Length) or streams with full metadata
  if (
    typeLower.includes('m3u8') ||
    /\.m3u8(\?|$)/i.test(url) ||
    hasSufficientMetadata(stream, urlFilename)
  ) {
    return { filename: urlFilename, sizeBytes: stream.sizeBytes || 0 };
  }

  const cacheKey = getCacheKey(url);
  const cached = probeCache.get(cacheKey);
  if (cached) {
    return {
      filename: cached.filename || urlFilename,
      sizeBytes: cached.sizeBytes || 0,
    };
  }

  const headers = {
    'User-Agent': COMMON_HEADERS['User-Agent'],
    ...(stream.headers && typeof stream.headers === 'object' ? stream.headers : {}),
  };

  let sizeBytes = 0;
  let filename = urlFilename;

  // Attempt 1: fast HEAD request
  try {
    const head = await axios.head(url, {
      headers,
      timeout: PROBE_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: (s) => s >= 200 && s < 400,
    });
    const cl = parseInt(head.headers['content-length'] || '0', 10);
    if (Number.isFinite(cl) && cl > 1024 * 1024) sizeBytes = cl;
    const cdName = parseContentDispositionFilename(head.headers['content-disposition']);
    if (cdName) filename = cdName;
  } catch {
    // Fall through to Range GET probe (needed for R2/S3 signed GET-only URLs like CF Storage)
  }

  // Attempt 2: Range: bytes=0-0 GET if size still missing
  if (!sizeBytes) {
    try {
      const res = await axios.get(url, {
        headers: { ...headers, Range: 'bytes=0-0' },
        responseType: 'stream',
        timeout: PROBE_TIMEOUT_MS,
        maxRedirects: 5,
        validateStatus: (s) => s >= 200 && s < 300,
      });
      if (res.data && typeof res.data.destroy === 'function') res.data.destroy();
      const total = parseContentRangeTotal(res.headers['content-range']);
      if (total > 1024 * 1024) {
        sizeBytes = total;
      } else if (res.status === 200) {
        const cl = parseInt(res.headers['content-length'] || '0', 10);
        if (Number.isFinite(cl) && cl > 1024 * 1024) sizeBytes = cl;
      }
      const cdName = parseContentDispositionFilename(res.headers['content-disposition']);
      if (cdName && !filename) filename = cdName;
    } catch {
      // Non-fatal: still return whatever we extracted from URL
    }
  }

  const info = { filename, sizeBytes };
  probeCache.set(cacheKey, info);
  return info;
}

async function enrichStreamsWithProbe(rawStreams) {
  if (!Array.isArray(rawStreams) || rawStreams.length === 0) return rawStreams;
  const toProbe = rawStreams.slice(0, MAX_PROBED_STREAMS);
  const partialResults = new Array(toProbe.length).fill(null);

  const allProbes = Promise.allSettled(
    toProbe.map((s, idx) =>
      probeSingleStream(s).then((info) => {
        partialResults[idx] = info;
        return info;
      })
    )
  );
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
    };
  });
}

module.exports = {
  extractFilenameFromUrl,
  parseContentDispositionFilename,
  parseContentRangeTotal,
  enrichStreamsWithProbe,
};
