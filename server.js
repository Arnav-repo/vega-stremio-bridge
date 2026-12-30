'use strict';

const path = require('path');
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { VegaLoader } = require('./src/vegaLoader');
const {
  DEFAULT_CONFIG,
  FORMATTER_PRESETS,
  encodeConfig,
  decodeConfig,
  sanitizeCncverseUrl,
} = require('./src/config');
const {
  buildManifest,
  handleCatalog,
  handleMeta,
  handleStream,
  parseExtraString,
} = require('./src/stremioHandlers');
const { registerProxyRoutes, assertSafePublicUrl } = require('./src/proxy');
const { ProfileStore, isValidProfileId } = require('./src/profileStore');

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');

const app = express();
app.set('trust proxy', true);
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '1mb' }));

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
  res.json(data);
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

// Live Profile APIs (same permanent URL — just like CNCVerse!)
app.get('/api/profiles/:profileId', (req, res) => {
  if (!isValidProfileId(req.params.profileId)) {
    return res.status(400).json({ error: 'Invalid profile ID' });
  }
  const rec = profileStore.getProfile(req.params.profileId);
  if (!rec) return res.status(404).json({ error: 'Profile not found' });
  const baseUrl = getPublicBaseUrl(req);
  const manifestUrl = `${baseUrl}/p/${rec.id}/manifest.json`;
  sendJson(res, {
    id: rec.id,
    config: rec.config,
    updatedAt: rec.updatedAt,
    manifestUrl,
    stremioUrl: manifestUrl.replace(/^https?:\/\//i, 'stremio://'),
  }, 0);
});

app.post('/api/profiles', (req, res) => {
  const { id, editKey, config } = req.body || {};
  const created = profileStore.createProfile(config || req.body || DEFAULT_CONFIG, id, editKey);
  const baseUrl = getPublicBaseUrl(req);
  const manifestUrl = `${baseUrl}/p/${created.id}/manifest.json`;
  res.status(201).json({
    id: created.id,
    editKey: created.editKey,
    config: created.config,
    updatedAt: created.updatedAt,
    manifestUrl,
    stremioUrl: manifestUrl.replace(/^https?:\/\//i, 'stremio://'),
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
  const manifestUrl = `${baseUrl}/p/${result.profile.id}/manifest.json`;
  res.json({
    ok: true,
    restored: Boolean(result.restored),
    id: result.profile.id,
    editKey: result.profile.editKey || undefined,
    config: result.profile.config,
    updatedAt: result.profile.updatedAt,
    manifestUrl,
    stremioUrl: manifestUrl.replace(/^https?:\/\//i, 'stremio://'),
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

// Test CNCVerse manifest URL reachability (with SSRF protection)
app.post('/api/check-cncverse', async (req, res) => {
  const clean = sanitizeCncverseUrl(req.body && req.body.url);
  if (!clean) {
    return res.status(400).json({ error: 'Invalid CNCVerse URL' });
  }
  const manifestUrl = /\/manifest\.json$/i.test(clean) ? clean : `${clean}/manifest.json`;
  try {
    const safeUrl = await assertSafePublicUrl(manifestUrl);
    const resp = await axios.get(safeUrl, {
      timeout: 10000,
      headers: { Accept: 'application/json', 'User-Agent': 'VegaBridge/1.0' },
    });
    const m = resp.data;
    if (!m || typeof m !== 'object' || !m.id) {
      return res.status(400).json({ error: 'Valid Stremio manifest not returned' });
    }
    res.json({
      ok: true,
      name: m.name || 'CNCVerse Bridge',
      manifestUrl: safeUrl,
      catalogsCount: Array.isArray(m.catalogs) ? m.catalogs.length : 0,
    });
  } catch (err) {
    res.status(502).json({ error: `Cannot reach URL: ${err.message}` });
  }
});

// Legacy stateless encoder (kept for backward compatibility)
app.post('/api/encode', (req, res) => {
  const token = encodeConfig(req.body || {});
  const baseUrl = getPublicBaseUrl(req);
  const manifestUrl = `${baseUrl}/c/${token}/manifest.json`;
  const stremioUrl = manifestUrl.replace(/^https?:\/\//i, 'stremio://');
  res.json({ token, manifestUrl, stremioUrl });
});

// Optional signed media/HLS proxy
registerProxyRoutes(app, getPublicBaseUrl);

// Register Stremio Addon Protocol v3 routes (default, live /p/:profileId, and legacy /c/:cfg)
function registerAddonRoutes(prefix) {
  app.get(`${prefix}/manifest.json`, async (req, res) => {
    try {
      const { config, idKey, isLiveProfile } = resolveRequestConfig(req);
      const manifest = await buildManifest(loader, config, idKey);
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
      const { config } = resolveRequestConfig(req);
      const data = await handleMeta(loader, req.params.type, req.params.id, config);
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

registerAddonRoutes('');
registerAddonRoutes('/p/:profileId');
registerAddonRoutes('/c/:cfg');

// Serve CNCVerse-style mobile web configurator
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

(async () => {
  await profileStore.init();
  app.listen(PORT, HOST, () => {
    console.log(`Vega Stremio Bridge running at http://localhost:${PORT}`);
    // Warm up provider manifest on boot without blocking server start
    loader.sync().catch((err) => console.warn('[Boot] Initial sync deferred:', err.message));
    // Auto-refresh providers every 4 hours
    setInterval(() => {
      loader.sync(true).catch((err) => console.warn('[Cron] Refresh failed:', err.message));
    }, 4 * 60 * 60 * 1000).unref();
  });
})();
