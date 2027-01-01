'use strict';

const NodeCache = require('node-cache');
const axios = require('axios');
const { filterAndFormatStreams } = require('./formatter');
const { createSignedProxyUrl, createSignedTurboUrl } = require('./proxy');
const { enrichStreamsWithProbe } = require('./streamProbe');
const { RUNTIME_DEFAULTS } = require('./runtimeEnv');

const metaCache = new NodeCache({ stdTTL: 60 * 30, checkperiod: 120 }); // 30m
const catalogCache = new NodeCache({ stdTTL: 60 * 10, checkperiod: 120 }); // 10m
const cinemetaCache = new NodeCache({ stdTTL: 60 * 60 * 24, checkperiod: 600 }); // 24h
const streamCache = new NodeCache({ stdTTL: 60 * 30, checkperiod: 120 }); // 30m
const emptyStreamCache = new NodeCache({ stdTTL: 60 * 2, checkperiod: 60 }); // 2m negative cache for clean empty results
const inFlightProviderTasks = new Map(); // cacheKey -> Promise<{ pv, list, ok }>

const ECLIPSIA_CONCURRENCY = Math.max(
  1,
  Math.min(16, parseInt(process.env.ECLIPSIA_CONCURRENCY || String(RUNTIME_DEFAULTS.eclipsiaConcurrency), 10) || RUNTIME_DEFAULTS.eclipsiaConcurrency)
);
const VEGA_CONCURRENCY = Math.max(
  1,
  Math.min(12, parseInt(process.env.VEGA_CONCURRENCY || String(RUNTIME_DEFAULTS.vegaConcurrency), 10) || RUNTIME_DEFAULTS.vegaConcurrency)
);
const VEGA_LINK_CONCURRENCY = Math.max(
  1,
  Math.min(10, parseInt(process.env.VEGA_LINK_CONCURRENCY || String(RUNTIME_DEFAULTS.vegaLinkConcurrency), 10) || RUNTIME_DEFAULTS.vegaLinkConcurrency)
);

async function runWithConcurrency(items, limit, worker) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const count = Math.min(limit, items.length);
  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) break;
      try {
        results[idx] = { status: 'fulfilled', value: await worker(items[idx], idx) };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

function encodeLinkId(providerValue, link, extraSuffix = '') {
  const b64 = Buffer.from(String(link || ''), 'utf8').toString('base64url');
  return extraSuffix
    ? `vega:${providerValue}:${b64}:${extraSuffix}`
    : `vega:${providerValue}:${b64}`;
}

function decodeLinkId(id) {
  const parts = String(id || '').split(':');
  if (parts[0] !== 'vega' || parts.length < 3) return null;
  try {
    return {
      providerValue: parts[1],
      link: Buffer.from(parts[2], 'base64url').toString('utf8'),
      extra: parts.slice(3).join(':'),
    };
  } catch {
    return null;
  }
}

function parseExtraString(extraStr) {
  const extra = {};
  if (!extraStr) return extra;
  const clean = extraStr.replace(/\.json$/i, '');
  for (const part of clean.split('&')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = decodeURIComponent(part.slice(0, eq));
    const v = decodeURIComponent(part.slice(eq + 1));
    extra[k] = v;
  }
  return extra;
}

function normalizeTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/download|full movie|hindi dubbed|dual audio|web-dl|bluray|hdrip|4k|1080p|720p|480p|\b(season\s*\d+|s\d+e\d+|s\d+)\b/gi, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function postCoversSeason(title, seasonNum) {
  if (!seasonNum) return false;
  const s = Number(seasonNum);
  const text = String(title || '');
  // Range like "Season 1 - 3" or "Season 1 – 5" or "S1-S3"
  const rangeMatch = text.match(/(?:season\s*|s)0*(\d+)\s*[-–to]+\s*(?:season\s*|s)?0*(\d+)/i);
  if (rangeMatch) {
    const lo = parseInt(rangeMatch[1], 10);
    const hi = parseInt(rangeMatch[2], 10);
    if (s >= lo && s <= hi) return true;
  }
  return matchesSeason(text, s);
}

function scoreTitleMatch(postTitle, targetTitle, targetYear, opts = {}) {
  const rawPost = String(postTitle || '');
  const rawTarget = String(targetTitle || '');
  const pNorm = normalizeTitle(rawPost);
  const tNorm = normalizeTitle(rawTarget);
  if (!pNorm || !tNorm) return 0;

  let score = 0;

  if (opts.targetImdbId && opts.postImdbId) {
    if (opts.postImdbId.toLowerCase() === opts.targetImdbId.toLowerCase()) score += 500;
    else score -= 500;
  }

  if (pNorm === tNorm) score += 100;
  else if (pNorm.includes(tNorm)) score += 60;
  else if (tNorm.includes(pNorm) && pNorm.length >= 4) score += 45;

  const tWords = tNorm.split(' ').filter((w) => w.length > 1);
  if (tWords.length > 0) {
    const pSet = new Set(pNorm.split(' '));
    let matched = 0;
    for (const w of tWords) if (pSet.has(w)) matched += 1;
    score += Math.round((matched / tWords.length) * 50);
  }

  if (targetYear) {
    const yStr = String(targetYear).slice(0, 4);
    if (rawPost.includes(yStr)) score += 20;
  }

  // Penalize making-of / documentary / spinoff subtitles when not in target title
  const tLower = rawTarget.toLowerCase();
  const pLower = rawPost.toLowerCase();
  if (/(?:making of|documentary|behind the scenes)/i.test(pLower) && !/(?:making of|documentary)/i.test(tLower)) {
    score -= 45;
  }
  const colonIdx = pLower.indexOf(':');
  if (colonIdx > 0 && !tLower.includes(':')) {
    const beforeColon = normalizeTitle(rawPost.slice(0, colonIdx));
    const afterColon = rawPost.slice(colonIdx + 1).trim();
    if (beforeColon === tNorm && !/^(?:season\s*\d+|s\d+|vol|volume|part)\b/i.test(afterColon)) {
      score -= 30; // e.g. "Stranger Things: Tales from '85"
    }
  }

  // Prefer posts that cover the requested season
  if (opts.season && postCoversSeason(rawPost, opts.season)) {
    score += 25;
  }
  return score;
}

function matchesSeason(title, seasonNum) {
  if (!seasonNum) return true;
  const s = Number(seasonNum);
  const text = String(title || '');
  const re = new RegExp(`(?:season\\s*0*${s}\\b|\\bs0*${s}\\b)`, 'i');
  return re.test(text);
}

function parseSeasonNumber(entry, fallback = 1) {
  if (entry && Number(entry.seasonNumber) > 0) return Number(entry.seasonNumber);
  const title = String((entry && entry.title) || '');
  const m = title.match(/(?:season\s*0*(\d+)|\bs0*(\d+)(?:\b|e\d+))/i);
  if (m) {
    const n = parseInt(m[1] || m[2], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

function matchesEpisode(title, episodeNum) {
  if (!episodeNum) return true;
  const e = Number(episodeNum);
  const text = String(title || '');
  // 1. Strong explicit episode markers: S01E01, Episode 1, Ep 01, E1
  const explicitRe = new RegExp(
    `(?:s\\d+\\s*e0*${e}(?!\\d)|\\bepisode\\s*0*${e}(?!\\d)|\\bep\\.?\\s*0*${e}(?!\\d)|\\be0*${e}(?!\\d))`,
    'i'
  );
  if (explicitRe.test(text)) return true;
  // 2. Fallback: only match standalone number after removing season/year/resolution tokens
  const stripped = text
    .replace(/\bseason\s*\d+\b/gi, ' ')
    .replace(/\bs\d+\b/gi, ' ')
    .replace(/\b(2160|1080|720|480|360)p?\b/gi, ' ')
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/\b(10|8)bit\b/gi, ' ')
    .replace(/\b(x|h)\.?26[45]\b/gi, ' ')
    .replace(/\b5\.1\b/g, ' ');
  return new RegExp(`(?:^|[\\s._\\-\\[(])0*${e}(?:$|[\\s._\\-\\])])`, 'i').test(stripped);
}

const CINEMETA_HOSTS = [
  'https://cinemeta-live.strem.io',
  'https://v3-cinemeta.strem.io',
  'https://v3-cinemeta.stremio.com',
];

const UNIVERSAL_GENRES = [
  'Action', 'Adventure', 'Animation', 'Biography', 'Comedy', 'Crime',
  'Documentary', 'Drama', 'Family', 'Fantasy', 'History', 'Horror',
  'Mystery', 'Romance', 'Sci-Fi', 'Sport', 'Thriller', 'War',
];

const UNIVERSAL_CATALOGS = [
  { id: 'uni_movie_top', type: 'movie', feed: 'top', name: 'Popular Movies', hasGenre: true, hasSearch: true },
  { id: 'uni_series_top', type: 'series', feed: 'top', name: 'Popular Series', hasGenre: true, hasSearch: true },
  { id: 'uni_movie_year', type: 'movie', feed: 'year', name: 'New Movies', hasGenre: true, hasSearch: false },
  { id: 'uni_series_year', type: 'series', feed: 'year', name: 'New Series', hasGenre: true, hasSearch: false },
  { id: 'uni_movie_rating', type: 'movie', feed: 'imdbRating', name: 'Top Rated Movies', hasGenre: true, hasSearch: false },
  { id: 'uni_series_rating', type: 'series', feed: 'imdbRating', name: 'Top Rated Series', hasGenre: true, hasSearch: false },
];

async function fetchFromCinemetaHosts(relPath, timeoutMs = 8000) {
  let lastErr = null;
  for (const host of CINEMETA_HOSTS) {
    try {
      const res = await axios.get(`${host}${relPath}`, { timeout: timeoutMs });
      if (res && res.data) return res.data;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('All metadata hosts unreachable');
}

async function fetchCinemeta(type, imdbId) {
  const cacheKey = `${type}:${imdbId}`;
  const cached = cinemetaCache.get(cacheKey);
  if (cached) return cached;
  try {
    const data = await fetchFromCinemetaHosts(`/meta/${type}/${imdbId}.json`, 8000);
    const meta = data && data.meta;
    if (meta && meta.name) {
      const info = {
        name: meta.name,
        year: meta.year ? String(meta.year).slice(0, 4) : (meta.releaseInfo || '').slice(0, 4),
        type: meta.type || type,
        tmdbId: meta.moviedb_id ? String(meta.moviedb_id) : '',
      };
      cinemetaCache.set(cacheKey, info);
      return info;
    }
  } catch (err) {
    console.warn(`[Cinemeta] Failed for ${imdbId}:`, err.message);
  }
  return null;
}

function extractPostImdbId(post) {
  if (!post) return '';
  if (post.ids && /^tt\d{6,10}$/i.test(String(post.ids.imdb || ''))) {
    return String(post.ids.imdb).toLowerCase();
  }
  if (/^tt\d{6,10}$/i.test(String(post.id || ''))) {
    return String(post.id).toLowerCase();
  }
  const linkMatch = String(post.link || '').match(/(?:^|[|/:?&])(tt\d{6,10})(?:$|[:|/?&#])/i);
  if (linkMatch) return linkMatch[1].toLowerCase();
  return '';
}

async function handleUniversalCatalog(uniDef, extra) {
  const search = extra.search ? String(extra.search).trim() : '';
  const genre = extra.genre ? String(extra.genre).trim() : '';
  const skip = parseInt(extra.skip || '0', 10) || 0;

  const cacheKey = `uni:${uniDef.id}:${search}:${genre}:${skip}`;
  const cached = catalogCache.get(cacheKey);
  if (cached) return cached;

  try {
    let metas = [];
    if (search) {
      const data = await fetchFromCinemetaHosts(
        `/catalog/${uniDef.type}/top/search=${encodeURIComponent(search)}.json`,
        8000
      );
      metas = Array.isArray(data.metas) ? data.metas : [];
    } else if (genre) {
      // Cinemeta ignores genre on some live edges; filter locally over top feed pages
      const collected = [];
      const seen = new Set();
      const gLower = genre.toLowerCase();
      for (const offset of [0, 50]) {
        const suffix = offset > 0 ? `/skip=${offset}.json` : '.json';
        const data = await fetchFromCinemetaHosts(`/catalog/${uniDef.type}/${uniDef.feed}${suffix}`, 8000);
        for (const m of Array.isArray(data.metas) ? data.metas : []) {
          if (!m || !m.id || seen.has(m.id)) continue;
          const mGenres = Array.isArray(m.genres) ? m.genres : (Array.isArray(m.genre) ? m.genre : []);
          if (mGenres.some((x) => String(x).toLowerCase() === gLower)) {
            seen.add(m.id);
            collected.push(m);
          }
        }
      }
      metas = collected.slice(skip, skip + 50);
    } else {
      const suffix = skip > 0 ? `/skip=${skip}.json` : '.json';
      const data = await fetchFromCinemetaHosts(`/catalog/${uniDef.type}/${uniDef.feed}${suffix}`, 8000);
      metas = Array.isArray(data.metas) ? data.metas : [];
    }

    const cleaned = metas
      .filter((m) => m && m.id && m.name)
      .map((m) => ({
        id: m.id, // real IMDb tt... ID -> tapping Play queries ALL enabled providers!
        type: m.type || uniDef.type,
        name: m.name,
        poster: m.poster || undefined,
        background: m.background || undefined,
        logo: m.logo || undefined,
        description: m.description || undefined,
        releaseInfo: m.releaseInfo || (m.year ? String(m.year) : undefined),
        imdbRating: m.imdbRating ? String(m.imdbRating) : undefined,
        genres: Array.isArray(m.genres) ? m.genres : undefined,
      }));

    const result = { metas: cleaned };
    catalogCache.set(cacheKey, result);
    return result;
  } catch (err) {
    console.warn(`[UniversalCatalog] ${uniDef.id} failed:`, err.message);
    return { metas: [] };
  }
}

const DEFAULT_VEGA_LOGO = 'https://raw.githubusercontent.com/Arnav-repo/vega-stremio-bridge/main/public/bridge-logo.png';
const ECLIPSIA_LOGO = 'https://eclipsia.dpdns.org/logo.png';

async function buildManifest(loader, config, configToken, eclipsiaLoader = null, sourceFilter = 'vega', publicBaseUrl = '') {
  const modeFilter = sourceFilter === 'eclipsia' ? 'eclipsia' : 'vega';
  await loader.sync();
  if (modeFilter === 'eclipsia' && eclipsiaLoader) {
    await eclipsiaLoader.sync().catch(() => {});
  }
  const enabledSet = new Set(config.providers || []);
  const hiddenSet = new Set(config.hiddenCatalogs || []);
  const activeProviders =
    modeFilter === 'eclipsia'
      ? []
      : loader.getAllProviders().filter((p) => enabledSet.has(p.value));
  const activeEclipsia =
    modeFilter === 'vega' || !eclipsiaLoader
      ? []
      : eclipsiaLoader.getAllProviders().filter((p) => enabledSet.has(p.value));

  const catalogs = [];
  if (config.enableCatalogs && modeFilter === 'vega') {
    const mode = config.catalogMode || 'providers';

    if (mode === 'unified') {
      // Clean TMDB/IMDb-style catalogs (real tt... IDs -> tapping Play pulls active Vega providers!)
      for (const def of UNIVERSAL_CATALOGS) {
        if (hiddenSet.has(def.id)) continue;
        const extra = [];
        if (def.hasGenre) extra.push({ name: 'genre', options: UNIVERSAL_GENRES, isRequired: false });
        if (def.hasSearch) extra.push({ name: 'search', isRequired: false });
        extra.push({ name: 'skip', isRequired: false });
        catalogs.push({
          type: def.type,
          id: def.id,
          name: def.name,
          extra,
        });
      }
    } else {
      // Default per-provider catalog rows (VMovies, MoviesDrive, 4khdHub, HDHub4u, etc.)
      const entries = await Promise.all(
        activeProviders.slice(0, 18).map(async (p) => {
          const info = await loader.getProviderCatalogInfo(p.value);
          return { p, info };
        })
      );

      for (const { p, info } of entries) {
        if (hiddenSet.has(p.value)) continue;
        const genreOptions = [
          ...(info.catalog || []),
          ...(info.genres || []),
        ]
          .filter((c) => c && c.title && !String(c.filter || '').includes('__setup__'))
          .map((c) => c.title)
          .filter((v, i, arr) => arr.indexOf(v) === i)
          .slice(0, 25);

        catalogs.push({
          type: 'movie',
          id: `vega_${p.value}`,
          name: `${p.displayName}`,
          extra: [
            ...(genreOptions.length > 0 ? [{ name: 'genre', options: genreOptions, isRequired: false }] : []),
            { name: 'search', isRequired: false },
            { name: 'skip', isRequired: false },
          ],
        });
      }
    }
  }

  const profileTag = config.name && config.name !== 'Main' ? ` (${config.name})` : '';
  const baseId = configToken
    ? `org.vegabridge.${configToken.slice(0, 16).replace(/[^a-zA-Z0-9]/g, '')}`
    : 'org.vegabridge.default';

  if (modeFilter === 'eclipsia') {
    return {
      id: `${baseId}.eclipsia`,
      version: '1.5.1',
      name: `Eclipsia${profileTag}`,
      description: `${activeEclipsia.length} active Eclipsia sources for Stremio & Nuvio`,
      logo: ECLIPSIA_LOGO,
      resources: [
        { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] },
      ],
      types: ['movie', 'series'],
      idPrefixes: ['tt'],
      catalogs: [],
      behaviorHints: {
        configurable: true,
        configurationRequired: false,
      },
    };
  }

  const vegaLogo = publicBaseUrl
    ? `${String(publicBaseUrl).replace(/\/+$/, '')}/bridge-logo.png`
    : DEFAULT_VEGA_LOGO;

  return {
    id: `${baseId}.vega`,
    version: '1.5.1',
    name: `Vega${profileTag}`,
    description: `${activeProviders.length} active Vega providers for Stremio & Nuvio`,
    logo: vegaLogo,
    resources: [
      'catalog',
      { name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt', 'vega:'] },
      { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt', 'vega:'] },
    ],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'vega:'],
    catalogs,
    behaviorHints: {
      configurable: true,
      configurationRequired: false,
    },
  };
}

async function handleCatalog(loader, type, id, extra, config = null) {
  // Handle optional unified TMDB/IMDb-style catalogs
  const uniDef = UNIVERSAL_CATALOGS.find((c) => c.id === id);
  if (uniDef) {
    return handleUniversalCatalog(uniDef, extra);
  }

  await loader.sync();
  const providerValue = String(id || '').replace(/^vega_/, '');
  if (!loader.getProviderMeta(providerValue)) {
    return { metas: [] };
  }

  const search = extra.search ? String(extra.search).trim() : '';
  const genre = extra.genre ? String(extra.genre).trim() : '';
  const skip = parseInt(extra.skip || '0', 10) || 0;
  const page = Math.floor(skip / 20) + 1;

  const cacheKey = `${providerValue}:${type}:${search}:${genre}:${page}`;
  const cached = catalogCache.get(cacheKey);
  if (cached) return cached;

  const start = Date.now();
  try {
    const postsMod = await loader.loadModule(providerValue, 'posts');
    const ctx = loader.createProviderContext(providerValue);
    let posts = [];

    if (search && typeof postsMod.getSearchPosts === 'function') {
      posts = await loader.runWithTimeout(
        (signal) =>
          postsMod.getSearchPosts({
            searchQuery: search,
            page,
            providerValue,
            signal,
            providerContext: ctx,
          }),
        12000
      );
    } else if (typeof postsMod.getPosts === 'function') {
      let filter = '';
      const info = await loader.getProviderCatalogInfo(providerValue);
      const allFilters = [...(info.catalog || []), ...(info.genres || [])].filter(
        (item) => item && !String(item.filter || '').includes('__setup__')
      );
      if (genre) {
        const match = allFilters.find(
          (item) => String(item.title).toLowerCase() === genre.toLowerCase()
        );
        if (match && match.filter !== undefined) filter = match.filter;
      }
      posts = await loader.runWithTimeout(
        (signal) =>
          postsMod.getPosts({
            filter,
            page,
            providerValue,
            signal,
            providerContext: ctx,
          }),
        12000
      );
    }

    loader.recordHealth(providerValue, true, Date.now() - start);
    const useUniversal = Boolean(config && config.catalogMode === 'unified');
    const metas = (Array.isArray(posts) ? posts : [])
      .filter((p) => p && p.title && p.link)
      .slice(0, 40)
      .map((p) => {
        const imdbId = useUniversal ? extractPostImdbId(p) : '';
        const isSeriesLink = /^series\|/i.test(String(p.link || ''));
        return {
          id: imdbId || encodeLinkId(providerValue, p.link),
          type: p.type === 'series' || isSeriesLink ? 'series' : type || 'movie',
          name: p.title,
          poster: p.image || undefined,
          description: p.description || p.tag || undefined,
        };
      });

    const result = { metas };
    if (metas.length > 0) {
      catalogCache.set(cacheKey, result);
    }
    return result;
  } catch (err) {
    loader.recordHealth(providerValue, false, Date.now() - start, err.message);
    console.warn(`[Catalog] ${providerValue} failed:`, err.message);
    return { metas: [] };
  }
}

async function getProviderMeta(loader, providerValue, link) {
  const cacheKey = `${providerValue}:${link}`;
  const cached = metaCache.get(cacheKey);
  if (cached) return cached;

  const metaMod = await loader.loadModule(providerValue, 'meta');
  if (typeof metaMod.getMeta !== 'function') return null;
  const ctx = loader.createProviderContext(providerValue);
  const info = await loader.runWithTimeout(
    (signal) =>
      metaMod.getMeta({
        link,
        provider: providerValue,
        signal,
        providerContext: ctx,
      }),
    12000
  );
  if (info) metaCache.set(cacheKey, info);
  return info;
}

async function handleMeta(loader, type, id) {
  const idStr = String(id || '').trim();
  // Serve Cinemeta meta for IMDb tt... IDs (fixes "No addon provides meta" in Nuvio)
  if (/^tt\d+$/i.test(idStr)) {
    const mediaType = type === 'series' ? 'series' : 'movie';
    const cacheKey = `meta:tt:${mediaType}:${idStr}`;
    const cached = metaCache.get(cacheKey);
    if (cached) return cached;
    try {
      const data = await fetchFromCinemetaHosts(`/meta/${mediaType}/${idStr}.json`, 8000);
      if (data && data.meta) {
        const result = { meta: data.meta };
        metaCache.set(cacheKey, result);
        return result;
      }
    } catch (err) {
      console.warn(`[Meta:tt] Failed for ${idStr}:`, err.message);
    }
    return { meta: null };
  }

  const parsed = decodeLinkId(idStr);
  if (!parsed) return { meta: null };
  await loader.sync();

  const { providerValue, link } = parsed;
  const start = Date.now();
  try {
    const info = await getProviderMeta(loader, providerValue, link);
    if (!info) return { meta: null };

    const metaType = info.type === 'series' ? 'series' : 'movie';
    const meta = {
      id,
      type: metaType,
      name: info.title || 'Untitled',
      poster: info.image || undefined,
      background: info.background || info.image || undefined,
      description: info.synopsis || undefined,
      imdb_id: info.imdbId || undefined,
      releaseInfo: info.year ? String(info.year) : undefined,
      genres: Array.isArray(info.tags) ? info.tags : undefined,
    };

    // Build episode list grouped by real season number so quality rows don't show as fake extra seasons
    if (metaType === 'series' && Array.isArray(info.linkList) && info.linkList.length > 0) {
      const hasExplicitSeason = info.linkList.some(
        (e) => e && (Number(e.seasonNumber) > 0 || /(?:season\s*\d+|\bs\d+(?:\b|e\d+))/i.test(String(e.title || '')))
      );
      const seasonBuckets = new Map();
      let lastSeason = 1;
      for (let sIdx = 0; sIdx < info.linkList.length; sIdx += 1) {
        const entry = info.linkList[sIdx];
        if (!entry) continue;
        const seasonNum = hasExplicitSeason
          ? parseSeasonNumber(entry, lastSeason)
          : (sIdx + 1);
        lastSeason = seasonNum;
        if (!seasonBuckets.has(seasonNum)) seasonBuckets.set(seasonNum, []);
        seasonBuckets.get(seasonNum).push(entry);
      }

      const videos = [];
      const seenEpKeys = new Set();
      let epMod = null;
      let epFallbackIdx = 1;
      let expandedSeasons = 0;

      const sortedSeasons = [...seasonBuckets.entries()].sort((a, b) => a[0] - b[0]);
      for (const [seasonNum, entries] of sortedSeasons) {
        let seasonHadEpisodes = false;

        // 1. Prefer directLinks across entries in this season
        for (const entry of entries) {
          if (!Array.isArray(entry.directLinks) || entry.directLinks.length === 0) continue;
          for (let eIdx = 0; eIdx < entry.directLinks.length; eIdx += 1) {
            const dl = entry.directLinks[eIdx];
            if (!dl || !dl.link) continue;
            const epMatch = String(dl.title || '').match(/(?:s\d+\s*e0*(\d+)|episode[\s._\-]*0*(\d+)|ep\.?[\s._\-]*0*(\d+)|\be0*(\d+)\b)/i);
            const epNum = Number(dl.episodeNumber) || (epMatch ? parseInt(epMatch[1] || epMatch[2] || epMatch[3] || epMatch[4], 10) : (eIdx + 1));
            const key = `${seasonNum}:${epNum}`;
            if (seenEpKeys.has(key)) continue;
            seenEpKeys.add(key);
            seasonHadEpisodes = true;
            videos.push({
              id: encodeLinkId(providerValue, link, `ep:${seasonNum}:${epNum}`),
              title: dl.title || `Episode ${epNum}`,
              season: seasonNum,
              episode: epNum,
              released: new Date(0).toISOString(),
            });
          }
        }

        // 2. Otherwise expand episodesLink once per season (try next quality entry if first fails)
        if (!seasonHadEpisodes && expandedSeasons < 6) {
          expandedSeasons += 1;
          for (const entry of entries) {
            if (!entry.episodesLink) continue;
            try {
              if (!epMod) epMod = await loader.loadModule(providerValue, 'episodes');
              if (epMod && typeof epMod.getEpisodes === 'function') {
                const ctx = loader.createProviderContext(providerValue);
                const eps = await loader.runWithTimeout(
                  (signal) => epMod.getEpisodes({ url: entry.episodesLink, signal, providerContext: ctx }),
                  12000
                );
                if (Array.isArray(eps) && eps.length > 0) {
                  for (let eIdx = 0; eIdx < eps.length; eIdx += 1) {
                    const ep = eps[eIdx];
                    if (!ep || !ep.link) continue;
                    const epMatch = String(ep.title || '').match(/(?:s\d+\s*e0*(\d+)|episode[\s._\-]*0*(\d+)|ep\.?[\s._\-]*0*(\d+)|\be0*(\d+)\b)/i);
                    const epNum = Number(ep.episodeNumber) || (epMatch ? parseInt(epMatch[1] || epMatch[2] || epMatch[3] || epMatch[4], 10) : (eIdx + 1));
                    const realSeason = Number(ep.seasonNumber) || seasonNum;
                    const key = `${realSeason}:${epNum}`;
                    if (seenEpKeys.has(key)) continue;
                    seenEpKeys.add(key);
                    seasonHadEpisodes = true;
                    videos.push({
                      id: encodeLinkId(providerValue, link, `ep:${realSeason}:${epNum}`),
                      title: ep.title || `Episode ${epNum}`,
                      season: realSeason,
                      episode: epNum,
                      released: new Date(0).toISOString(),
                    });
                  }
                  if (seasonHadEpisodes) break;
                }
              }
            } catch {
              // Try next entry in this season
            }
          }
        }

        // 3. Fallback single entry if season episode list could not be expanded
        if (!seasonHadEpisodes) {
          const fallbackEntry = entries.find((e) => e.episodesLink) || entries[0];
          if (fallbackEntry && fallbackEntry.episodesLink) {
            videos.push({
              id: encodeLinkId(providerValue, fallbackEntry.episodesLink, 'epList'),
              title: fallbackEntry.title || `Season ${seasonNum}`,
              season: seasonNum,
              episode: epFallbackIdx++,
              released: new Date(0).toISOString(),
            });
          }
        }
      }

      videos.sort((a, b) => (a.season - b.season) || (a.episode - b.episode));
      if (videos.length > 0) meta.videos = videos;
    }

    loader.recordHealth(providerValue, true, Date.now() - start);
    return { meta };
  } catch (err) {
    loader.recordHealth(providerValue, false, Date.now() - start, err.message);
    console.warn(`[Meta] ${providerValue} failed:`, err.message);
    return { meta: null };
  }
}

async function resolveStreamsFromLink(loader, providerValue, providerName, link, type, titleHint = '', qualityHint = '') {
  const streamMod = await loader.loadModule(providerValue, 'stream');
  if (typeof streamMod.getStream !== 'function') return [];
  const ctx = loader.createProviderContext(providerValue);
  const res = await loader.runWithTimeout(
    (signal) =>
      streamMod.getStream({
        link,
        type: type === 'series' ? 'series' : 'movie',
        signal,
        providerContext: ctx,
      }),
    15000
  );
  if (!Array.isArray(res)) return [];
  return res.map((s) => ({
    ...s,
    quality: s.quality || qualityHint || '',
    providerValue,
    providerName,
    titleHint: titleHint || s.server || '',
  }));
}

const MAX_SERIES_ENTRIES = 10;
const MAX_MOVIE_ENTRIES = 10;
const MAX_CANDIDATE_LINKS = 12;

async function collectStreamsForProviderMeta(loader, providerValue, providerName, info, mediaType, season, episode) {
  const out = [];
  const linkList = Array.isArray(info.linkList) ? info.linkList : [];
  if (linkList.length === 0) return { streams: out, hadErrors: false };

  const candidateLinks = [];
  const seenCandidate = new Set();
  const addCandidate = (link, hint, quality) => {
    if (!link || seenCandidate.has(link)) return;
    if (candidateLinks.length >= MAX_CANDIDATE_LINKS) return;
    seenCandidate.add(link);
    candidateLinks.push({ link, hint: hint || '', quality: quality || '' });
  };

  if (mediaType === 'series' && season) {
    const seasonEntries = linkList.filter((l) => matchesSeason(l.title, season));
    const pool = (seasonEntries.length > 0 ? seasonEntries : linkList).slice(0, MAX_SERIES_ENTRIES);

    // Collect episode candidate links across ALL quality/server rows (do NOT drop duplicate qualities!)
    const needsEpisodes = pool.some(
      (entry) => !(Array.isArray(entry.directLinks) && entry.directLinks.length > 0) && entry.episodesLink
    );
    const epMod = needsEpisodes ? await loader.loadModule(providerValue, 'episodes').catch(() => null) : null;
    const epTasks = pool.map(async (entry) => {
      const entryHint = `${entry.title || ''}`.trim();
      const entryQuality = entry.quality || '';
      if (Array.isArray(entry.directLinks) && entry.directLinks.length > 0) {
        const matches = entry.directLinks.filter((dl) => dl && dl.link && matchesEpisode(dl.title, episode));
        for (const epMatch of matches) {
          addCandidate(epMatch.link, `${entryHint} ${epMatch.title || ''}`.trim(), entryQuality);
        }
      } else if (entry.episodesLink && epMod && typeof epMod.getEpisodes === 'function') {
        try {
          const ctx = loader.createProviderContext(providerValue);
          const eps = await loader.runWithTimeout(
            (signal) =>
              epMod.getEpisodes({
                url: entry.episodesLink,
                signal,
                providerContext: ctx,
              }),
            12000
          );
          const epList = Array.isArray(eps) ? eps : [];
          const matches = epList.filter((e) => e && e.link && matchesEpisode(e.title, episode));
          if (matches.length > 0) {
            for (const epMatch of matches) {
              addCandidate(epMatch.link, `${entryHint} ${epMatch.title || ''}`.trim(), entryQuality);
            }
          } else {
            const idxFallback = epList[Math.max(0, Number(episode) - 1)];
            if (idxFallback && idxFallback.link) {
              addCandidate(idxFallback.link, `${entryHint} ${idxFallback.title || ''}`.trim(), entryQuality);
            }
          }
        } catch {
          // Ignore episode list failure for individual quality row
        }
      }
    });
    await Promise.allSettled(epTasks);
  } else {
    // Movies: skip banner-only entries if real entries exist, and keep ALL directLinks (backup servers!)
    const nonBanner = linkList.filter((e) => e && !/^available on\s+/i.test(String(e.title || '').trim()));
    const moviePool = (nonBanner.length > 0 ? nonBanner : linkList).slice(0, MAX_MOVIE_ENTRIES);
    for (const entry of moviePool) {
      if (!entry || !Array.isArray(entry.directLinks)) continue;
      for (const dl of entry.directLinks) {
        if (!dl || !dl.link) continue;
        const hint = [entry.title, dl.title && dl.title !== 'Movie' ? dl.title : ''].filter(Boolean).join(' ').trim();
        addCandidate(dl.link, hint, entry.quality || '');
      }
    }
  }

  const resolved = await runWithConcurrency(candidateLinks, VEGA_LINK_CONCURRENCY, (c) =>
    resolveStreamsFromLink(loader, providerValue, providerName, c.link, mediaType, c.hint, c.quality)
  );
  let hadErrors = false;
  for (const r of resolved) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      out.push(...r.value);
    } else if (r.status === 'rejected') {
      hadErrors = true;
    }
  }
  return { streams: out, hadErrors };
}

const VEGA_PROVIDER_BUDGET_MS = parseInt(process.env.VEGA_PROVIDER_BUDGET_MS || '', 10) || 22000;

async function fetchRawStreamsForProviderDetailed(loader, providerMeta, queryTitle, queryYear, mediaType, season, episode, targetImdbId = '') {
  const providerValue = providerMeta.value;
  const providerName = providerMeta.displayName;
  const start = Date.now();
  try {
    const postsMod = await loader.loadModule(providerValue, 'posts');
    if (typeof postsMod.getSearchPosts !== 'function') return { streams: [], ok: true };
    const ctx = loader.createProviderContext(providerValue);

    const posts = await loader.runWithTimeout(
      (signal) =>
        postsMod.getSearchPosts({
          searchQuery: queryTitle,
          page: 1,
          providerValue,
          signal,
          providerContext: ctx,
        }),
      12000
    );

    if (!Array.isArray(posts) || posts.length === 0) {
      loader.recordHealth(providerValue, true, Date.now() - start, '', 0);
      return { streams: [], ok: true };
    }

    const candidates = posts
      .filter((p) => p && p.title && p.link)
      .map((p) => ({
        post: p,
        score: scoreTitleMatch(p.title, queryTitle, queryYear, {
          season,
          targetImdbId,
          postImdbId: extractPostImdbId(p),
        }),
      }))
      .filter((c) => c.score >= 30)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    if (candidates.length === 0) {
      loader.recordHealth(providerValue, true, Date.now() - start, '', 0);
      return { streams: [], ok: true };
    }

    let sawError = false;
    for (let idx = 0; idx < candidates.length; idx += 1) {
      if (idx > 0 && Date.now() - start >= VEGA_PROVIDER_BUDGET_MS) {
        sawError = true;
        break;
      }
      const candidate = candidates[idx];
      const info = await getProviderMeta(loader, providerValue, candidate.post.link).catch(() => {
        sawError = true;
        return null;
      });
      if (!info) continue;

      // Skip wrong movie/series type (e.g. Harry Potter 2011 movie on S1E2 series request)
      const infoType = String(info.type || '').toLowerCase();
      if (
        (mediaType === 'series' && infoType === 'movie') ||
        (mediaType === 'movie' && infoType === 'series')
      ) {
        continue;
      }
      // Skip wrong movie/series when both IDs are known (e.g. "Stranger Things: Tales from '85" vs "Stranger Things")
      if (targetImdbId && info.imdbId && /^tt\d+$/i.test(String(info.imdbId))) {
        if (String(info.imdbId).toLowerCase() !== String(targetImdbId).toLowerCase()) {
          continue;
        }
      }
      if (!Array.isArray(info.linkList) || info.linkList.length === 0) continue;

      const collected = await collectStreamsForProviderMeta(
        loader,
        providerValue,
        providerName,
        info,
        mediaType,
        season,
        episode
      );
      if (collected.hadErrors) sawError = true;
      const httpStreams = (collected.streams || []).filter(
        (s) => s && /^https?:\/\//i.test(String(s.link || ''))
      );
      if (httpStreams.length > 0) {
        loader.recordHealth(providerValue, true, Date.now() - start, '', httpStreams.length);
        return { streams: httpStreams, ok: true };
      }
    }

    if (sawError) {
      loader.recordHealth(providerValue, false, Date.now() - start, 'partial timeout');
      return { streams: [], ok: false };
    }
    loader.recordHealth(providerValue, true, Date.now() - start, '', 0);
    return { streams: [], ok: true };
  } catch (err) {
    loader.recordHealth(providerValue, false, Date.now() - start, err.message);
    console.warn(`[Stream] ${providerValue} failed:`, err.message);
    return { streams: [], ok: false };
  }
}

async function fetchRawStreamsForProvider(loader, providerMeta, queryTitle, queryYear, mediaType, season, episode, targetImdbId = '') {
  const res = await fetchRawStreamsForProviderDetailed(
    loader,
    providerMeta,
    queryTitle,
    queryYear,
    mediaType,
    season,
    episode,
    targetImdbId
  );
  return res.streams;
}

async function handleStream(loader, config, type, id, publicBaseUrl, eclipsiaLoader = null, sourceFilter = 'all') {
  await loader.sync();
  if (eclipsiaLoader) {
    await eclipsiaLoader.sync(eclipsiaLoader.manifest.length === 0).catch(() => {});
  }
  const signProxyUrl = (u, h, t) => createSignedProxyUrl(publicBaseUrl, u, h, t);
  const signTurboUrl = (u, h, t) => createSignedTurboUrl(publicBaseUrl, u, h, t);

  // Case 1: Custom Vega ID
  if (String(id).startsWith('vega:')) {
    const parsed = decodeLinkId(id);
    if (!parsed) return { streams: [] };
    const { providerValue, link, extra } = parsed;
    const pMeta = loader.getProviderMeta(providerValue) || { displayName: providerValue };
    const start = Date.now();
    try {
      let raw = [];
      const epTagMatch = String(extra || '').match(/^ep:(\d+):(\d+)$/);
      if (epTagMatch) {
        const sNum = parseInt(epTagMatch[1], 10);
        const eNum = parseInt(epTagMatch[2], 10);
        const info = await getProviderMeta(loader, providerValue, link);
        if (info) {
          const collected = await collectStreamsForProviderMeta(loader, providerValue, pMeta.displayName, info, 'series', sNum, eNum);
          raw = collected.streams || [];
        }
      } else if (extra === 'epList') {
        const epMod = await loader.loadModule(providerValue, 'episodes');
        const ctx = loader.createProviderContext(providerValue);
        const eps = await loader.runWithTimeout(
          (signal) => epMod.getEpisodes({ url: link, signal, providerContext: ctx }),
          12000
        );
        const firstEp = Array.isArray(eps) && eps[0];
        if (firstEp && firstEp.link) {
          raw = await resolveStreamsFromLink(loader, providerValue, pMeta.displayName, firstEp.link, 'series', firstEp.title || '', '');
        }
      } else if (extra === 'movie' || extra === 'series') {
        raw = await resolveStreamsFromLink(loader, providerValue, pMeta.displayName, link, extra, '', '');
      } else {
        const info = await getProviderMeta(loader, providerValue, link);
        if (info) {
          const collected = await collectStreamsForProviderMeta(loader, providerValue, pMeta.displayName, info, info.type || type, 1, 1);
          raw = collected.streams || [];
        }
      }
      const enriched = await enrichStreamsWithProbe(raw);
      const formatted = filterAndFormatStreams(enriched, config, { signProxyUrl, signTurboUrl, sourceFilter });
      loader.recordHealth(providerValue, true, Date.now() - start);
      return { streams: formatted };
    } catch (err) {
      loader.recordHealth(providerValue, false, Date.now() - start, err.message);
      console.warn(`[Stream:vega] ${providerValue} failed:`, err.message);
      return { streams: [] };
    }
  }

  // Case 2: Universal IMDb ID (tt1234567 or tt1234567:1:2)
  const parts = String(id || '').split(':');
  const imdbId = parts[0];
  if (!/^tt\d+$/i.test(imdbId)) return { streams: [] };
  const season = parts[1] ? parseInt(parts[1], 10) : null;
  const episode = parts[2] ? parseInt(parts[2], 10) : null;

  const requested = Array.isArray(config.providers) ? config.providers : [];
  const cachedStreams = [];
  const missingVega = [];
  const missingEclipsia = [];

  for (const pv of requested) {
    const key = `p:${pv}:${type}:${id}`;
    const hit = streamCache.get(key);
    if (hit) {
      cachedStreams.push(...hit);
      continue;
    }
    if (emptyStreamCache.get(key)) {
      continue;
    }
    if (String(pv).startsWith('ec_')) {
      missingEclipsia.push(pv);
    } else {
      missingVega.push(pv);
    }
  }

  const newlyFetched = [];
  if (missingVega.length > 0 || missingEclipsia.length > 0) {
    const meta = await fetchCinemeta(type, imdbId);
    if (meta && meta.name) {
      const getHealthPriority = (healthMap, pv) => {
        const h = (healthMap && healthMap.get(pv)) || null;
        if (!h || h.status === 'unknown') return [1, 0];
        if (h.status === 'online' && h.lastCount > 0) return [0, h.lastLatencyMs || 0];
        if (h.status === 'online') return [2, h.lastLatencyMs || 0];
        return [3, h.lastLatencyMs || 0];
      };

      const activeVega = missingVega
        .map((pv) => loader.getProviderMeta(pv))
        .filter(Boolean)
        .sort((a, b) => {
          const [ta, la] = getHealthPriority(loader.providerHealth, a.value);
          const [tb, lb] = getHealthPriority(loader.providerHealth, b.value);
          return (ta - tb) || (la - lb);
        });

      const activeEclipsia = eclipsiaLoader && meta.tmdbId
        ? missingEclipsia
            .filter((pv) => Boolean(eclipsiaLoader.getProviderMeta(pv)))
            .sort((a, b) => {
              const [ta, la] = getHealthPriority(eclipsiaLoader.providerHealth, a);
              const [tb, lb] = getHealthPriority(eclipsiaLoader.providerHealth, b);
              return (ta - tb) || (la - lb);
            })
        : [];

      const runDeduped = (pv, fn) => {
        const key = `p:${pv}:${type}:${id}`;
        if (inFlightProviderTasks.has(key)) {
          return inFlightProviderTasks.get(key);
        }
        const taskPromise = Promise.resolve()
          .then(fn)
          .finally(() => {
            inFlightProviderTasks.delete(key);
          });
        inFlightProviderTasks.set(key, taskPromise);
        return taskPromise;
      };

      const [vegaResults, ecResults] = await Promise.all([
        runWithConcurrency(activeVega, VEGA_CONCURRENCY, (p) =>
          runDeduped(p.value, async () => {
            const res = await fetchRawStreamsForProviderDetailed(
              loader,
              p,
              meta.name,
              meta.year,
              type,
              season,
              episode,
              imdbId
            );
            return { pv: p.value, list: res.streams, ok: Boolean(res.ok) };
          })
        ),
        runWithConcurrency(activeEclipsia, ECLIPSIA_CONCURRENCY, (pv) =>
          runDeduped(pv, async () => {
            if (typeof eclipsiaLoader.fetchStreamsDetailed === 'function') {
              const res = await eclipsiaLoader.fetchStreamsDetailed(pv, meta.tmdbId, type, season, episode);
              return { pv, list: res.streams, ok: Boolean(res.ok) };
            }
            const list = await eclipsiaLoader.fetchStreams(pv, meta.tmdbId, type, season, episode);
            return { pv, list, ok: true };
          })
        ),
      ]);

      const rawNew = [];
      for (const r of [...vegaResults, ...ecResults]) {
        if (r.status !== 'fulfilled' || !r.value) continue;
        const { pv, list, ok } = r.value;
        if (Array.isArray(list) && list.length > 0) {
          rawNew.push(...list);
        } else if (ok) {
          emptyStreamCache.set(`p:${pv}:${type}:${id}`, true);
        }
      }

      const enrichedNew = await enrichStreamsWithProbe(rawNew);
      // Cache each provider's non-empty result independently so flaky runs never poison other providers
      const grouped = new Map();
      for (const s of enrichedNew) {
        if (!s || !s.providerValue) continue;
        if (!grouped.has(s.providerValue)) grouped.set(s.providerValue, []);
        grouped.get(s.providerValue).push(s);
      }
      for (const [pv, list] of grouped.entries()) {
        if (list.length > 0) {
          streamCache.set(`p:${pv}:${type}:${id}`, list);
        }
      }
      newlyFetched.push(...enrichedNew);
    }
  }

  return {
    streams: filterAndFormatStreams([...cachedStreams, ...newlyFetched], config, { signProxyUrl, signTurboUrl, sourceFilter }),
  };
}

module.exports = {
  buildManifest,
  handleCatalog,
  handleMeta,
  handleStream,
  parseExtraString,
};
