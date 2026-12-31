'use strict';

const vm = require('vm');
const axios = require('axios');

const DEFAULT_ECLIPSIA_MANIFEST =
  process.env.ECLIPSIA_MANIFEST_URL || 'https://plugin.eclipsia.dpdns.org/manifest.json';
const REFRESH_INTERVAL_MS = parseInt(process.env.ECLIPSIA_REFRESH_MS || '', 10) || 4 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = parseInt(process.env.ECLIPSIA_TIMEOUT_MS || '', 10) || 16000;

function stripZeroWidth(s) {
  return String(s || '').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
}

function deriveFriendlyName(scraper) {
  const desc = stripZeroWidth(scraper.description || '');
  const firstPart = desc.split('•')[0].trim();
  const rawName = stripZeroWidth(scraper.name || scraper.id).replace(/\.+$/, '').trim();
  if (firstPart && firstPart.length <= 24 && !/^(internet archive|wikimedia|bdix)/i.test(firstPart)) {
    return firstPart;
  }
  return rawName || scraper.id;
}

function inferStreamType(url, rawType) {
  const t = String(rawType || '').toLowerCase();
  if (t.includes('m3u8') || t.includes('hls')) return 'm3u8';
  if (t.includes('mkv')) return 'mkv';
  if (t.includes('mp4')) return 'mp4';
  const u = String(url || '').toLowerCase();
  if (/\.m3u8(\?|$)/i.test(u) || u.includes('/hls/')) return 'm3u8';
  if (/\.mkv(\?|$)/i.test(u)) return 'mkv';
  return 'mp4';
}

class EclipsiaLoader {
  constructor(options = {}) {
    this.manifestUrl = options.manifestUrl || DEFAULT_ECLIPSIA_MANIFEST;
    this.manifest = [];
    this.manifestMap = new Map();
    this.moduleCache = new Map(); // id -> { getStreams, version, loadedAt }
    this.providerHealth = new Map();
    this.lastSyncAt = 0;
    this.syncPromise = null;
    this.http = axios.create({
      timeout: 10000,
      maxRedirects: 5,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });
  }

  async sync(force = false) {
    const stale = Date.now() - this.lastSyncAt > REFRESH_INTERVAL_MS;
    if (!force && this.manifest.length > 0 && !stale) return this.manifest;
    if (this.syncPromise) return this.syncPromise;

    this.syncPromise = (async () => {
      try {
        const res = await this.http.get(this.manifestUrl, { timeout: 10000 });
        const scrapers = Array.isArray(res.data && res.data.scrapers) ? res.data.scrapers : [];

        const nextMap = new Map();
        const prevMap = this.manifestMap;

        for (const s of scrapers) {
          if (!s || !s.id || !s.filename) continue;
          const id = String(s.id).trim();
          if (!/^[a-zA-Z0-9_-]+$/.test(id)) continue;

          const desc = stripZeroWidth(s.description || '');
          // Skip Bangladesh ISP-only BDIX FTP scrapers (unreachable from cloud / India)
          if (/bdix/i.test(`${id} ${desc}`)) continue;

          const value = `ec_${id}`;
          const requiresSetup = /requires setup/i.test(desc);
          const langs = Array.isArray(s.contentLanguage) ? s.contentLanguage : [];
          const version = String(s.version || '1.0');
          const friendly = deriveFriendlyName(s);

          nextMap.set(value, {
            value,
            rawId: id,
            source: 'eclipsia',
            displayName: friendly,
            description: desc,
            version,
            icon: s.logo || '',
            type: 'eclipsia',
            langs,
            supportedTypes: Array.isArray(s.supportedTypes) ? s.supportedTypes : ['movie', 'tv'],
            filename: String(s.filename),
            disabled: s.enabled === false || requiresSetup,
            hasSettings: requiresSetup,
            streamOnly: true,
          });

          const prev = prevMap.get(value);
          if (prev && prev.version !== version) {
            this.moduleCache.delete(value);
          }
        }

        this.manifest = [...nextMap.values()];
        this.manifestMap = nextMap;
        this.lastSyncAt = Date.now();
        console.log(
          `[EclipsiaLoader] Synced ${this.manifest.length} scrapers (${this.getEnabledProviders().length} enabled)`
        );
        return this.manifest;
      } catch (err) {
        console.error('[EclipsiaLoader] Sync failed:', err.message);
        if (this.manifest.length > 0) return this.manifest;
        return [];
      } finally {
        this.syncPromise = null;
      }
    })();

    return this.syncPromise;
  }

  getAllProviders() {
    return this.manifest.map((p) => ({
      ...p,
      health: this.providerHealth.get(p.value) || { status: 'unknown' },
    }));
  }

  getEnabledProviders() {
    return this.manifest.filter((p) => !p.disabled);
  }

  getProviderMeta(providerValue) {
    return this.manifestMap.get(providerValue) || null;
  }

  recordHealth(providerValue, ok, latencyMs, errorMsg = '') {
    const prev = this.providerHealth.get(providerValue) || {};
    this.providerHealth.set(providerValue, {
      status: ok ? 'online' : 'error',
      lastLatencyMs: latencyMs,
      lastOkAt: ok ? Date.now() : prev.lastOkAt || null,
      lastError: ok ? '' : String(errorMsg || '').slice(0, 180),
      updatedAt: Date.now(),
    });
  }

  async loadScraper(providerValue) {
    const meta = this.getProviderMeta(providerValue);
    if (!meta) throw new Error(`Unknown Eclipsia scraper: ${providerValue}`);

    const cached = this.moduleCache.get(providerValue);
    if (
      cached &&
      Date.now() - cached.loadedAt < REFRESH_INTERVAL_MS &&
      cached.version === meta.version
    ) {
      return cached.getStreams;
    }

    const res = await this.http.get(meta.filename, { responseType: 'text', timeout: 10000 });
    const code = String(res.data || '');
    const mod = { exports: {} };
    const quietConsole = process.env.VEGA_DEBUG === '1'
      ? console
      : { log: () => {}, info: () => {}, debug: () => {}, warn: () => {}, error: () => {} };

    const sandbox = {
      module: mod,
      exports: mod.exports,
      fetch: (...args) => globalThis.fetch(...args),
      console: quietConsole,
      Buffer,
      URL,
      URLSearchParams,
      AbortController,
      AbortSignal,
      TextEncoder,
      TextDecoder,
      atob,
      btoa,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    sandbox.globalThis = sandbox;
    sandbox.global = sandbox;

    vm.runInNewContext(code, sandbox, {
      filename: `eclipsia/${meta.rawId}.js`,
      timeout: 5000,
    });

    const getStreams =
      (mod.exports && typeof mod.exports.getStreams === 'function' && mod.exports.getStreams) ||
      (typeof sandbox.getStreams === 'function' && sandbox.getStreams) ||
      null;

    if (!getStreams) {
      throw new Error(`No getStreams() export in ${meta.rawId}`);
    }

    this.moduleCache.set(providerValue, {
      getStreams,
      version: meta.version,
      loadedAt: Date.now(),
    });
    return getStreams;
  }

  async fetchStreams(providerValue, tmdbId, mediaType, season, episode) {
    const meta = this.getProviderMeta(providerValue);
    if (!meta || meta.disabled || !tmdbId) return [];

    const nuvioType = mediaType === 'series' ? 'tv' : 'movie';
    if (!meta.supportedTypes.includes(nuvioType)) return [];

    const start = Date.now();
    try {
      const getStreams = await this.loadScraper(providerValue);
      const timerRef = {};
      const res = await Promise.race([
        Promise.resolve().then(() =>
          getStreams(String(tmdbId), nuvioType, season || undefined, episode || undefined)
        ),
        new Promise((_, reject) => {
          timerRef.id = setTimeout(() => reject(new Error('timeout')), REQUEST_TIMEOUT_MS);
        }),
      ]).finally(() => {
        if (timerRef.id) clearTimeout(timerRef.id);
      });

      const list = Array.isArray(res) ? res : [];
      const normalized = [];
      for (const s of list) {
        if (!s) continue;
        const link = String(s.url || s.link || '').trim();
        if (!/^https?:\/\//i.test(link)) continue;
        const cleanName = stripZeroWidth(s.name || '');
        const cleanTitle = stripZeroWidth(s.title || '');
        const serverLabel = cleanName || cleanTitle || meta.displayName;
        const sizeLabel = stripZeroWidth(s.size || '');
        normalized.push({
          link,
          type: inferStreamType(link, s.type || s.format),
          server: serverLabel,
          titleHint: [cleanTitle || cleanName, sizeLabel].filter(Boolean).join(' '),
          quality: stripZeroWidth(s.quality || ''),
          tag: sizeLabel,
          headers: s.headers && typeof s.headers === 'object' ? s.headers : undefined,
          providerValue: meta.value,
          providerName: meta.displayName,
        });
      }
      this.recordHealth(providerValue, true, Date.now() - start);
      return normalized;
    } catch (err) {
      this.recordHealth(providerValue, false, Date.now() - start, err.message);
      console.warn(`[Eclipsia] ${meta.rawId} failed:`, err.message);
      return [];
    }
  }
}

module.exports = {
  EclipsiaLoader,
  stripZeroWidth,
};
