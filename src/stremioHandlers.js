'use strict';

const NodeCache = require('node-cache');
const axios = require('axios');
const { filterAndFormatStreams } = require('./formatter');
const { createSignedProxyUrl } = require('./proxy');
const { enrichStreamsWithProbe } = require('./streamProbe');

const metaCache = new NodeCache({ stdTTL: 60 * 30, checkperiod: 120 }); // 30m
const catalogCache = new NodeCache({ stdTTL: 60 * 10, checkperiod: 120 }); // 10m
const cinemetaCache = new NodeCache({ stdTTL: 60 * 60 * 24, checkperiod: 600 }); // 24h
const streamCache = new NodeCache({ stdTTL: 60 * 10, checkperiod: 120 }); // 10m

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

function scoreTitleMatch(postTitle, targetTitle, targetYear) {
  const pNorm = normalizeTitle(postTitle);
  const tNorm = normalizeTitle(targetTitle);
  if (!pNorm || !tNorm) return 0;

  let score = 0;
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
    if (String(postTitle || '').includes(yStr)) score += 20;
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

function matchesEpisode(title, episodeNum) {
  if (!episodeNum) return true;
  const e = Number(episodeNum);
  const text = String(title || '');
  const re = new RegExp(`(?:episode\\s*0*${e}\\b|\\bep\\s*0*${e}\\b|\\be0*${e}\\b|\\b0*${e}\\b)`, 'i');
  return re.test(text);
}

async function fetchCinemeta(type, imdbId) {
  const cacheKey = `${type}:${imdbId}`;
  const cached = cinemetaCache.get(cacheKey);
  if (cached) return cached;
  try {
    const res = await axios.get(`https://v3-cinemeta.stremio.com/meta/${type}/${imdbId}.json`, {
      timeout: 8000,
    });
    const meta = res.data && res.data.meta;
    if (meta && meta.name) {
      const info = {
        name: meta.name,
        year: meta.year ? String(meta.year).slice(0, 4) : (meta.releaseInfo || '').slice(0, 4),
        type: meta.type || type,
      };
      cinemetaCache.set(cacheKey, info);
      return info;
    }
  } catch (err) {
    console.warn(`[Cinemeta] Failed for ${imdbId}:`, err.message);
  }
  return null;
}

async function providerCacheSuffix(providerValue, config) {
  if (providerValue === 'cncverse' && config && config.cncverseUrl) {
    return `:${Buffer.from(config.cncverseUrl).toString('base64url').slice(-12)}`;
  }
  return '';
}

async function buildManifest(loader, config, configToken) {
  await loader.sync();
  const enabledSet = new Set(config.providers || []);
  const hiddenSet = new Set(config.hiddenCatalogs || []);
  const activeProviders = loader
    .getAllProviders()
    .filter((p) => enabledSet.has(p.value));

  const catalogs = [];
  if (config.enableCatalogs) {
    // Load catalog definitions in parallel (cached after first fetch)
    const entries = await Promise.all(
      activeProviders.slice(0, 18).map(async (p) => {
        if (p.value === 'cncverse' && !config.cncverseUrl) {
          return { p, info: { catalog: [], genres: [] } };
        }
        const info = await loader.getProviderCatalogInfo(p.value, config);
        return { p, info };
      })
    );

    for (const { p, info } of entries) {
      if (hiddenSet.has(p.value)) continue;
      if (p.value === 'cncverse' && !config.cncverseUrl) continue;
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

  const profileTag = config.name && config.name !== 'Main' ? ` (${config.name})` : '';
  return {
    id: configToken
      ? `org.vegabridge.${configToken.slice(0, 16).replace(/[^a-zA-Z0-9]/g, '')}`
      : 'org.vegabridge.default',
    version: '1.0.0',
    name: `Vega Bridge${profileTag}`,
    description: `${activeProviders.length} active Vega providers bridged for Stremio & Nuvio (auto-syncing from ${loader.repo})`,
    logo: 'https://cdn.jsdelivr.net/gh/Zenda-Cross/vega-providers@main/assets/vega.png',
    resources: [
      'catalog',
      { name: 'meta', types: ['movie', 'series'], idPrefixes: ['vega:'] },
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
  await loader.sync();
  const providerValue = String(id || '').replace(/^vega_/, '');
  if (!loader.getProviderMeta(providerValue)) {
    return { metas: [] };
  }
  if (providerValue === 'cncverse' && !(config && config.cncverseUrl)) {
    return { metas: [] };
  }

  const search = extra.search ? String(extra.search).trim() : '';
  const genre = extra.genre ? String(extra.genre).trim() : '';
  const skip = parseInt(extra.skip || '0', 10) || 0;
  const page = Math.floor(skip / 20) + 1;

  const cacheKey = `${providerValue}${await providerCacheSuffix(providerValue, config)}:${type}:${search}:${genre}:${page}`;
  const cached = catalogCache.get(cacheKey);
  if (cached) return cached;

  const start = Date.now();
  try {
    const postsMod = await loader.loadModule(providerValue, 'posts');
    const ctx = loader.createProviderContext(providerValue, config);
    let posts = [];

    if (search && typeof postsMod.getSearchPosts === 'function') {
      posts = await loader.runWithTimeout((signal) =>
        postsMod.getSearchPosts({
          searchQuery: search,
          page,
          providerValue,
          signal,
          providerContext: ctx,
        })
      );
    } else if (typeof postsMod.getPosts === 'function') {
      let filter = '';
      const info = await loader.getProviderCatalogInfo(providerValue, config);
      const allFilters = [...(info.catalog || []), ...(info.genres || [])].filter(
        (item) => item && item.filter !== '__setup__' && !String(item.filter || '').includes('__setup__')
      );
      if (genre) {
        const match = allFilters.find(
          (item) => String(item.title).toLowerCase() === genre.toLowerCase()
        );
        if (match && match.filter !== undefined) filter = match.filter;
      } else if (providerValue === 'cncverse' && allFilters.length > 0 && allFilters[0].filter) {
        filter = allFilters[0].filter;
      }
      posts = await loader.runWithTimeout((signal) =>
        postsMod.getPosts({
          filter,
          page,
          providerValue,
          signal,
          providerContext: ctx,
        })
      );
    }

    loader.recordHealth(providerValue, true, Date.now() - start);
    const metas = (Array.isArray(posts) ? posts : [])
      .filter((p) => p && p.title && p.link)
      .slice(0, 40)
      .map((p) => ({
        id: encodeLinkId(providerValue, p.link),
        type: p.type === 'series' ? 'series' : type || 'movie',
        name: p.title,
        poster: p.image || undefined,
        description: p.description || p.tag || undefined,
      }));

    const result = { metas };
    catalogCache.set(cacheKey, result);
    return result;
  } catch (err) {
    loader.recordHealth(providerValue, false, Date.now() - start, err.message);
    console.warn(`[Catalog] ${providerValue} failed:`, err.message);
    return { metas: [] };
  }
}

async function getProviderMeta(loader, providerValue, link, config = null) {
  const cacheKey = `${providerValue}${await providerCacheSuffix(providerValue, config)}:${link}`;
  const cached = metaCache.get(cacheKey);
  if (cached) return cached;

  const metaMod = await loader.loadModule(providerValue, 'meta');
  if (typeof metaMod.getMeta !== 'function') return null;
  const ctx = loader.createProviderContext(providerValue, config);
  const info = await loader.runWithTimeout((signal) =>
    metaMod.getMeta({
      link,
      provider: providerValue,
      signal,
      providerContext: ctx,
    })
  );
  if (info) metaCache.set(cacheKey, info);
  return info;
}

async function handleMeta(loader, type, id, config = null) {
  const parsed = decodeLinkId(id);
  if (!parsed) return { meta: null };
  await loader.sync();

  const { providerValue, link } = parsed;
  const start = Date.now();
  try {
    const info = await getProviderMeta(loader, providerValue, link, config);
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

    // Build episode list if series has linkList
    if (metaType === 'series' && Array.isArray(info.linkList) && info.linkList.length > 0) {
      const videos = [];
      let epIdx = 1;
      for (let sIdx = 0; sIdx < info.linkList.length; sIdx += 1) {
        const entry = info.linkList[sIdx];
        if (!entry) continue;
        const seasonNum = sIdx + 1;
        if (Array.isArray(entry.directLinks) && entry.directLinks.length > 0) {
          for (let eIdx = 0; eIdx < entry.directLinks.length; eIdx += 1) {
            const dl = entry.directLinks[eIdx];
            if (!dl || !dl.link) continue;
            videos.push({
              id: encodeLinkId(providerValue, dl.link, dl.type || 'series'),
              title: dl.title || `Episode ${eIdx + 1}`,
              season: seasonNum,
              episode: eIdx + 1,
              released: new Date(0).toISOString(),
            });
          }
        } else if (entry.episodesLink) {
          videos.push({
            id: encodeLinkId(providerValue, entry.episodesLink, 'epList'),
            title: entry.title || `Season ${seasonNum}`,
            season: seasonNum,
            episode: epIdx++,
            released: new Date(0).toISOString(),
          });
        }
      }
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

async function resolveStreamsFromLink(loader, providerValue, providerName, link, type, titleHint = '', qualityHint = '', config = null) {
  const streamMod = await loader.loadModule(providerValue, 'stream');
  if (typeof streamMod.getStream !== 'function') return [];
  const ctx = loader.createProviderContext(providerValue, config);
  const res = await loader.runWithTimeout(
    (signal) =>
      streamMod.getStream({
        link,
        type: type === 'series' ? 'series' : 'movie',
        signal,
        providerContext: ctx,
      }),
    11000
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

async function collectStreamsForProviderMeta(loader, providerValue, providerName, info, mediaType, season, episode, config = null) {
  const out = [];
  const linkList = Array.isArray(info.linkList) ? info.linkList : [];
  if (linkList.length === 0) return out;

  const candidateLinks = [];
  if (mediaType === 'series' && season) {
    const seasonEntries = linkList.filter((l) => matchesSeason(l.title, season));
    const basePool = seasonEntries.length > 0 ? seasonEntries : linkList;
    // Prefer distinct qualities so user sees 480p / 720p / 1080p / 4K
    const seenQ = new Set();
    const pool = [];
    for (const entry of basePool) {
      const qKey = String(entry.quality || (String(entry.title || '').match(/(2160p|4k|1080p|720p|480p|360p)/i) || [])[1] || '').toLowerCase();
      if (qKey && seenQ.has(qKey)) continue;
      if (qKey) seenQ.add(qKey);
      pool.push(entry);
      if (pool.length >= 4) break;
    }

    for (const entry of pool) {
      const entryHint = `${entry.title || ''}`.trim();
      const entryQuality = entry.quality || '';
      if (Array.isArray(entry.directLinks) && entry.directLinks.length > 0) {
        const epMatch = entry.directLinks.find((dl) => matchesEpisode(dl.title, episode));
        if (epMatch && epMatch.link) {
          candidateLinks.push({
            link: epMatch.link,
            hint: `${entryHint} ${epMatch.title || ''}`.trim(),
            quality: entryQuality,
          });
        }
      } else if (entry.episodesLink) {
        try {
          const epMod = await loader.loadModule(providerValue, 'episodes');
          if (typeof epMod.getEpisodes === 'function') {
            const ctx = loader.createProviderContext(providerValue, config);
            const eps = await loader.runWithTimeout((signal) =>
              epMod.getEpisodes({
                url: entry.episodesLink,
                signal,
                providerContext: ctx,
              })
            );
            const epList = Array.isArray(eps) ? eps : [];
            const epMatch =
              epList.find((e) => matchesEpisode(e.title, episode)) ||
              epList[Math.max(0, Number(episode) - 1)];
            if (epMatch && epMatch.link) {
              candidateLinks.push({
                link: epMatch.link,
                hint: `${entryHint} ${epMatch.title || ''}`.trim(),
                quality: entryQuality,
              });
            }
          }
        } catch {
          // Ignore episode list failure for individual quality row
        }
      }
    }
  } else {
    for (const entry of linkList.slice(0, 4)) {
      const firstDirect = Array.isArray(entry.directLinks) && entry.directLinks[0];
      if (firstDirect && firstDirect.link) {
        candidateLinks.push({
          link: firstDirect.link,
          hint: entry.title || firstDirect.title || '',
          quality: entry.quality || '',
        });
      }
    }
  }

  const resolved = await Promise.allSettled(
    candidateLinks.slice(0, 4).map((c) =>
      resolveStreamsFromLink(loader, providerValue, providerName, c.link, mediaType, c.hint, c.quality, config)
    )
  );
  for (const r of resolved) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      out.push(...r.value);
    }
  }
  return out;
}

async function fetchRawStreamsForProvider(loader, providerMeta, queryTitle, queryYear, mediaType, season, episode, config = null) {
  const providerValue = providerMeta.value;
  const providerName = providerMeta.displayName;
  if (providerValue === 'cncverse' && !(config && config.cncverseUrl)) return [];
  const start = Date.now();
  try {
    const postsMod = await loader.loadModule(providerValue, 'posts');
    if (typeof postsMod.getSearchPosts !== 'function') return [];
    const ctx = loader.createProviderContext(providerValue, config);

    const posts = await loader.runWithTimeout(
      (signal) =>
        postsMod.getSearchPosts({
          searchQuery: queryTitle,
          page: 1,
          providerValue,
          signal,
          providerContext: ctx,
        }),
      9000
    );

    if (!Array.isArray(posts) || posts.length === 0) {
      loader.recordHealth(providerValue, true, Date.now() - start);
      return [];
    }

    const best = posts
      .filter((p) => p && p.title && p.link)
      .map((p) => ({ post: p, score: scoreTitleMatch(p.title, queryTitle, queryYear) }))
      .sort((a, b) => b.score - a.score)[0];

    if (!best || best.score < 30) {
      loader.recordHealth(providerValue, true, Date.now() - start);
      return [];
    }

    const info = await getProviderMeta(loader, providerValue, best.post.link, config);
    if (!info) return [];

    const streams = await collectStreamsForProviderMeta(
      loader,
      providerValue,
      providerName,
      info,
      mediaType,
      season,
      episode,
      config
    );
    loader.recordHealth(providerValue, true, Date.now() - start);
    return streams;
  } catch (err) {
    loader.recordHealth(providerValue, false, Date.now() - start, err.message);
    console.warn(`[Stream] ${providerValue} failed:`, err.message);
    return [];
  }
}

async function handleStream(loader, config, type, id, publicBaseUrl) {
  await loader.sync();
  const signProxyUrl = (u, h, t) => createSignedProxyUrl(publicBaseUrl, u, h, t);

  // Case 1: Custom Vega ID
  if (String(id).startsWith('vega:')) {
    const parsed = decodeLinkId(id);
    if (!parsed) return { streams: [] };
    const { providerValue, link, extra } = parsed;
    const pMeta = loader.getProviderMeta(providerValue) || { displayName: providerValue };
    try {
      let raw = [];
      if (extra === 'epList') {
        const epMod = await loader.loadModule(providerValue, 'episodes');
        const ctx = loader.createProviderContext(providerValue, config);
        const eps = await loader.runWithTimeout((signal) =>
          epMod.getEpisodes({ url: link, signal, providerContext: ctx })
        );
        const firstEp = Array.isArray(eps) && eps[0];
        if (firstEp && firstEp.link) {
          raw = await resolveStreamsFromLink(loader, providerValue, pMeta.displayName, firstEp.link, 'series', firstEp.title || '', '', config);
        }
      } else if (extra === 'movie' || extra === 'series') {
        raw = await resolveStreamsFromLink(loader, providerValue, pMeta.displayName, link, extra, '', '', config);
      } else {
        const info = await getProviderMeta(loader, providerValue, link, config);
        if (info) {
          raw = await collectStreamsForProviderMeta(loader, providerValue, pMeta.displayName, info, info.type || type, 1, 1, config);
        }
      }
      const enriched = await enrichStreamsWithProbe(raw);
      return { streams: filterAndFormatStreams(enriched, config, { signProxyUrl }) };
    } catch (err) {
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

  const cncKey = config.cncverseUrl ? `:cv=${Buffer.from(config.cncverseUrl).toString('base64url').slice(-12)}` : '';
  const rawCacheKey = `imdb:${type}:${id}:${(config.providers || []).slice().sort().join(',')}${cncKey}`;
  let rawStreams = streamCache.get(rawCacheKey);

  if (!rawStreams) {
    const meta = await fetchCinemeta(type, imdbId);
    if (!meta || !meta.name) return { streams: [] };

    const activeProviders = (config.providers || [])
      .map((pv) => loader.getProviderMeta(pv))
      .filter(Boolean);

    const results = await Promise.allSettled(
      activeProviders.map((p) =>
        fetchRawStreamsForProvider(loader, p, meta.name, meta.year, type, season, episode, config)
      )
    );

    const collected = [];
    for (const r of results) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        collected.push(...r.value);
      }
    }
    rawStreams = await enrichStreamsWithProbe(collected);
    if (rawStreams.length > 0) {
      streamCache.set(rawCacheKey, rawStreams);
    }
  }

  return {
    streams: filterAndFormatStreams(rawStreams, config, { signProxyUrl }),
  };
}

module.exports = {
  buildManifest,
  handleCatalog,
  handleMeta,
  handleStream,
  parseExtraString,
};
