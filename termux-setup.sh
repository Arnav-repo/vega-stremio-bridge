#!/data/data/com.termux/files/usr/bin/bash
set -e

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
BIN_DIR="${PREFIX:-/data/data/com.termux/files/usr}/bin"

echo "==> Updating Termux packages (fixes openssl/libcrypto mismatch)..."
pkg update -y
pkg upgrade -y

echo "==> Ensuring Node.js and Git are installed..."
command -v node >/dev/null 2>&1 || pkg install -y nodejs
command -v git >/dev/null 2>&1 || pkg install -y git

echo "==> Installing app dependencies..."
cd "$REPO_DIR"
npm install --omit=dev --no-audit --no-fund

# Shortcut 1: Phone-only safe mode (recommended for Jio 5G / public Wi-Fi)
cat > "$BIN_DIR/start" << EOF
#!/data/data/com.termux/files/usr/bin/bash
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock
cd "$REPO_DIR" && exec env HOST=127.0.0.1 node server.js
EOF
chmod +x "$BIN_DIR/start"

# Shortcut 2: Wi-Fi / Hotspot TV mode (binds to all local interfaces)
cat > "$BIN_DIR/vega-tv" << EOF
#!/data/data/com.termux/files/usr/bin/bash
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock
cd "$REPO_DIR" && exec env HOST=0.0.0.0 node server.js
EOF
chmod +x "$BIN_DIR/vega-tv"

# Shortcut 3: Safe 1-word updater (keeps data/profiles.json intact)
cat > "$BIN_DIR/vega-update" << EOF
#!/data/data/com.termux/files/usr/bin/bash
bash "$REPO_DIR/termux-update.sh"
EOF
chmod +x "$BIN_DIR/vega-update"

echo ""
echo "Setup complete! Shortcuts created:"
echo "  start        -> Start on phone only (http://127.0.0.1:8080)"
echo "  vega-tv      -> Start for Wi-Fi / Hotspot TV"
echo "  vega-update  -> Update repo safely (keeps saved profiles)"
echo ""
echo "Tip (Jio 5G): Set Private DNS to one.one.one.one and Termux Battery to Unrestricted."
