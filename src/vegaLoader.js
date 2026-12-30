'use strict';

const vm = require('vm');
const crypto = require('crypto');
const urlMod = require('url');
const querystring = require('querystring');
const util = require('util');
const axios = require('axios');
const cheerio = require('cheerio');

const DEFAULT_REPO = process.env.VEGA_REPO || 'Zenda-Cross/vega-providers';
const DEFAULT_BRANCH = process.env.VEGA_BRANCH || 'main';
const REFRESH_INTERVAL_MS = parseInt(process.env.VEGA_REFRESH_MS || '', 10) || 4 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = parseInt(process.env.VEGA_HTTP_TIMEOUT_MS || '', 10) || 12000;
const FLARESOLVERR_URL = (process.env.FLARESOLVERR_URL || '').trim().replace(/\/+$/, '');

const COMMON_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
};

const SAFE_REQUIRE = {
  axios,
  cheerio,
  crypto,
  buffer: require('buffer'),
  url: urlMod,
  querystring,
  util,
};

function createKvStore(namespace) {
  const store = new Map();
  return {
    async get(key) {
      return store.get(`${namespace}:${key}`);
    },
    async set(key, value) {
      store.set(`${namespace}:${key}`, value);
    },
    async delete(key) {
      return store.delete(`${namespace}:${key}`);
    },
    async keys() {
      const prefix = `${namespace}:`;
      return [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length));
    },
    async clear() {
      const prefix = `${namespace}:`;
      for (const k of [...store.keys()]) {
        if (k.startsWith(prefix)) store.delete(k);
      }
    },
  };
}

class VegaLoader {
  constructor(options = {}) {
    this.repo = options.repo || DEFAULT_REPO;
    this.branch = options.branch || DEFAULT_BRANCH;
    this.rawBase = `https://raw.githubusercontent.com/${this.repo}/refs/heads/${this.branch}`;
    this.manifest = [];
    this.manifestMap = new Map();
    this.urls = {};
    this.moduleCache = new Map(); // key: `${provider}:${file}` -> { exports, loadedAt, version }
    this.catalogMetaCache = new Map(); // key: provider -> { catalog, genres, loadedAt }
    this.providerHealth = new Map(); // key: provider -> { status, lastError, lastOkAt, lastLatencyMs }
    this.lastSyncAt = 0;
    this.syncPromise = null;
    this.sharedGlobal = {
      __vegaProviderBaseUrlCache__: { expiresAt: 0 },
    };
    this.kvStores = new Map();

    // Pre-configured axios instance with sensible timeout so slow sites don't hang Stremio
    this.http = axios.create({
      timeout: REQUEST_TIMEOUT_MS,
      maxRedirects: 5,
      headers: { ...COMMON_HEADERS },
    });
  }

  getProviderRawUrl(relPath) {
    return `${this.rawBase}/${relPath.replace(/^\/+/, '')}`;
  }

  async sync(force = false) {
    const stale = Date.now() - this.lastSyncAt > REFRESH_INTERVAL_MS;
    if (!force && this.manifest.length > 0 && !stale) {
      return this.manifest;
    }
    if (this.syncPromise) return this.syncPromise;

    this.syncPromise = (async () => {
      try {
        const [manifestRes, urlsRes] = await Promise.all([
          this.http.get(this.getProviderRawUrl('manifest.json'), { timeout: 10000 }),
          this.http.get(this.getProviderRawUrl('urls.json'), { timeout: 10000 }).catch(() => ({ data: {} })),
        ]);

        const rawList = Array.isArray(manifestRes.data) ? manifestRes.data : [];
        const providers = rawList.filter(
          (item) => item && item.type !== 'source' && item.value && /^[a-zA-Z0-9_-]+$/.test(item.value)
        );

        const nextMap = new Map();
        const prevMap = this.manifestMap;
        for (const p of providers) {
          nextMap.set(p.value, {
            value: p.value,
            displayName: p.display_name || p.value,
            version: String(p.version || '1.0'),
            icon: p.icon || '',
            type: p.type || 'global',
            disabled: Boolean(p.disabled),
            hasSettings: Boolean(p.hasSettings),
          });
          // Invalidate module cache if upstream version bumped
          const prev = prevMap.get(p.value);
          if (prev && prev.version !== String(p.version || '1.0')) {
            for (const key of [...this.moduleCache.keys()]) {
              if (key.startsWith(`${p.value}:`)) this.moduleCache.delete(key);
            }
            this.catalogMetaCache.delete(p.value);
          }
        }

        if (urlsRes && urlsRes.data && typeof urlsRes.data === 'object') {
          this.urls = urlsRes.data;
          this.sharedGlobal.__vegaProviderBaseUrlCache__ = {
            data: urlsRes.data,
            expiresAt: Date.now() + 60 * 60 * 1000,
          };
        }

        this.manifest = [...nextMap.values()];
        this.manifestMap = nextMap;
        this.lastSyncAt = Date.now();
        console.log(`[VegaLoader] Synced ${this.manifest.length} providers (${this.getEnabledProviders().length} enabled) from ${this.repo}`);
        return this.manifest;
      } catch (err) {
        console.error('[VegaLoader] Sync failed:', err.message);
        if (this.manifest.length > 0) return this.manifest;
        throw err;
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

  createProviderContext(providerValue, config = null) {
    const cncUrl =
      providerValue === 'cncverse' && config && config.cncverseUrl
        ? String(config.cncverseUrl).trim()
        : '';
    const nsKey = cncUrl
      ? `${providerValue}:${crypto.createHash('sha1').update(cncUrl).digest('hex').slice(0, 10)}`
      : providerValue;

    if (!this.kvStores.has(nsKey)) {
      this.kvStores.set(nsKey, createKvStore(nsKey));
    }
    const baseStore = this.kvStores.get(nsKey);
    const kvStore =
      providerValue === 'cncverse'
        ? {
            async get(key) {
              if (key === 'cncverse_bridgeUrl') return cncUrl;
              if (key === 'cncverse_lookupTitles') return false;
              if (key === 'cncverse_resolutions') {
                const qs = config && Array.isArray(config.qualities) ? config.qualities : [];
                return qs.map((q) => String(q).replace(/p$/i, '')).filter(Boolean);
              }
              if (key === 'cncverse_hideCatalogs') return [];
              return baseStore.get(key);
            },
            async set(key, value) {
              if (key === 'cncverse_bridgeUrl' || key === 'cncverse_resolutions' || key === 'cncverse_lookupTitles') {
                return;
              }
              return baseStore.set(key, value);
            },
            async delete(key) {
              return baseStore.delete(key);
            },
            async keys() {
              return baseStore.keys();
            },
            async clear() {
              return baseStore.clear();
            },
          }
        : baseStore;

    const self = this;

    // Optional FlareSolverr bridge when FLARESOLVERR_URL is set
    const openWebView = async (targetUrl) => {
      if (FLARESOLVERR_URL) {
        try {
          const res = await self.http.post(
            `${FLARESOLVERR_URL}/v1`,
            { cmd: 'request.get', url: targetUrl, maxTimeout: 30000 },
            { timeout: 35000 }
          );
          const sol = res.data && res.data.solution;
          if (sol) {
            const cookieMap = {};
            const cookies = (sol.cookies || [])
              .map((c) => {
                cookieMap[c.name] = c.value;
                return `${c.name}=${c.value}`;
              })
              .join('; ');
            return {
              html: sol.response || '',
              cookies,
              cookieMap,
              userAgent: sol.userAgent || COMMON_HEADERS['User-Agent'],
              url: sol.url || targetUrl,
            };
          }
        } catch (err) {
          throw new Error(`FlareSolverr failed for ${providerValue}: ${err.message}`);
        }
      }
      throw new Error(
        `Provider "${providerValue}" needs an interactive WebView/Cloudflare challenge (unsupported on headless server without FLARESOLVERR_URL).`
      );
    };

    return {
      axios: this.http,
      cheerio,
      commonHeaders: { ...COMMON_HEADERS },
      getBaseUrl: async (key) => {
        if (this.urls[key]?.url) return this.urls[key].url;
        const lower = String(key || '').toLowerCase();
        for (const [k, v] of Object.entries(this.urls)) {
          if (k.toLowerCase() === lower && v?.url) return v.url;
        }
        return '';
      },
      openWebView,
      kvStore,
      getCookies: async () => ({}),
    };
  }

  compileBundle(code, filename) {
    const mod = { exports: {} };
    const providerConsole = process.env.VEGA_DEBUG === '1'
      ? console
      : {
          log: () => {},
          info: () => {},
          debug: () => {},
          warn: (...args) => console.warn(...args),
          error: (...args) => console.error(...args),
        };
    const sandbox = {
      module: mod,
      exports: mod.exports,
      require: (id) => {
        if (Object.prototype.hasOwnProperty.call(SAFE_REQUIRE, id)) {
          return SAFE_REQUIRE[id];
        }
        throw new Error(`Module "${id}" is not allowed inside Vega provider bundle`);
      },
      console: providerConsole,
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
      fetch: (...args) => globalThis.fetch(...args),
      providerGlobal: this.sharedGlobal,
    };
    sandbox.globalThis = sandbox;
    sandbox.global = sandbox;

    vm.runInNewContext(code, sandbox, {
      filename,
      timeout: 5000,
    });
    return mod.exports;
  }

  async loadModule(providerValue, moduleName) {
    if (!/^[a-zA-Z0-9_-]+$/.test(providerValue)) {
      throw new Error(`Invalid provider name: ${providerValue}`);
    }
    if (!['catalog', 'posts', 'meta', 'episodes', 'stream'].includes(moduleName)) {
      throw new Error(`Invalid module name: ${moduleName}`);
    }

    const cacheKey = `${providerValue}:${moduleName}`;
    const meta = this.getProviderMeta(providerValue);
    const cached = this.moduleCache.get(cacheKey);
    if (
      cached &&
      Date.now() - cached.loadedAt < REFRESH_INTERVAL_MS &&
      (!meta || cached.version === meta.version)
    ) {
      return cached.exports;
    }

    const fileUrl = this.getProviderRawUrl(`dist/${providerValue}/${moduleName}.js`);
    const res = await this.http.get(fileUrl, { responseType: 'text', timeout: 10000 });
    const compiled = this.compileBundle(String(res.data), `${providerValue}/${moduleName}.js`);
    this.moduleCache.set(cacheKey, {
      exports: compiled,
      loadedAt: Date.now(),
      version: meta ? meta.version : 'unknown',
    });
    return compiled;
  }

  async getProviderCatalogInfo(providerValue, config = null) {
    const cncUrl =
      providerValue === 'cncverse' && config && config.cncverseUrl
        ? String(config.cncverseUrl).trim()
        : '';
    const cacheKey = cncUrl
      ? `${providerValue}:${crypto.createHash('sha1').update(cncUrl).digest('hex').slice(0, 10)}`
      : providerValue;
    const cached = this.catalogMetaCache.get(cacheKey);
    if (cached && Date.now() - cached.loadedAt < REFRESH_INTERVAL_MS) {
      return cached;
    }
    try {
      const mod = await this.loadModule(providerValue, 'catalog');
      const ctx = this.createProviderContext(providerValue, config);
      const rawCatalog =
        typeof mod.catalog === 'function' ? await mod.catalog({ providerContext: ctx }) : mod.catalog;
      const rawGenres =
        typeof mod.genres === 'function' ? await mod.genres({ providerContext: ctx }) : mod.genres;
      const catalogList = Array.isArray(rawCatalog) ? rawCatalog : [];
      const info = {
        catalog: catalogList,
        genres: Array.isArray(rawGenres) ? rawGenres : [],
        loadedAt: Date.now(),
      };
      const isSetupError =
        catalogList.length === 1 && String(catalogList[0]?.filter || '').includes('__setup__');
      if (!isSetupError) {
        this.catalogMetaCache.set(cacheKey, info);
      }
      return info;
    } catch {
      return { catalog: [{ title: 'Latest', filter: '' }], genres: [], loadedAt: Date.now() };
    }
  }

  async runWithTimeout(fn, timeoutMs = REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = {
  VegaLoader,
  COMMON_HEADERS,
  REFRESH_INTERVAL_MS,
};
