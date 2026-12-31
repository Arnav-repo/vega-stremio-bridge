<div align="center">
  <img src="public/bridge-logo.png" alt="Vega Stremio Bridge Logo" width="110" />
  <h1>Vega Stremio Bridge</h1>
  <p>A zero-database, mobile-first <strong>Stremio &amp; Nuvio Addon Bridge</strong> that serves <strong>Vega Providers</strong> and <strong>Eclipsia</strong> as two separate live-sync addons from one dashboard.</p>
</div>

---

## Features

- **Two Dedicated Addons, One Dashboard**
  - **Vega** — powered by [Zenda-Cross/vega-providers](https://github.com/Zenda-Cross/vega-providers) (catalogs, search, meta & streams) with custom branding
  - **Eclipsia** — powered by [Eclipsia Nuvio Plugins](https://plugin.eclipsia.dpdns.org/manifest.json) (stream-only scrapers with per-provider language badges)
- **Live-Sync Permanent URLs (`/p/<id>/...`)** — change providers, quality filters, or formatting in the dashboard and changes apply automatically without reinstalling the addon (`Cache-Control: no-store`, protected by an `editKey`). Stateless `/c/<token>/...` URLs are also supported.
- **Auto-Syncing Loaders** — automatically pulls updated manifests and provider scripts every 4 hours with no restart needed.
- **Multi-Server & Accurate Matching** — collects all backup servers/qualities, matches by IMDb ID (`tt...`) and Cinemeta → TMDB lookup for Eclipsia, guards against movie/series mismatches, and groups series properly by season & episode.
- **Fast Quality & Size Probing** — reads quality/size from stream metadata first and runs bounded parallel `HEAD`/`Range` probes only when missing.
- **Filters & Custom Formatter** — filter by quality, max size, CAM/HDTC tags, language badges, and stream limits, with live formatter preview presets.
- **Built-in Performance & Safety** — zero-dependency `gzip` JSON compression, per-IP rate limiting, and optional signed `/proxy/*` media/HLS proxy with SSRF protection.
- **Optional Persistent Profile Storage** — runs locally (`data/profiles.json`) with zero setup, or plug in a free **GitHub Secret Gist** or **Upstash Redis** DB so profiles persist across cloud redeploys.

## Addon Endpoints

| Addon | Permanent Profile (Live-Sync) | Stateless Config | Default |
| :--- | :--- | :--- | :--- |
| **Vega** | `/p/<profileId>/vega/manifest.json` | `/c/<token>/vega/manifest.json` | `/vega/manifest.json` |
| **Eclipsia** | `/p/<profileId>/eclipsia/manifest.json` | `/c/<token>/eclipsia/manifest.json` | `/eclipsia/manifest.json` |

- Health check: `GET /health`

> **Note:** Bare `/manifest.json`, `/p/<id>/manifest.json`, and `/c/<token>/manifest.json` are disabled (`404`) because **Vega** and **Eclipsia** are intentionally installed as two separate addons.

---

## Zero Credit Card, Zero PC Hosting Options

### Option 1: Render.com (Easiest — Free, No Card)
1. Go to [render.com](https://render.com) and **Sign in with GitHub**.
2. Create **New → Web Service** (direct Web Service, not Blueprint).
3. Select your fork/copy of `vega-stremio-bridge`.
4. Configure:
   - **Runtime:** `Node`
   - **Build Command:** `npm install --omit=dev`
   - **Start Command:** `node server.js`
   - **Instance Type:** `Free`
5. Click **Create Web Service**. After ~2 minutes, open your `https://<your-app>.onrender.com` URL and install **Vega** and/or **Eclipsia** in Nuvio or Stremio.
6. *(Optional 24/7 keep-alive)*: Ping `https://<your-app>.onrender.com/health` (or `https://<your-domain>/health`) every 10–14 minutes using a free monitor like **cron-job.org** or **UptimeRobot**.

### Option 2: Hugging Face Spaces (Docker — Free, No Card)
1. Create a free account at [huggingface.co](https://huggingface.co).
2. Create a **New Space** → SDK: **Docker** (Blank) → **Public**.
3. Push/upload this repo (the included `Dockerfile` uses port `7860`).
4. Add this YAML frontmatter to the top of `README.md` inside your Space:
   ```yaml
   ---
   title: Vega Bridge
   emoji: ⚡
   colorFrom: purple
   colorTo: cyan
   sdk: docker
   app_port: 7860
   ---
   ```
5. Open `https://<your-username>-<space-name>.hf.space` and install **Vega** / **Eclipsia**.

### Option 3: Termux on Android (Local, No Cloud)
```bash
pkg install nodejs git
git clone https://github.com/Arnav-repo/vega-stremio-bridge.git
cd vega-stremio-bridge
npm install --omit=dev
PORT=8080 node server.js
```
Open `http://localhost:8080` in your browser, or install:
- Vega: `http://127.0.0.1:8080/vega/manifest.json`
- Eclipsia: `http://127.0.0.1:8080/eclipsia/manifest.json`

---

## Environment Variables (All Optional)

### Server & Rate Limiting
| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `8080` | Server port (Docker uses `7860`) |
| `HOST` | `0.0.0.0` | Bind host |
| `PUBLIC_URL` | auto-detected | Public HTTPS origin used for addon URLs & logos (e.g. `https://<your-domain>`) |
| `RATE_LIMIT_MAX` | `120` | General requests per minute per IP |
| `RATE_LIMIT_STREAM_MAX` | `30` | `/stream/` and `/api/sync` requests per minute per IP |

### Provider Sources
| Variable | Default | Description |
| :--- | :--- | :--- |
| `VEGA_REPO` | `Zenda-Cross/vega-providers` | GitHub repo (`owner/repo`) for Vega providers |
| `VEGA_BRANCH` | `main` | Branch name for Vega providers |
| `VEGA_REFRESH_MS` | `14400000` (4h) | Vega auto-sync interval in ms |
| `VEGA_HTTP_TIMEOUT_MS` | `12000` | Vega upstream request timeout in ms |
| `ECLIPSIA_MANIFEST_URL` | `https://plugin.eclipsia.dpdns.org/manifest.json` | Manifest URL for Eclipsia scrapers |
| `ECLIPSIA_REFRESH_MS` | `14400000` (4h) | Eclipsia auto-sync interval in ms |
| `ECLIPSIA_TIMEOUT_MS` | `16000` | Eclipsia scraper timeout in ms |
| `FLARESOLVERR_URL` | *(empty)* | Optional FlareSolverr URL for Cloudflare-protected Vega hosts |

### Persistent Profile Storage (Optional)
If neither backend is set, profiles are stored locally in `data/profiles.json`.
| Variable | Description |
| :--- | :--- |
| `PROFILE_GIST_ID` | Secret GitHub Gist ID containing `vega-bridge-profiles.json` (`{}`) |
| `PROFILE_GITHUB_TOKEN` | GitHub Personal Access Token with **`gist`** scope only |
| `UPSTASH_REDIS_REST_URL` | Alternative: Upstash Redis REST URL |
| `UPSTASH_REDIS_REST_TOKEN` | Alternative: Upstash Redis REST token |
| `UPSTASH_PROFILES_KEY` | Custom Redis key (default: `vega_bridge_profiles_v1`) |

### Proxy & Debugging
| Variable | Default | Description |
| :--- | :--- | :--- |
| `PROXY_SECRET` | random per boot | HMAC secret for signed `/proxy/*` URLs (set a fixed value so links survive restarts) |
| `VEGA_DEBUG` | *(off)* | Set to `1` to enable verbose provider console logs |

---

## Known Limitations
- **Cloudflare-protected link hosts** (such as `vcloud.my` or `one.vegadrive.me`) can block datacenter/cloud server IPs unless bypassed via FlareSolverr or run directly on a residential IP.
- **Free-tier ephemeral storage**: on platforms like Render Free without Gist/Upstash configured, `data/profiles.json` resets on redeploy. Re-opening your dashboard once automatically re-syncs your saved browser profile back to the same permanent URL.
- **Eclipsia sources (`ec_*`)** are stream-only and do not provide catalog rows.

## License
MIT
