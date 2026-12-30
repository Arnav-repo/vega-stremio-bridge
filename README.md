# ⚡ Vega Stremio Bridge (CNCVerse-style)

A zero-database, mobile-first **Stremio & Nuvio Addon Bridge** for [Vega Providers](https://github.com/Zenda-Cross/vega-providers) (`Zenda-Cross/vega-providers`).

## Features
- **CNCVerse-style Dark Web Dashboard** — optimized for phones
- **Multi-Profile Hub** — each profile produces an independent HTTPS addon URL (stateless base64url config inside `/c/<token>/manifest.json`, so settings never wipe on restart!)
- **Auto-Syncing Provider Loader** — pulls `manifest.json`, `urls.json`, and `dist/<provider>/*.js` straight from GitHub (refreshes every 4 hours, no restart needed)
- **Universal IMDb Matching (`tt...`)** + **Vega Provider Catalogs & Search**
- **Quality, Size, CAM Block, Language & Stream Limits**
- **Stream Formatter Presets** with live preview
- **Optional Signed Media/HLS Proxy** with SSRF protection

## Zero Credit Card, Zero PC Hosting Options

### Option 1: Render.com (Easiest — No Card!)
1. Go to [render.com](https://render.com) on your phone and **Sign in with GitHub**.
2. Tap **New → Web Service** (do **not** choose Blueprint, use direct Web Service).
3. Select this GitHub repo (`vega-stremio-bridge`).
4. Set:
   - **Runtime:** Node
   - **Build Command:** `npm install --omit=dev`
   - **Start Command:** `node server.js`
   - **Instance Type:** **Free**
5. Tap **Create Web Service**. After ~2 min you get a live HTTPS URL like `https://vega-stremio-bridge.onrender.com`.
6. *(Optional 24/7 keep-alive)*: Add your `https://<your-app>.onrender.com/health` URL to free **UptimeRobot** or **cron-job.org** every 14 minutes so it never sleeps!

### Option 2: Hugging Face Spaces (Most Powerful — 2 vCPU / 16 GB RAM Free, No Card!)
1. Create a free account at [huggingface.co](https://huggingface.co) on your phone.
2. Create a **New Space** → SDK: **Docker** (Blank) → **Public**.
3. Push/upload these files (the included `Dockerfile` uses port `7860` automatically).
4. Add this YAML block to the top of `README.md` inside your Space:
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
5. Open `https://<your-username>-<space-name>.hf.space` and tap **Install in Stremio**!

### Option 3: Termux on Android (Local, Zero Cloud!)
```bash
pkg install nodejs git
git clone <your-repo-url>
cd vega-stremio-bridge
npm install --omit=dev
PORT=8080 node server.js
```
Open `http://localhost:8080` in Chrome or paste `http://127.0.0.1:8080/manifest.json` in Nuvio / Stremio.

## Environment Variables (Optional)
- `PORT` — Server port (default `8080`, Docker uses `7860`)
- `VEGA_REPO` — GitHub repo (`owner/repo`, default `Zenda-Cross/vega-providers`)
- `VEGA_BRANCH` — Branch name (default `main`)
- `VEGA_REFRESH_MS` — Auto-sync interval in ms (default 4 hours)
- `FLARESOLVERR_URL` — Optional FlareSolverr URL for Cloudflare-protected providers
- `PROXY_SECRET` — HMAC secret for signed `/proxy/*` URLs
