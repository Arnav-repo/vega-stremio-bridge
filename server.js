'use strict';

const path = require('path');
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

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');

const app = express();
app.set('trust proxy', true);
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '1mb' }));

const loader = new VegaLoader();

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
  }
  res.json(data);
}

// Health check (great for UptimeRobot / cron-job.org keep-alive)
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    status: 'healthy',
    providersTotal: loader.manifest.length,
    providersEnabled: loader.getEnabledProviders().length,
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

app.post('/api/encode', (req, res) => {
  const token = encodeConfig(req.body || {});
  const baseUrl = getPublicBaseUrl(req);
  const manifestUrl = `${baseUrl}/c/${token}/manifest.json`;
  const stremioUrl = manifestUrl.replace(/^https?:\/\//i, 'stremio://');
  res.json({ token, manifestUrl, stremioUrl });
});

// Optional signed media/HLS proxy
registerProxyRoutes(app, getPublicBaseUrl);

// Register Stremio Addon Protocol v3 routes (both default & /c/:cfg)
function registerAddonRoutes(prefix) {
  app.get(`${prefix}/manifest.json`, async (req, res) => {
    try {
      const cfgToken = req.params.cfg || '';
      const config = cfgToken ? decodeConfig(cfgToken) : DEFAULT_CONFIG;
      const manifest = await buildManifest(loader, config, cfgToken);
      sendJson(res, manifest, 300);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get(`${prefix}/catalog/:type/:id.json`, async (req, res) => {
    try {
      const data = await handleCatalog(loader, req.params.type, req.params.id, {});
      sendJson(res, data, 300);
    } catch (err) {
      sendJson(res, { metas: [], error: err.message }, 30);
    }
  });

  app.get(`${prefix}/catalog/:type/:id/:extra.json`, async (req, res) => {
    try {
      const extra = parseExtraString(req.params.extra);
      const data = await handleCatalog(loader, req.params.type, req.params.id, extra);
      sendJson(res, data, 300);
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
      const cfgToken = req.params.cfg || '';
      const config = cfgToken ? decodeConfig(cfgToken) : DEFAULT_CONFIG;
      const baseUrl = getPublicBaseUrl(req);
      const data = await handleStream(loader, config, req.params.type, req.params.id, baseUrl);
      sendJson(res, data, 120);
    } catch (err) {
      sendJson(res, { streams: [], error: err.message }, 30);
    }
  });

  // Redirect Stremio /configure link back to dashboard with current token
  app.get(`${prefix}/configure`, (req, res) => {
    const cfgToken = req.params.cfg || '';
    res.redirect(cfgToken ? `/?cfg=${encodeURIComponent(cfgToken)}` : '/');
  });
}

registerAddonRoutes('');
registerAddonRoutes('/c/:cfg');

// Serve CNCVerse-style mobile web configurator
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Vega Stremio Bridge running at http://localhost:${PORT}`);
  // Warm up provider manifest on boot without blocking server start
  loader.sync().catch((err) => console.warn('[Boot] Initial sync deferred:', err.message));
  // Auto-refresh providers every 4 hours
  setInterval(() => {
    loader.sync(true).catch((err) => console.warn('[Cron] Refresh failed:', err.message));
  }, 4 * 60 * 60 * 1000).unref();
});
