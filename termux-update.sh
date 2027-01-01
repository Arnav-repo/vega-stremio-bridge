#!/data/data/com.termux/files/usr/bin/bash
set -e

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$REPO_DIR"

OLD_PKG_HASH=""
if [ -f package.json ]; then
  OLD_PKG_HASH="$(sha256sum package.json 2>/dev/null | awk '{print $1}' || true)"
fi

echo "==> Pulling latest updates (data/profiles.json is untouched)..."
git pull --ff-only origin main

NEW_PKG_HASH=""
if [ -f package.json ]; then
  NEW_PKG_HASH="$(sha256sum package.json 2>/dev/null | awk '{print $1}' || true)"
fi

if [ "$OLD_PKG_HASH" != "$NEW_PKG_HASH" ]; then
  echo "==> package.json changed — updating dependencies..."
  npm install --omit=dev --no-audit --no-fund
else
  echo "==> Dependencies already up to date."
fi

echo "==> Done! Type 'start' (or 'vega-tv') to run."
