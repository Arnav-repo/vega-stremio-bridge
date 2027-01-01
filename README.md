<div align="center">
  <img src="public/bridge-logo.png" alt="Vega Stremio Bridge Logo" width="110" />
  <h1>Vega Stremio Bridge</h1>
  <p>A zero-database, mobile-first <strong>Stremio &amp; Nuvio Addon Bridge</strong> that serves <strong>Vega Providers</strong> and <strong>Eclipsia</strong> as two separate live-sync addons — optimized for <strong>Android Termux</strong> (fastest, Indian IP, ₹0) and free cloud hosting.</p>
</div>

---

## Quick Start: Termux on Android (Recommended — ₹0, No Card, Fastest!)

Running directly on your phone gives you **CNCVerse-style local speed** (multi-core CPU, residential IP, persistent `data/profiles.json`, zero cloud cold starts, and zero rate limits on `127.0.0.1`).

### 1. Install Termux
Download official **Termux** from **F-Droid** or **GitHub Releases** *(avoid the outdated Play Store build)*.

### 2. One-Line Setup
Open Termux, paste this command, and press **Enter**:
```bash
pkg update -y && pkg upgrade -y && pkg install -y nodejs git && git clone https://github.com/Arnav-repo/vega-stremio-bridge.git && cd vega-stremio-bridge && bash termux-setup.sh
```
*(If Termux asks any `[Y/n]` or config question during upgrade, just press **Enter**.)*

### 3. Everyday Commands (created automatically)
| Command | What it does |
| :--- | :--- |
| `start` | Start phone-only safe mode (`HOST=127.0.0.1`, wake-lock ON) |
| `vega-tv` | Start for Wi-Fi / Hotspot TV (`HOST=0.0.0.0`, prints LAN URL) |
| `vega-update` | Safely pull latest GitHub updates (`data/profiles.json` untouched) |
| **Notification → `EXIT`** | Cleanly stop server & release wake-lock (or press `Ctrl + C`) |

### 4. Add to Nuvio / Stremio
Open Chrome → **`http://127.0.0.1:8080`**, pick your providers (**keep Proxy OFF** for fastest direct CDN playback), and tap **Save**.
- **Vega:** `http://127.0.0.1:8080/vega/manifest.json` *(or your permanent `/p/<id>/vega/manifest.json`)*
- **Eclipsia:** `http://127.0.0.1:8080/eclipsia/manifest.json` *(or your permanent `/p/<id>/eclipsia/manifest.json`)*

### 5. Recommended Android / Jio 5G Tips
- **Battery:** `Settings → Apps → Termux → Battery → Unrestricted` (lock Termux in Recents while watching; safe to exit/swipe after you're done).
- **Jio 5G DNS:** If any streaming site times out, set **Private DNS** to **`one.one.one.one`** (Cloudflare) in phone Settings.
- **Already installed earlier?** Just run:
  ```bash
  cd ~/vega-stremio-bridge && git pull && bash termux-setup.sh
  ```

---

## Auto-Tuned Runtime Performance (Termux vs Cloud)

The bridge automatically detects Termux (`TERMUX_VERSION` / `PREFIX`) and tunes concurrency without needing manual config:

| Setting | Termux (Phone CPU) | Cloud (Render Free `0.1 vCPU`) |
| :--- | :---: | :---: |
| `ECLIPSIA_CONCURRENCY` | **`8`** | `4` |
| `VEGA_CONCURRENCY` | **`6`** | `3` |
| `VEGA_LINK_CONCURRENCY` | **`6`** | `4` |
| `PROBE_CONCURRENCY` | **`16`** | `10` |
| `MAX_PROBED_STREAMS` | **`40`** | `32` |
| Speed test (`256 KB`) + Eclipsia dead-link check | **ON (`⚡ MB/s` / `🐢 KB/s`)** | OFF (saves cloud bandwidth) |
| Loopback (`127.0.0.1`) rate limit | **Exempt** | Limited per IP |
| Profile storage | **Persistent phone disk** | Ephemeral (unless Gist/Upstash set) |

---

## Features

- **Two Dedicated Addons, One Dashboard**
  - **Vega** — powered by [Zenda-Cross/vega-providers](https://github.com/Zenda-Cross/vega-providers) (catalogs, search, meta & streams) with custom branding
  - **Eclipsia** — powered by [Eclipsia Nuvio Plugins](https://plugin.eclipsia.dpdns.org/manifest.json) (stream-only scrapers with per-provider language badges)
- **Live-Sync Permanent URLs (`/p/<id>/...`)** — toggle providers or filters in the dashboard and changes sync automatically without reinstalling (`Cache-Control: no-store`, `editKey` lock). Stateless `/c/<token>/...` URLs are also supported.
- **Auto-Syncing Loaders** — refreshes Vega & Eclipsia manifests and provider scripts every 4 hours with no restart needed.
- **Smart Dead-Link Filter & Ranking** — removes confirmed-dead links (`404`/`410`, expired R2 `401`, Drive `"File not found"`) with a non-empty safety fallback, and ranks verified playable streams first (`ok → unknown → blocked`).
- **Concurrency Control & Abort Propagation** — `AsyncLocalStorage` + `AbortController` cancels timed-out Eclipsia fetches cleanly, deduplicates overlapping retry requests, and prevents partial timeouts from poisoning `emptyStreamCache`.
- **Fast Quality & Size Probing** — reads quality/size from stream metadata first and runs bounded parallel probes only when needed.
- **Optimized Proxy & Safety** — zero-dependency `gzip` JSON compression, per-IP rate limiting (loopback exempt, dedicated `600/min` bucket for signed `/proxy/*` routes), HTTP/HTTPS `keepAlive` agents, 5-minute DNS SSRF cache, and disconnect cleanup.

## Addon Endpoints

| Addon | Permanent Profile (Live-Sync) | Stateless Config | Default |
| :--- | :--- | :--- | :--- |
| **Vega** | `/p/<profileId>/vega/manifest.json` | `/c/<token>/vega/manifest.json` | `/vega/manifest.json` |
| **Eclipsia** | `/p/<profileId>/eclipsia/manifest.json` | `/c/<token>/eclipsia/manifest.json` | `/eclipsia/manifest.json` |

- Health check: `GET /health` *(reports `runtime: "termux" | "cloud"`)*

> **Note:** Bare `/manifest.json`, `/p/<id>/manifest.json`, and `/c/<token>/manifest.json` return `404` because **Vega** and **Eclipsia** are intentionally installed as two separate addons.

---

## Shareable Cloud Hosting: Render.com Free (No Card)

Use Render if you want a **public HTTPS link** to share with friends:
1. Sign in to [render.com](https://render.com) with GitHub.
2. Create **New → Web Service** and select your fork/copy of `vega-stremio-bridge`.
3. Set:
   - **Runtime:** `Node`
   - **Build Command:** `npm install --omit=dev`
   - **Start Command:** `node server.js`
   - **Instance Type:** `Free`
4. Click **Create Web Service**.
5. *(Optional 24/7 keep-alive)*: Ping `https://<your-app>.onrender.com/health` every 10–14 minutes via free **cron-job.org** or **UptimeRobot**.

*(Note: Free-tier cloud disks reset on redeploy unless you configure a free GitHub Secret Gist or Upstash Redis below. As of 2026, Hugging Face Docker Spaces require a paid PRO plan for new accounts.)*

---

## Environment Variables (All Optional)

### Server & Rate Limiting
| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `8080` | Server port (Docker uses `7860`) |
| `HOST` | `0.0.0.0` | Bind host (`start` shortcut sets `127.0.0.1`) |
| `PUBLIC_URL` | auto-detected | Public HTTPS origin for addon URLs & logos |
| `TERMUX_MODE` | auto-detected | Set `1` or `0` to force Termux/cloud tuning |
| `RATE_LIMIT_MAX` | `120` | General requests per minute per non-loopback IP |
| `RATE_LIMIT_STREAM_MAX` | `30` | `/stream/` and `/api/sync` requests per minute per IP |
| `RATE_LIMIT_PROXY_MAX` | `600` | Signed `/proxy/` requests per minute per IP |

### Provider Sources & Concurrency
| Variable | Default | Description |
| :--- | :--- | :--- |
| `VEGA_REPO` | `Zenda-Cross/vega-providers` | GitHub repo (`owner/repo`) for Vega providers |
| `VEGA_BRANCH` | `main` | Branch name for Vega providers |
| `VEGA_REFRESH_MS` | `14400000` (4h) | Vega auto-sync interval in ms |
| `VEGA_HTTP_TIMEOUT_MS` | `12000` | Vega upstream request timeout in ms |
| `VEGA_PROVIDER_BUDGET_MS` | `22000` | Max budget before stopping secondary candidate checks |
| `VEGA_CONCURRENCY` | `6` Termux / `3` Cloud | Concurrent Vega providers |
| `VEGA_LINK_CONCURRENCY` | `6` Termux / `4` Cloud | Concurrent links resolved per Vega provider |
| `ECLIPSIA_MANIFEST_URL` | `https://plugin.eclipsia.dpdns.org/manifest.json` | Manifest URL for Eclipsia scrapers |
| `ECLIPSIA_REFRESH_MS` | `14400000` (4h) | Eclipsia auto-sync interval in ms |
| `ECLIPSIA_TIMEOUT_MS` | `18000` | Eclipsia scraper timeout in ms |
| `ECLIPSIA_CONCURRENCY` | `8` Termux / `4` Cloud | Concurrent Eclipsia scrapers |
| `FLARESOLVERR_URL` | *(empty)* | Optional FlareSolverr URL for Cloudflare-protected Vega hosts |

### Persistent Profile Storage (Optional, for Cloud)
| Variable | Description |
| :--- | :--- |
| `PROFILE_GIST_ID` | Secret GitHub Gist ID containing `vega-bridge-profiles.json` (`{}`) |
| `PROFILE_GITHUB_TOKEN` | GitHub Classic Token with **`gist`** scope only |
| `UPSTASH_REDIS_REST_URL` | Alternative: Upstash Redis REST URL |
| `UPSTASH_REDIS_REST_TOKEN` | Alternative: Upstash Redis REST token |
| `UPSTASH_PROFILES_KEY` | Custom Redis key (default: `vega_bridge_profiles_v1`) |

### Proxy & Debugging
| Variable | Default | Description |
| :--- | :--- | :--- |
| `PROXY_SECRET` | random per boot | HMAC secret for signed `/proxy/*` URLs |
| `TURBO_CONNECTIONS` | `4` Termux / `2` Cloud | Parallel Range prefetch workers for `/proxy/turbo` (`1`–`6`) |
| `TURBO_CHUNK_BYTES` | `2097152` (2 MB) | Chunk size for `/proxy/turbo` (`512 KB`–`4 MB`) |
| `SPEED_SAMPLE_BYTES` | `524288` (512 KB) | Throughput sample size for Termux speed badges |
| `SPEED_SAMPLE_MS` | `1800` | Max ms window per speed probe sample |
| `VEGA_DEBUG` | *(off)* | Set `1` to enable verbose provider console logs |

---

## Known Limitations
- **Cloudflare-protected link hosts** (such as `vcloud.my` or `filebee.xyz`) require FlareSolverr or a residential browser session.
- **Keep Proxy OFF** unless a specific player ignores `proxyHeaders` — direct CDN playback is always faster.
- **Eclipsia sources (`ec_*`)** are stream-only and do not provide catalog rows.

## License
MIT
