'use strict';

const DEFAULT_PROVIDERS = [
  'vega',
  'drive',
  '4khdhub',
  'hdhub4u',
  'mod',
  'movies4u',
  'autoEmbed',
  'uhd',
  '1cinevood',
  'katmovies',
  'luxMovies',
  'topmovies',
];

const RESOLUTIONS = ['2160p', '1080p', '720p', '480p', '360p'];

const FORMATTER_PRESETS = {
  modern: {
    id: 'modern',
    label: 'Vega Modern',
    description: 'Clean badges with quality, provider & tags',
    nameTemplate: '⚡ {provider} · {quality}',
    descTemplate: '{title}\n{tags}{sizeLine}{langLine}',
  },
  minimal: {
    id: 'minimal',
    label: 'Minimalist',
    description: 'Compact single-line stream cards',
    nameTemplate: '{quality} {provider}',
    descTemplate: '{server} {size}',
  },
  pro: {
    id: 'pro',
    label: 'Media Pro',
    description: 'Detailed specs, codec, audio & source',
    nameTemplate: '💎 {quality} | {provider}',
    descTemplate: '🎬 {title}\n📦 {server} · {typeUpper}{sizeSep}{langSep}\n{tagsLine}',
  },
  raw: {
    id: 'raw',
    label: 'Original',
    description: 'Unformatted raw provider output',
    nameTemplate: '{provider} {quality}',
    descTemplate: '{server} ({type})',
  },
};

const DEFAULT_CONFIG = {
  name: 'Main',
  providers: DEFAULT_PROVIDERS,
  hiddenCatalogs: [],
  enableCatalogs: true,
  qualities: ['2160p', '1080p', '720p', '480p', '360p'],
  includeUnknownQuality: true,
  blockCam: false,
  maxPerResolution: 0, // 0 = unlimited
  minSizeMb: 0,
  maxSizeGb: 0, // 0 = unlimited
  groupBy: 'default', // default | provider | quality
  sortBy: 'quality', // quality | size | provider
  preferredLangs: [], // e.g. ['hi', 'en']
  formatterPreset: 'modern',
  useProxy: false,
  cncverseUrl: '',
  catalogMode: 'providers', // 'providers' (default per-provider rows) | 'unified' (optional TMDB/IMDb style)
  showCncCatalog: true,
};

function sanitizeStringArray(value, maxItems = 100) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((v) => String(v || '').trim()).filter(Boolean))].slice(0, maxItems);
}

function sanitizeCncverseUrl(value) {
  let raw = String(value || '').trim();
  if (!raw) return '';
  raw = raw.replace(/^stremio:\/\//i, 'https://');
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  raw = raw.split('#')[0].split('?')[0].replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+(\/[^\s]*)?$/i.test(raw)) return '';
  return raw.slice(0, 300);
}

function normalizeConfig(input) {
  const src = input && typeof input === 'object' ? input : {};
  const qualities = sanitizeStringArray(src.qualities, 10).filter((q) => RESOLUTIONS.includes(q));
  const providers = sanitizeStringArray(src.providers, 100).filter((p) => /^[a-zA-Z0-9_-]+$/.test(p));
  const hiddenCatalogs = sanitizeStringArray(src.hiddenCatalogs, 150);
  const preferredLangs = sanitizeStringArray(src.preferredLangs, 20).map((l) => l.toLowerCase());
  const formatterPreset = FORMATTER_PRESETS[src.formatterPreset] ? src.formatterPreset : 'modern';
  const groupBy = ['default', 'provider', 'quality'].includes(src.groupBy) ? src.groupBy : 'default';
  const sortBy = ['quality', 'size', 'provider'].includes(src.sortBy) ? src.sortBy : 'quality';
  const catalogMode = ['unified', 'providers'].includes(src.catalogMode) ? src.catalogMode : 'providers';

  return {
    name: String(src.name || 'Main').trim().slice(0, 40) || 'Main',
    providers: providers.length > 0 ? providers : [...DEFAULT_PROVIDERS],
    hiddenCatalogs,
    enableCatalogs: src.enableCatalogs !== false,
    qualities: qualities.length > 0 ? qualities : [...RESOLUTIONS],
    includeUnknownQuality: src.includeUnknownQuality !== false,
    blockCam: Boolean(src.blockCam),
    maxPerResolution: Math.max(0, Math.min(20, parseInt(src.maxPerResolution, 10) || 0)),
    minSizeMb: Math.max(0, Math.min(50000, parseInt(src.minSizeMb, 10) || 0)),
    maxSizeGb: Math.max(0, Math.min(200, parseInt(src.maxSizeGb, 10) || 0)),
    groupBy,
    sortBy,
    preferredLangs,
    formatterPreset,
    useProxy: Boolean(src.useProxy),
    cncverseUrl: sanitizeCncverseUrl(src.cncverseUrl),
    catalogMode,
    showCncCatalog: src.showCncCatalog !== false,
  };
}

// Compact keys so addon URLs stay short for Stremio / Nuvio
function encodeConfig(cfg) {
  const n = normalizeConfig(cfg);
  const compact = {
    n: n.name,
    p: n.providers,
    hc: n.hiddenCatalogs,
    ec: n.enableCatalogs ? 1 : 0,
    q: n.qualities,
    uq: n.includeUnknownQuality ? 1 : 0,
    bc: n.blockCam ? 1 : 0,
    mr: n.maxPerResolution,
    ms: n.minSizeMb,
    xs: n.maxSizeGb,
    gb: n.groupBy,
    sb: n.sortBy,
    pl: n.preferredLangs,
    fp: n.formatterPreset,
    px: n.useProxy ? 1 : 0,
    cm: n.catalogMode,
    sc: n.showCncCatalog ? 1 : 0,
    ...(n.cncverseUrl ? { cv: n.cncverseUrl } : {}),
  };
  return Buffer.from(JSON.stringify(compact), 'utf8').toString('base64url');
}

function decodeConfig(token) {
  if (!token || typeof token !== 'string') {
    return normalizeConfig(DEFAULT_CONFIG);
  }
  try {
    const raw = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (raw && typeof raw === 'object') {
      // Accept either compact keys or full keys
      return normalizeConfig({
        name: raw.n ?? raw.name,
        providers: raw.p ?? raw.providers,
        hiddenCatalogs: raw.hc ?? raw.hiddenCatalogs,
        enableCatalogs: raw.ec !== undefined ? Boolean(raw.ec) : raw.enableCatalogs,
        qualities: raw.q ?? raw.qualities,
        includeUnknownQuality: raw.uq !== undefined ? Boolean(raw.uq) : raw.includeUnknownQuality,
        blockCam: raw.bc !== undefined ? Boolean(raw.bc) : raw.blockCam,
        maxPerResolution: raw.mr ?? raw.maxPerResolution,
        minSizeMb: raw.ms ?? raw.minSizeMb,
        maxSizeGb: raw.xs ?? raw.maxSizeGb,
        groupBy: raw.gb ?? raw.groupBy,
        sortBy: raw.sb ?? raw.sortBy,
        preferredLangs: raw.pl ?? raw.preferredLangs,
        formatterPreset: raw.fp ?? raw.formatterPreset,
        useProxy: raw.px !== undefined ? Boolean(raw.px) : raw.useProxy,
        cncverseUrl: raw.cv ?? raw.cncverseUrl,
        catalogMode: raw.cm ?? raw.catalogMode,
        showCncCatalog: raw.sc !== undefined ? Boolean(raw.sc) : raw.showCncCatalog,
      });
    }
  } catch {
    // Fall back to default configuration on invalid token
  }
  return normalizeConfig(DEFAULT_CONFIG);
}

module.exports = {
  DEFAULT_PROVIDERS,
  RESOLUTIONS,
  FORMATTER_PRESETS,
  DEFAULT_CONFIG,
  normalizeConfig,
  encodeConfig,
  decodeConfig,
  sanitizeCncverseUrl,
};
