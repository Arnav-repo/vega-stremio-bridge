'use strict';

const { FORMATTER_PRESETS } = require('./config');

const QUALITY_RANK = {
  '2160p': 5,
  '1080p': 4,
  '720p': 3,
  '480p': 2,
  '360p': 1,
  unknown: 0,
};

const LANG_PATTERNS = [
  { code: 'hi', label: 'Hindi', re: /(?:^|[\s._\-(\[{/])(hindi|hin|dual[\s._-]*audio|multi[\s._-]*audio|bollywood)(?:$|[\s._\-)\]}])/i },
  { code: 'en', label: 'English', re: /(?:^|[\s._\-(\[{/])(english|eng|dual[\s._-]*audio|multi[\s._-]*audio)(?:$|[\s._\-)\]}])/i },
  { code: 'ta', label: 'Tamil', re: /(?:^|[\s._\-(\[{/])(tamil|tam)(?:$|[\s._\-)\]}])/i },
  { code: 'te', label: 'Telugu', re: /(?:^|[\s._\-(\[{/])(telugu|tel)(?:$|[\s._\-)\]}])/i },
  { code: 'ml', label: 'Malayalam', re: /(?:^|[\s._\-(\[{/])(malayalam|mal)(?:$|[\s._\-)\]}])/i },
  { code: 'kn', label: 'Kannada', re: /(?:^|[\s._\-(\[{/])(kannada|kan)(?:$|[\s._\-)\]}])/i },
  { code: 'bn', label: 'Bengali', re: /(?:^|[\s._\-(\[{/])(bengali|ben|bangla)(?:$|[\s._\-)\]}])/i },
  { code: 'pa', label: 'Punjabi', re: /(?:^|[\s._\-(\[{/])(punjabi|pun)(?:$|[\s._\-)\]}])/i },
  { code: 'ja', label: 'Japanese', re: /(?:^|[\s._\-(\[{/])(japanese|jpn|jap)(?:$|[\s._\-)\]}])/i },
  { code: 'ko', label: 'Korean', re: /(?:^|[\s._\-(\[{/])(korean|kor)(?:$|[\s._\-)\]}])/i },
];

const TECH_TAG_PATTERNS = [
  { label: 'HEVC', re: /(?:^|[\s._\-(\[{])(hevc|x265|h\.?265)(?:$|[\s._\-)\]}])/i },
  { label: 'x264', re: /(?:^|[\s._\-(\[{])(x264|h\.?264|avc)(?:$|[\s._\-)\]}])/i },
  { label: 'AV1', re: /(?:^|[\s._\-(\[{])av1(?:$|[\s._\-)\]}])/i },
  { label: '10bit', re: /(?:^|[\s._\-(\[{])10[\s._-]*bit(?:$|[\s._\-)\]}])/i },
  { label: 'HDR', re: /(?:^|[\s._\-(\[{])(hdr10\+?|hdr)(?:$|[\s._\-)\]}])/i },
  { label: 'DV', re: /(?:^|[\s._\-(\[{])(dolby[\s._-]*vision|dovi|dv)(?:$|[\s._\-)\]}])/i },
  { label: 'WEB-DL', re: /(?:^|[\s._\-(\[{])(web[\s._-]*dl|webrip)(?:$|[\s._\-)\]}])/i },
  { label: 'BluRay', re: /(?:^|[\s._\-(\[{])(blu[\s._-]*ray|bdrip|brrip)(?:$|[\s._\-)\]}])/i },
  { label: 'DDP5.1', re: /(?:^|[\s._\-(\[{])(ddp\s*5\.1|dd\+?\s*5\.1|eac3)(?:$|[\s._\-)\]}])/i },
  { label: 'Atmos', re: /(?:^|[\s._\-(\[{])atmos(?:$|[\s._\-)\]}])/i },
  { label: 'ESub', re: /(?:^|[\s._\-(\[{])(esub|esubs|msub|msubs)(?:$|[\s._\-)\]}])/i },
];

function detectQuality(rawText, options = {}) {
  const text = String(rawText || '');
  if (/(?:^|[\s._\-(\[{/])(2160p?|4k|uhd)(?:$|[\s._\-)\]}])/i.test(text)) return '2160p';
  if (/(?:^|[\s._\-(\[{/])(1080p?|fhd|full[\s._-]*hd)(?:$|[\s._\-)\]}])/i.test(text)) return '1080p';
  if (/(?:^|[\s._\-(\[{/])(720p?)(?:$|[\s._\-)\]}])/i.test(text)) return '720p';
  if (/(?:^|[\s._\-(\[{/])(480p?|sd)(?:$|[\s._\-)\]}])/i.test(text)) return '480p';
  if (/(?:^|[\s._\-(\[{/])(360p?|240p?)(?:$|[\s._\-)\]}])/i.test(text)) return '360p';
  if (!options.strict && /(?:^|[\s._\-(\[{/])hd(?:$|[\s._\-)\]}])/i.test(text)) return '720p';
  return 'unknown';
}

function detectSizeMb(rawText) {
  const text = String(rawText || '');
  const match = text.match(/(\d+(?:\.\d+)?)\s*(gb|mb|gib|mib)/i);
  if (!match) return 0;
  const val = parseFloat(match[1]);
  if (!Number.isFinite(val)) return 0;
  return match[2].toLowerCase().startsWith('g') ? val * 1024 : val;
}

function formatSize(mb) {
  if (!mb || mb <= 0) return '';
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 100) return `${Math.round(mb)} MB`;
  return `${mb.toFixed(1)} MB`;
}

function detectCam(rawText) {
  return /(?:^|[\s._\-(\[{])(cam|camrip|hdcam|ts|telesync|hdts|tc|telecine|scr|screener|dvdscr|theater)(?:$|[\s._\-)\]}])/i.test(
    String(rawText || '')
  );
}

function detectLanguages(rawText) {
  const text = String(rawText || '');
  const found = [];
  const seen = new Set();
  for (const l of LANG_PATTERNS) {
    if (!seen.has(l.code) && l.re.test(text)) {
      seen.add(l.code);
      found.push(l);
    }
  }
  return found;
}

function detectTechTags(rawText) {
  const text = String(rawText || '');
  const out = [];
  for (const t of TECH_TAG_PATTERNS) {
    if (t.re.test(text)) out.push(t.label);
  }
  return out;
}

function cleanDisplayTitle(rawTitle, filename) {
  if (filename) {
    const cleaned = String(filename)
      .replace(/\.(mkv|mp4|avi|mov|webm|m4v|ts)$/i, '')
      .replace(/[._]+/g, ' ')
      .replace(/\s*-\s*(VegaMoviez|Vegamovies|MoviesDrive|HDHub4u|MoviesMod|UHDMovies|KatMovieHD|4kHDHub|MultiMovies|Cinewood|TopMovies|RogMovies).*$/i, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (cleaned.length >= 6) return cleaned;
  }
  return String(rawTitle || '').trim();
}

function enrichStream(item) {
  const filename = item.filename || '';
  const combined = [
    filename,
    item.titleHint,
    item.quality,
    item.tag,
    ...(Array.isArray(item.tags) ? item.tags : []),
    item.server,
  ]
    .filter(Boolean)
    .join(' ');

  // Prefer explicit resolution from real CDN filename first (some provider pages swap entry labels)
  let quality = 'unknown';
  if (filename) quality = detectQuality(filename, { strict: true });
  if (quality === 'unknown' && item.quality) quality = detectQuality(String(item.quality));
  if (quality === 'unknown' && item.titleHint) quality = detectQuality(item.titleHint);
  if (quality === 'unknown') quality = detectQuality(combined);

  // Prefer exact byte size from HTTP HEAD / Range probe over regex estimate
  const probedMb = item.sizeBytes && item.sizeBytes > 0 ? item.sizeBytes / (1024 * 1024) : 0;
  const sizeMb = probedMb > 0 ? probedMb : detectSizeMb(combined);

  const isCam = detectCam(combined);
  const langs = detectLanguages(combined);
  const techTags = detectTechTags(combined);
  const displayTitle = cleanDisplayTitle(item.titleHint || item.server || 'Stream', filename);

  return {
    ...item,
    quality,
    qualityRank: QUALITY_RANK[quality] ?? 0,
    sizeMb,
    sizeText: formatSize(sizeMb),
    isCam,
    langCodes: langs.map((l) => l.code),
    langLabels: langs.map((l) => l.label),
    techTags,
    displayTitle,
  };
}

function applyTemplate(tpl, vars) {
  return tpl
    .replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => (vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''))
    .split('\n')
    .map((line) => line.replace(/\s{2,}/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function filterAndFormatStreams(rawStreams, config, helpers = {}) {
  const { signProxyUrl, signTurboUrl } = helpers;
  const preset = FORMATTER_PRESETS[config.formatterPreset] || FORMATTER_PRESETS.modern;

  // Deduplicate by exact link
  const seen = new Set();
  let streams = [];
  for (const s of rawStreams) {
    if (!s || !s.link || typeof s.link !== 'string') continue;
    if (!/^https?:\/\//i.test(s.link)) continue;
    const key = s.link.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    streams.push(enrichStream(s));
  }

  // Resolution filter
  const allowedQ = new Set(config.qualities || []);
  streams = streams.filter((s) => {
    if (s.quality === 'unknown') return config.includeUnknownQuality !== false;
    return allowedQ.has(s.quality);
  });

  // Block CAM
  if (config.blockCam) {
    streams = streams.filter((s) => !s.isCam);
  }

  // Size filters (only filter when size was actually detected)
  if (config.minSizeMb > 0) {
    streams = streams.filter((s) => s.sizeMb === 0 || s.sizeMb >= config.minSizeMb);
  }
  if (config.maxSizeGb > 0) {
    const maxMb = config.maxSizeGb * 1024;
    streams = streams.filter((s) => s.sizeMb === 0 || s.sizeMb <= maxMb);
  }

  // Drop confirmed-dead streams (404/410/expired R2 401/Drive "File not found"),
  // with safety net so we never blank out the entire list if everything failed probing.
  const nonDead = streams.filter((s) => s.probeState !== 'dead');
  if (nonDead.length > 0) {
    streams = nonDead;
  }

  // Sort & prioritize: verified fast (ok) -> verified slow for its quality -> unknown -> blocked (403/426/429/5xx)
  const PROBE_RANK = { ok: 0, unknown: 1, blocked: 2, dead: 3 };
  const getSlowSpeedThresholdKbPs = (quality) => {
    switch (quality) {
      case '2160p': return 2500; // ~2.5 MB/s (20 Mbps) minimum for 4K
      case '1080p': return 1000; // ~1.0 MB/s (8 Mbps) minimum for smooth 1080p
      case '720p': return 550;   // ~550 KB/s (4.4 Mbps)
      default: return 350;       // 480p / 360p / unknown
    }
  };
  const getTier = (s) => {
    const base = PROBE_RANK[s.probeState] ?? 1;
    if (base === 0 && s.speedKbPs > 0 && s.speedKbPs < getSlowSpeedThresholdKbPs(s.quality)) return 0.5;
    return base;
  };
  const providerOrder = new Map((config.providers || []).map((p, idx) => [p, idx]));
  const preferredLangs = new Set(config.preferredLangs || []);

  streams.sort((a, b) => {
    const ra = getTier(a);
    const rb = getTier(b);
    if (ra !== rb) return ra - rb;

    if (preferredLangs.size > 0) {
      const aPref = a.langCodes.some((c) => preferredLangs.has(c)) ? 1 : 0;
      const bPref = b.langCodes.some((c) => preferredLangs.has(c)) ? 1 : 0;
      if (aPref !== bPref) return bPref - aPref;
    }

    if (config.groupBy === 'provider') {
      const pa = providerOrder.has(a.providerValue) ? providerOrder.get(a.providerValue) : 999;
      const pb = providerOrder.has(b.providerValue) ? providerOrder.get(b.providerValue) : 999;
      if (pa !== pb) return pa - pb;
    }

    if (config.sortBy === 'speed') {
      const sa = Number(a.speedKbPs) || 0;
      const sb = Number(b.speedKbPs) || 0;
      if (sa !== sb) return sb - sa;
      if (a.qualityRank !== b.qualityRank) return b.qualityRank - a.qualityRank;
      return b.sizeMb - a.sizeMb;
    }

    if (config.sortBy === 'size') {
      if (a.sizeMb !== b.sizeMb) return b.sizeMb - a.sizeMb;
      return b.qualityRank - a.qualityRank;
    }

    if (config.sortBy === 'provider') {
      const pa = providerOrder.has(a.providerValue) ? providerOrder.get(a.providerValue) : 999;
      const pb = providerOrder.has(b.providerValue) ? providerOrder.get(b.providerValue) : 999;
      if (pa !== pb) return pa - pb;
      return b.qualityRank - a.qualityRank;
    }

    if (a.qualityRank !== b.qualityRank) return b.qualityRank - a.qualityRank;
    // Within same quality, prefer faster measured throughput before larger file size
    const sa = Number(a.speedKbPs) || 0;
    const sb = Number(b.speedKbPs) || 0;
    if (sa !== sb && Math.abs(sa - sb) >= 300) return sb - sa;
    if (a.sizeMb !== b.sizeMb) return b.sizeMb - a.sizeMb;
    const pa = providerOrder.has(a.providerValue) ? providerOrder.get(a.providerValue) : 999;
    const pb = providerOrder.has(b.providerValue) ? providerOrder.get(b.providerValue) : 999;
    return pa - pb;
  });

  // Max per resolution
  if (config.maxPerResolution > 0) {
    const counts = new Map();
    streams = streams.filter((s) => {
      const c = counts.get(s.quality) || 0;
      if (c >= config.maxPerResolution) return false;
      counts.set(s.quality, c + 1);
      return true;
    });
  }

  const formatSpeed = (kbPs, quality) => {
    const n = Number(kbPs) || 0;
    if (n <= 0) return '';
    const icon = n < getSlowSpeedThresholdKbPs(quality) ? '🐢' : '⚡';
    if (n >= 1024) return `${icon} ${(n / 1024).toFixed(1)} MB/s`;
    return `${icon} ${Math.round(n)} KB/s`;
  };

  // Format into Stremio Stream objects
  return streams.map((s) => {
    const qualityLabel = s.quality === 'unknown' ? 'HD' : s.quality.toUpperCase();
    const qualityShort = s.quality === 'unknown' ? 'HD' : s.quality.toLowerCase();
    const statusTag =
      s.probeState === 'blocked'
        ? (s.probeStatus ? `⚠️ HTTP ${s.probeStatus}` : '⚠️ May be blocked')
        : s.probeState === 'dead'
          ? '⚠️ Dead'
          : '';
    const speedTag = s.probeState === 'ok' ? formatSpeed(s.speedKbPs, s.quality) : '';

    // Exact bitrate-style speed (~5.5 Mbps) when Termux probe measured throughput
    const speedMbps = (() => {
      if (s.probeState !== 'ok') return '';
      const kb = Number(s.speedKbPs) || 0;
      if (kb <= 0) return '';
      const mbps = (kb * 8) / 1024;
      const prefix = kb < getSlowSpeedThresholdKbPs(s.quality) ? '🐢 ' : '';
      return `${prefix}~${mbps >= 10 ? mbps.toFixed(0) : mbps.toFixed(1)} Mbps`;
    })();

    const rawSpecSource = [
      s.filename,
      s.titleHint,
      s.quality,
      s.tag,
      ...(Array.isArray(s.tags) ? s.tags : []),
      s.server,
    ]
      .filter(Boolean)
      .join(' ');

    const detectContainer = () => {
      const fn = String(s.filename || '');
      const linkPath = String(s.link || '').split(/[?#]/)[0];
      const extMatch = (fn || linkPath).match(/\.(mkv|mp4|webm|avi|mov|m4v|ts|m3u8)$/i);
      if (extMatch) {
        const ext = extMatch[1].toUpperCase();
        return ext === 'M3U8' ? 'HLS' : ext;
      }
      const t = String(s.type || '').toLowerCase();
      if (t.includes('m3u8') || t.includes('hls')) return 'HLS';
      if (t === 'mkv' || t === 'mp4' || t === 'webm' || t === 'avi') return t.toUpperCase();
      return '';
    };

    const detectSourceType = () => {
      if (/(?:^|[\s._\-(\[{])(blu[\s._-]*ray|bdrip|brrip)(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return 'BluRay';
      if (/(?:^|[\s._\-(\[{])web[\s._-]*dl(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return 'WEB-DL';
      if (/(?:^|[\s._\-(\[{])webrip(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return 'WEBRip';
      if (/(?:^|[\s._\-(\[{])hdrip(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return 'HDRip';
      if (/(?:^|[\s._\-(\[{])dvdrip(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return 'DVDRip';
      if (/(?:^|[\s._\-(\[{])hdtv(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return 'HDTV';
      if (s.isCam) return 'CAM';
      return '';
    };

    const detectBitDepth = () => {
      if (/(?:^|[\s._\-(\[{])10[\s._-]*bit(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return '10Bit';
      if (/(?:^|[\s._\-(\[{])8[\s._-]*bit(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return '8Bit';
      return '';
    };

    const detectCodec = () => {
      if (/(?:^|[\s._\-(\[{])(hevc|x265|h\.?265)(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return 'HEVC';
      if (/(?:^|[\s._\-(\[{])av1(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return 'AV1';
      if (/(?:^|[\s._\-(\[{])(x264|h\.?264|avc)(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) return 'x264';
      return '';
    };

    const detectHdr = () => {
      const out = [];
      if (/(?:^|[\s._\-(\[{])(dolby[\s._-]*vision|dovi|dv)(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('DV');
      if (/(?:^|[\s._\-(\[{])hdr10\+(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('HDR10+');
      else if (/(?:^|[\s._\-(\[{])(hdr10|hdr)(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('HDR');
      return out;
    };

    const detectAudio = () => {
      const out = [];
      if (/(?:^|[\s._\-(\[{])atmos(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('Atmos');
      if (/(?:^|[\s._\-(\[{])(ddp|dd\+|e[\s._-]?ac3)[\s._-]*7\.1(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('DDP 7.1');
      else if (/(?:^|[\s._\-(\[{])(ddp|dd\+|e[\s._-]?ac3)[\s._-]*5\.1(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('DDP 5.1');
      else if (/(?:^|[\s._\-(\[{])(ddp|dd\+|e[\s._-]?ac3)[\s._-]*2\.0(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('DDP 2.0');
      else if (/(?:^|[\s._\-(\[{])(ddp|dd\+|e[\s._-]?ac3)(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('DDP');
      else if (/(?:^|[\s._\-(\[{])dd[\s._-]*5\.1(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('DD 5.1');
      else if (/(?:^|[\s._\-(\[{])dd[\s._-]*2\.0(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('DD 2.0');
      else if (/(?:^|[\s._\-(\[{])dts(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('DTS');
      else if (/(?:^|[\s._\-(\[{])flac(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('FLAC');
      else if (/(?:^|[\s._\-(\[{])aac(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('AAC');
      else if (/(?:^|[\s._\-(\[{])7\.1(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('7.1');
      else if (/(?:^|[\s._\-(\[{])5\.1(?:$|[\s._\-)\]}])/i.test(rawSpecSource)) out.push('5.1');
      return out;
    };

    const specParts = [
      ...(statusTag ? [statusTag] : []),
      qualityShort,
      detectContainer(),
      detectSourceType(),
      detectBitDepth(),
      detectCodec(),
      ...detectHdr(),
      ...detectAudio(),
      speedMbps,
    ]
      .filter(Boolean)
      .filter((v, i, arr) => arr.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === i);

    const tagsList = [
      ...(statusTag ? [statusTag] : []),
      ...(speedTag ? [speedTag] : []),
      ...(s.tag ? [s.tag] : []),
      ...(Array.isArray(s.tags) ? s.tags : []),
      ...s.techTags,
    ]
      .filter(Boolean)
      .filter((v, i, arr) => arr.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === i)
      .slice(0, 5);

    const typeUpper = String(s.type || 'mp4').toUpperCase();
    const langText = s.langLabels.length > 0 ? `🔊 ${s.langLabels.slice(0, 3).join(' • ')}` : '';
    const sizeText = s.sizeText ? `💾 ${s.sizeText}` : '';
    const tagsText = tagsList.length > 0 ? tagsList.join(' · ') : '';

    const providerLabel = s.providerName || s.providerValue || 'Vega';
    const rawServer = String(s.server || '').trim();
    const serverShort = rawServer
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
    const showServer =
      serverShort &&
      serverShort.toLowerCase() !== 'direct' &&
      serverShort.toLowerCase() !== providerLabel.toLowerCase() &&
      serverShort.toLowerCase() !== String(s.providerValue || '').toLowerCase();
    const sourceTag = showServer ? `${providerLabel} • ${serverShort}` : providerLabel;
    const sourceLine = `🛰 Source: ${sourceTag}`;
    const specsLine = specParts.length > 0 ? `🎞 ${specParts.join(' • ')}` : '';

    const cleanCardTitle = (() => {
      const base = String(s.displayTitle || s.titleHint || s.server || 'Stream').trim();
      const stripped = base
        .replace(/\b(2160p|1080p|720p|480p|360p|4k|uhd|fhd|hdrip|web[\s._-]*dl|webrip|blu[\s._-]*ray|bdrip|brrip|dvdrip|hdtv|hevc|x265|h[\s._-]?265|x264|h[\s._-]?264|avc|av1|10[\s._-]?bit|8[\s._-]?bit|hdr10\+?|hdr|dolby[\s._-]*vision|dovi|dv|atmos|ddp(?:\s*[257]\s*[.\s]\s*[01])?|dd\+(?:\s*[257]\s*[.\s]\s*[01])?|e[\s._-]?ac3|dd\s*[257]\s*[.\s]\s*[01]|dts|flac|aac|esubs?|msubs?|dual[\s._-]*audio|multi[\s._-]*audio|hindi|english|tamil|telugu|malayalam|kannada|bengali|punjabi)\b.*$/i, '')
        .replace(/[\s._\-()\[\]]+$/, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      return stripped.length >= 3 ? stripped : base;
    })();

    const vars = {
      provider: providerLabel,
      quality: qualityLabel,
      qualityShort,
      server: s.server || 'Direct',
      serverShort: showServer ? serverShort : '',
      sourceTag,
      sourceLine,
      specsLine,
      title: s.displayTitle || s.titleHint || s.server || 'Stream',
      cleanTitle: cleanCardTitle,
      type: s.type || 'mp4',
      typeUpper,
      size: s.sizeText || '',
      sizeLine: sizeText,
      sizeSep: s.sizeText ? ` · 💾 ${s.sizeText}` : '',
      langLine: langText,
      langSep: langText ? ` · ${langText}` : '',
      tags: tagsText,
      tagsLine: tagsText ? `🏷 ${tagsText}` : '',
    };

    const name = applyTemplate(preset.nameTemplate, vars) || `${vars.provider} · ${qualityLabel}`;
    const title = applyTemplate(preset.descTemplate, vars) || vars.server;

    const hasHeaders = s.headers && typeof s.headers === 'object' && Object.keys(s.headers).length > 0;
    const isHls = String(s.type || '').toLowerCase().includes('m3u8') || /\.m3u8(\?|$)/i.test(s.link);
    let finalUrl = s.link;
    const behaviorHints = {
      notWebReady: Boolean(hasHeaders && !config.useProxy),
    };
    if (s.filename) behaviorHints.filename = s.filename;
    if (s.sizeBytes && s.sizeBytes > 0) behaviorHints.videoSize = s.sizeBytes;

    if (config.useProxy && typeof signProxyUrl === 'function') {
      finalUrl = signProxyUrl(s.link, s.headers || {}, s.type || '');
      behaviorHints.notWebReady = false;
    } else if (config.turboBoost && !isHls && typeof signTurboUrl === 'function') {
      finalUrl = signTurboUrl(s.link, s.headers || {}, s.type || '');
      behaviorHints.notWebReady = false;
    } else if (hasHeaders) {
      behaviorHints.proxyHeaders = {
        request: s.headers,
      };
    }

    const out = {
      name,
      title,
      url: finalUrl,
      behaviorHints,
    };

    if (Array.isArray(s.subtitles) && s.subtitles.length > 0) {
      out.subtitles = s.subtitles
        .filter((sub) => sub && sub.uri)
        .map((sub, i) => ({
          id: `${s.providerValue || 'vega'}-sub-${i}`,
          url: sub.uri,
          lang: sub.language || sub.title || 'eng',
        }));
    }

    return out;
  });
}

module.exports = {
  detectQuality,
  detectSizeMb,
  formatSize,
  filterAndFormatStreams,
};
