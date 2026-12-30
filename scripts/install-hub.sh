#!/usr/bin/env bash
set -euo pipefail

# Self-hosted TailDeck Hub installer for any Linux VPS (Ubuntu / Debian / Arch / etc.)
# Usage:
#   ./scripts/install-hub.sh --domain https://taildeck.example.com [--port 4395] [--dir ~/taildeck-hub]

DOMAIN=""
PORT="4395"
HOST="127.0.0.1"
INSTALL_DIR="$HOME/taildeck-hub"

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --port) PORT="${2:-4395}"; shift 2 ;;
    --host) HOST="${2:-127.0.0.1}"; shift 2 ;;
    --dir) INSTALL_DIR="${2:-$HOME/taildeck-hub}"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 --domain https://taildeck.yourdomain.com [--port 4395] [--dir ~/taildeck-hub]"
      exit 0
      ;;
    *) echo "Unknown arg: $1"; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22.13 is required." >&2
  exit 1
fi

echo "==> Building TailDeck shared, web, and hub packages..."
cd "$REPO_DIR"
npm install --no-audit --no-fund
npm run build --workspace=shared
npm run build --workspace=web
npm run build --workspace=hub

echo "==> Installing runtime bundle into $INSTALL_DIR ..."
mkdir -p "$INSTALL_DIR/shared" "$INSTALL_DIR/hub" "$INSTALL_DIR/web"
cp "$REPO_DIR/package.json" "$INSTALL_DIR/"
cp "$REPO_DIR/shared/package.json" "$INSTALL_DIR/shared/"
cp -R "$REPO_DIR/shared/dist" "$INSTALL_DIR/shared/"
cp "$REPO_DIR/hub/package.json" "$INSTALL_DIR/hub/"
cp -R "$REPO_DIR/hub/dist" "$INSTALL_DIR/hub/"
cp -R "$REPO_DIR/web/dist" "$INSTALL_DIR/web/"

node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const pkg = JSON.parse(fs.readFileSync(p, "utf8"));
  pkg.workspaces = ["shared", "hub"];
  fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
' "$INSTALL_DIR/package.json"

cd "$INSTALL_DIR"
npm install --omit=dev --no-audit --no-fund
chmod +x "$INSTALL_DIR/hub/dist/cli.js"

NODE_BIN="$(command -v node)"
CURRENT_USER="$(id -un)"

if command -v systemctl >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  echo "==> Installing systemd unit taildeck-hub.service ..."
  sudo tee /etc/systemd/system/taildeck-hub.service >/dev/null <<EOF
[Unit]
Description=TailDeck Hub Multi-Machine Gateway
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
User=${CURRENT_USER}
WorkingDirectory=${INSTALL_DIR}
Environment=TAILDECK_HUB_HOST=${HOST}
Environment=TAILDECK_HUB_PORT=${PORT}
Environment=TAILDECK_HUB_PUBLIC_URL=${DOMAIN}
ExecStart=${NODE_BIN} ${INSTALL_DIR}/hub/dist/cli.js start
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  sudo ln -sf "$INSTALL_DIR/hub/dist/cli.js" /usr/local/bin/taildeck-hub
  sudo systemctl daemon-reload
  sudo systemctl enable --now taildeck-hub.service
  sleep 2
  systemctl is-active taildeck-hub.service || true
else
  echo "Note: passwordless sudo/systemd not available; start manually with:"
  echo "  TAILDECK_HUB_PUBLIC_URL='$DOMAIN' TAILDECK_HUB_PORT='$PORT' node $INSTALL_DIR/hub/dist/cli.js start"
fi

echo ""
echo "==> TailDeck Hub ready! Reverse-proxy examples:"
echo "  1) Cloudflare Tunnel (recommended, zero open ports):"
echo "     Route your subdomain -> http://${HOST}:${PORT}"
echo "  2) Caddy:"
echo "     taildeck.yourdomain.com { reverse_proxy ${HOST}:${PORT} }"
echo "  3) Nginx:"
echo "     proxy_pass http://${HOST}:${PORT}; (with WebSocket Upgrade headers)"
echo ""
echo "==> Generate a one-time pairing code for the universal Android APK:"
echo "  taildeck-hub pair"
