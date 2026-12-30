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
  { code: 'hi', label: 'Hindi', re: /\b(hindi|hin|dual\s*audio|multi\s*audio|bollywood)\b/i },
  { code: 'en', label: 'English', re: /\b(english|eng|dual\s*audio|multi\s*audio)\b/i },
  { code: 'ta', label: 'Tamil', re: /\b(tamil|tam)\b/i },
  { code: 'te', label: 'Telugu', re: /\b(telugu|tel)\b/i },
  { code: 'ml', label: 'Malayalam', re: /\b(malayalam|mal)\b/i },
  { code: 'kn', label: 'Kannada', re: /\b(kannada|kan)\b/i },
  { code: 'bn', label: 'Bengali', re: /\b(bengali|ben|bangla)\b/i },
  { code: 'pa', label: 'Punjabi', re: /\b(punjabi|pun)\b/i },
  { code: 'ja', label: 'Japanese', re: /\b(japanese|jpn|sub|dub)\b/i },
  { code: 'ko', label: 'Korean', re: /\b(korean|kor)\b/i },
];

function detectQuality(rawText) {
  const text = String(rawText || '');
  if (/(2160p|\b4k\b|\buhd\b)/i.test(text)) return '2160p';
  if (/(1080p|\bfhd\b|full\s*hd)/i.test(text)) return '1080p';
  if (/(720p|\bhd\b)/i.test(text)) return '720p';
  if (/(480p|\bsd\b)/i.test(text)) return '480p';
  if (/(360p|240p)/i.test(text)) return '360p';
  return 'unknown';
}

function detectSizeMb(rawText) {
  const text = String(rawText || '');
  const match = text.match(/(\d+(?:\.\d+)?)\s*(gb|mb|gib|mib)/i);
  if (!match) return 0;
  const val = parseFloat(match[1]);
  if (!Number.isFinite(val)) return 0;
  return match[2].toLowerCase().startsWith('g') ? Math.round(val * 1024) : Math.round(val);
}

function formatSize(mb) {
  if (!mb || mb <= 0) return '';
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb} MB`;
}

function detectCam(rawText) {
  return /\b(cam|camrip|hdcam|ts|telesync|hdts|tc|telecine|scr|screener|dvdscr|theater)\b/i.test(
    String(rawText || '')
  );
}

function detectLanguages(rawText) {
  const text = String(rawText || '');
  const found = [];
  for (const l of LANG_PATTERNS) {
    if (l.re.test(text)) found.push(l);
  }
  return found;
}

function enrichStream(item) {
  const combined = [
    item.titleHint,
    item.server,
    item.quality,
    item.tag,
    ...(Array.isArray(item.tags) ? item.tags : []),
  ]
    .filter(Boolean)
    .join(' ');

  const detectedQuality = item.quality
    ? detectQuality(String(item.quality).endsWith('p') ? item.quality : `${item.quality}p`)
    : detectQuality(combined);
  const quality = detectedQuality === 'unknown' ? detectQuality(combined) : detectedQuality;
  const sizeMb = detectSizeMb(combined);
  const isCam = detectCam(combined);
  const langs = detectLanguages(combined);

  return {
    ...item,
    quality,
    qualityRank: QUALITY_RANK[quality] ?? 0,
    sizeMb,
    sizeText: formatSize(sizeMb),
    isCam,
    langCodes: langs.map((l) => l.code),
    langLabels: langs.map((l) => l.label),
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
  const { signProxyUrl } = helpers;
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

  // Sort & prioritize
  const providerOrder = new Map((config.providers || []).map((p, idx) => [p, idx]));
  const preferredLangs = new Set(config.preferredLangs || []);

  streams.sort((a, b) => {
    // Preferred language boost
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

    // Default: quality desc, then size desc, then provider order
    if (a.qualityRank !== b.qualityRank) return b.qualityRank - a.qualityRank;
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

  // Format into Stremio Stream objects
  return streams.map((s) => {
    const qualityLabel = s.quality === 'unknown' ? 'HD' : s.quality.toUpperCase();
    const tagsList = [
      ...(s.tag ? [s.tag] : []),
      ...(Array.isArray(s.tags) ? s.tags : []),
    ]
      .filter(Boolean)
      .slice(0, 4);
    const typeUpper = String(s.type || 'mp4').toUpperCase();
    const langText = s.langLabels.length > 0 ? `🔊 ${s.langLabels.slice(0, 3).join(' / ')}` : '';
    const sizeText = s.sizeText ? `💾 ${s.sizeText}` : '';
    const tagsText = tagsList.length > 0 ? tagsList.join(' · ') : '';

    const vars = {
      provider: s.providerName || s.providerValue || 'Vega',
      quality: qualityLabel,
      server: s.server || 'Direct',
      title: s.titleHint || s.server || 'Stream',
      type: s.type || 'mp4',
      typeUpper,
      size: s.sizeText || '',
      sizeLine: sizeText,
      sizeSep: s.sizeText ? ` · ${s.sizeText}` : '',
      langLine: langText,
      langSep: langText ? ` · ${langText}` : '',
      tags: tagsText,
      tagsLine: tagsText ? `🏷 ${tagsText}` : '',
    };

    const name = applyTemplate(preset.nameTemplate, vars) || `${vars.provider} · ${qualityLabel}`;
    const title = applyTemplate(preset.descTemplate, vars) || vars.server;

    const hasHeaders = s.headers && typeof s.headers === 'object' && Object.keys(s.headers).length > 0;
    let finalUrl = s.link;
    const behaviorHints = {
      notWebReady: Boolean(hasHeaders && !config.useProxy),
    };

    if (config.useProxy && typeof signProxyUrl === 'function') {
      finalUrl = signProxyUrl(s.link, s.headers || {}, s.type || '');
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
