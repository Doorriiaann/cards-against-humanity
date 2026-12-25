#!/usr/bin/env bash
# Packs the game into install.sh. Run this after changing the game or the bundled pack.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
tar --sort=name --owner=0 --group=0 --mode=u=rwX,go=rX --mtime=2026-01-01 -c \
  game.js server.js import.js public packs/International* deploy/cards.service deploy/pangolin-site.service README.md | gzip -9n | base64 >"$tmp"
sed -e "/^@PAYLOAD@\$/{r $tmp" -e 'd}' deploy/install.template.sh >install.sh
chmod +x install.sh
bash -n install.sh
echo "Built install.sh ($(wc -c <install.sh) bytes)"
