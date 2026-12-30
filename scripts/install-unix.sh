#!/usr/bin/env bash
set -euo pipefail

# Works on macOS, Ubuntu, Debian, CachyOS, and Arch Linux
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

echo "==> Checking Node.js..."
node -v

echo "==> Installing dependencies & building TailDeck..."
npm install --no-audit --no-fund
npm run build

mkdir -p "$HOME/.local/bin"
ln -sf "$REPO_DIR/server/dist/cli.js" "$HOME/.local/bin/taildeck"
chmod +x "$REPO_DIR/server/dist/cli.js"

echo ""
echo "Installed CLI: $HOME/.local/bin/taildeck"
echo "Run now:       taildeck start"
echo "Auto-start:    taildeck service install"
