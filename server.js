'use strict';

const path = require('path');
const zlib = require('zlib');
const express = require('express');
const cors = require('cors');
const { VegaLoader } = require('./src/vegaLoader');
const {
  DEFAULT_CONFIG,
  FORMATTER_PRESETS,
  encodeConfig,
  decodeConfig,
} = require('./src/config');
const {
  buildManifest,
  handleCatalog,
  handleMeta,
  handleStream,
  parseExtraString,
} = require('./src/stremioHandlers');
const { registerProxyRoutes } = require('./src/proxy');
const { ProfileStore, isValidProfileId } = require('./src/profileStore');
const {
  IS_TERMUX,
  RUNTIME_NAME,
  isLoopbackIp,
  getLanIpv4Addresses,
} = require('./src/runtimeEnv');

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = Math.max(20, parseInt(process.env.RATE_LIMIT_MAX || '120', 10) || 120);
const RATE_LIMIT_STREAM_MAX = Math.max(10, parseInt(process.env.RATE_LIMIT_STREAM_MAX || '30', 10) || 30);
const RATE_LIMIT_PROXY_MAX = Math.max(120, parseInt(process.env.RATE_LIMIT_PROXY_MAX || '600', 10) || 600);

const app = express();
app.set('trust proxy', true);
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '1mb' }));

// Lightweight memory-safe per-IP rate limiter (protects Render Free CPU/RAM from abuse)
const rateBuckets = new Map();
const RATE_SKIP_RE = /^\/(?:health$|styles\.css$|app\.js$|bridge-logo\.png$|favicon\.ico$)/i;
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets.entries()) {
    if (now >= b.resetAt) rateBuckets.delete(k);
  }
}, 2 * 60 * 1000).unref();

app.use((req, res, next) => {
  if (RATE_SKIP_RE.test(req.path)) return next();
  const rawIp = String(req.headers['x-forwarded-for'] || req.ip || req.socket.remoteAddress || 'unknown');
  const ip = rawIp.split(',')[0].trim();
  if (isLoopbackIp(ip)) return next();
  const isProxy = req.path.startsWith('/proxy/');
  const isHeavy = !isProxy && (req.path.includes('/stream/') || req.path === '/api/sync');
  const bucketKey = `${isProxy ? 'p' : isHeavy ? 'h' : 'g'}:${ip}`;
  const limit = isProxy ? RATE_LIMIT_PROXY_MAX : isHeavy ? RATE_LIMIT_STREAM_MAX : RATE_LIMIT_MAX;
  const now = Date.now();
  let bucket = rateBuckets.get(bucketKey);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(bucketKey, bucket);
  }
  bucket.count += 1;
  if (bucket.count > limit) {
    const retrySec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retrySec));
    return res.status(429).json({
      error: `Too many requests. Please wait ${retrySec}s and try again.`,
    });
  }
  next();
});

const loader = new VegaLoader();
const profileStore = new ProfileStore();

function getPublicBaseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function sendJson(res, data, maxAgeSec = 120) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (maxAgeSec > 0) {
    res.setHeader('Cache-Control', `public, max-age=${maxAgeSec}`);
  } else {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  }
  const raw = Buffer.from(JSON.stringify(data), 'utf8');
  const acceptEnc = String((res.req && res.req.headers && res.req.headers['accept-encoding']) || '');
  if (raw.length >= 1024 && /\bgzip\b/i.test(acceptEnc)) {
    return zlib.gzip(raw, (err, gz) => {
      if (err) {
        return res.send(raw);
      }
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(gz.length));
      return res.end(gz);
    });
  }
  res.setHeader('Content-Length', String(raw.length));
  res.end(raw);
}

function resolveRequestConfig(req) {
  if (req.params.profileId) {
    const rec = profileStore.getProfile(req.params.profileId);
    return {
      config: rec ? rec.config : DEFAULT_CONFIG,
      idKey: req.params.profileId,
      isLiveProfile: true,
    };
  }
  if (req.params.cfg) {
    return {
      config: decodeConfig(req.params.cfg),
      idKey: req.params.cfg,
      isLiveProfile: false,
    };
  }
  return {
    config: DEFAULT_CONFIG,
    idKey: '',
    isLiveProfile: false,
  };
}

// Health check (great for UptimeRobot / cron-job.org keep-alive)
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    status: 'healthy',
    runtime: RUNTIME_NAME,
    providersTotal: loader.manifest.length,
    providersEnabled: loader.getEnabledProviders().length,
    profilesCount: profileStore.profiles.size,
    storageMode: profileStore.storageMode,
    lastSyncAt: loader.lastSyncAt ? new Date(loader.lastSyncAt).toISOString() : null,
    uptimeSec: Math.round(process.uptime()),
  });
});

// Dashboard APIs
app.get('/api/providers', async (_req, res) => {
  try {
    await loader.sync();
    sendJson(res, {
      repo: loader.repo,
      branch: loader.branch,
      lastSyncAt: loader.lastSyncAt,
      storageMode: profileStore.storageMode,
      providers: loader.getAllProviders(),
      defaults: DEFAULT_CONFIG,
      presets: FORMATTER_PRESETS,
    }, 60);
  } catch (err) {
    res.status(502).json({ error: `Failed to sync providers: ${err.message}` });
  }
});

app.post('/api/sync', async (_req, res) => {
  try {
    await loader.sync(true);
    res.json({
      ok: true,
      providersCount: loader.manifest.length,
      lastSyncAt: loader.lastSyncAt,
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Live Profile APIs (same permanent URL — updates apply without reinstalling!)
app.get('/api/profiles/:profileId', (req, res) => {
  if (!isValidProfileId(req.params.profileId)) {
    return res.status(400).json({ error: 'Invalid profile ID' });
  }
  const rec = profileStore.getProfile(req.params.profileId);
  if (!rec) return res.status(404).json({ error: 'Profile not found' });
  const baseUrl = getPublicBaseUrl(req);
  const manifestUrl = `${baseUrl}/p/${rec.id}/vega/manifest.json`;
  sendJson(res, {
    id: rec.id,
    config: rec.config,
    updatedAt: rec.updatedAt,
    manifestUrl,
    vegaManifestUrl: manifestUrl,
    stremioUrl: manifestUrl.replace(/^https?:\/\//i, 'stremio://'),
  }, 0);
});

app.post('/api/profiles', (req, res) => {
  const { id, editKey, config } = req.body || {};
  const created = profileStore.createProfile(config || req.body || DEFAULT_CONFIG, id, editKey);
  const baseUrl = getPublicBaseUrl(req);
  const vegaManifestUrl = `${baseUrl}/p/${created.id}/vega/manifest.json`;
  res.status(201).json({
    id: created.id,
    editKey: created.editKey,
    config: created.config,
    updatedAt: created.updatedAt,
    manifestUrl: vegaManifestUrl,
    vegaManifestUrl,
  });
});

app.put('/api/profiles/:profileId', (req, res) => {
  const editKey = req.headers['x-edit-key'] || (req.body && req.body.editKey) || '';
  const configInput = (req.body && req.body.config) ? req.body.config : req.body;
  const result = profileStore.updateProfile(req.params.profileId, configInput, editKey);
  if (result.error) {
    return res.status(result.status || 400).json({ error: result.error });
  }
  const baseUrl = getPublicBaseUrl(req);
  const vegaManifestUrl = `${baseUrl}/p/${result.profile.id}/vega/manifest.json`;
  res.json({
    ok: true,
    restored: Boolean(result.restored),
    id: result.profile.id,
    editKey: result.profile.editKey || undefined,
    config: result.profile.config,
    updatedAt: result.profile.updatedAt,
    manifestUrl: vegaManifestUrl,
    vegaManifestUrl,
  });
});

app.delete('/api/profiles/:profileId', (req, res) => {
  const editKey = req.headers['x-edit-key'] || '';
  const result = profileStore.deleteProfile(req.params.profileId, editKey);
  if (result.error) {
    return res.status(result.status || 400).json({ error: result.error });
  }
  res.json({ ok: true });
});

// Legacy stateless encoder (kept for backward compatibility)
app.post('/api/encode', (req, res) => {
  const token = encodeConfig(req.body || {});
  const baseUrl = getPublicBaseUrl(req);
  const vegaManifestUrl = `${baseUrl}/c/${token}/vega/manifest.json`;
  res.json({
    token,
    manifestUrl: vegaManifestUrl,
    vegaManifestUrl,
  });
});

// Optional signed media/HLS proxy
registerProxyRoutes(app, getPublicBaseUrl);

// Register Stremio Addon Protocol v3 routes (Vega providers only)
function registerAddonRoutes(prefix) {
  app.get(`${prefix}/manifest.json`, async (req, res) => {
    try {
      const { config, idKey, isLiveProfile } = resolveRequestConfig(req);
      const baseUrl = getPublicBaseUrl(req);
      const manifest = await buildManifest(loader, config, idKey, baseUrl);
      sendJson(res, manifest, isLiveProfile ? 0 : 300);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get(`${prefix}/catalog/:type/:id.json`, async (req, res) => {
    try {
      const { config, isLiveProfile } = resolveRequestConfig(req);
      const data = await handleCatalog(loader, req.params.type, req.params.id, {}, config);
      sendJson(res, data, isLiveProfile ? 60 : 300);
    } catch (err) {
      sendJson(res, { metas: [], error: err.message }, 30);
    }
  });

  app.get(`${prefix}/catalog/:type/:id/:extra.json`, async (req, res) => {
    try {
      const { config, isLiveProfile } = resolveRequestConfig(req);
      const extra = parseExtraString(req.params.extra);
      const data = await handleCatalog(loader, req.params.type, req.params.id, extra, config);
      sendJson(res, data, isLiveProfile ? 60 : 300);
    } catch (err) {
      sendJson(res, { metas: [], error: err.message }, 30);
    }
  });

  app.get(`${prefix}/meta/:type/:id.json`, async (req, res) => {
    try {
      const data = await handleMeta(loader, req.params.type, req.params.id);
      sendJson(res, data, 600);
    } catch (err) {
      sendJson(res, { meta: null, error: err.message }, 30);
    }
  });

  app.get(`${prefix}/stream/:type/:id.json`, async (req, res) => {
    try {
      const { config, isLiveProfile } = resolveRequestConfig(req);
      const baseUrl = getPublicBaseUrl(req);
      const data = await handleStream(loader, config, req.params.type, req.params.id, baseUrl);
      sendJson(res, data, isLiveProfile ? 0 : 120);
    } catch (err) {
      sendJson(res, { streams: [], error: err.message }, 30);
    }
  });

  // Redirect Stremio /configure link back to dashboard with active profile or token
  app.get(`${prefix}/configure`, (req, res) => {
    if (req.params.profileId) {
      return res.redirect(`/?profile=${encodeURIComponent(req.params.profileId)}`);
    }
    const cfgToken = req.params.cfg || '';
    res.redirect(cfgToken ? `/?cfg=${encodeURIComponent(cfgToken)}` : '/');
  });
}

// Explicit 410 notice for removed Eclipsia routes
app.all(['/eclipsia', '/eclipsia/*', '/p/:profileId/eclipsia', '/p/:profileId/eclipsia/*', '/c/:cfg/eclipsia', '/c/:cfg/eclipsia/*'], (_req, res) => {
  res.status(410).json({
    error: 'Eclipsia integration has been completely removed from this project at the owner\'s request. This bridge serves Vega providers (Zenda-Cross/vega-providers) only.',
  });
});

// Mount Vega addon endpoints (both /vega and root paths for compatibility)
registerAddonRoutes('/p/:profileId/vega');
registerAddonRoutes('/c/:cfg/vega');
registerAddonRoutes('/vega');
registerAddonRoutes('/p/:profileId');
registerAddonRoutes('/c/:cfg');
registerAddonRoutes('');

// Serve mobile web configurator
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

(async () => {
  await profileStore.init();
  app.listen(PORT, HOST, () => {
    console.log(`Vega Stremio Bridge (${RUNTIME_NAME}) running at http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`);
    if (IS_TERMUX) {
      console.log(`  Dashboard : http://127.0.0.1:${PORT}`);
      console.log(`  Vega      : http://127.0.0.1:${PORT}/vega/manifest.json`);
      if (HOST === '0.0.0.0') {
        const lanIps = getLanIpv4Addresses();
        if (lanIps.length > 0) {
          console.log(`  TV / WiFi : http://${lanIps[0]}:${PORT}`);
        }
      } else {
        console.log('  Tip       : Run "vega-tv" for Wi-Fi/Hotspot TV mode.');
      }
    }
    // Warm up Vega provider manifest on boot without blocking server start
    loader.sync().catch((err) => console.warn('[Boot] Initial sync deferred:', err.message));
    // Auto-refresh Vega providers every 4 hours
    setInterval(() => {
      loader.sync(true).catch((err) => console.warn('[Cron] Refresh failed:', err.message));
    }, 4 * 60 * 60 * 1000).unref();
  });
})();
