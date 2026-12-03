#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dst=${HERDR_APP_DIR:-$HOME/.config/herdr-app}
if [ -d "$dst" ]; then
  backup="$dst.bak-$(date +%Y%m%d-%H%M%S)"
  mv "$dst" "$backup"
  echo "Backed up $dst to $backup"
fi
mkdir -p "$(dirname "$dst")"
cp -R "$here/config" "$dst"
cp "$here/examples/shared.json" "$dst/shared.json"
echo "Installed to $dst. Restart Herdr."
