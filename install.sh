#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dst=${HERDR_APP_DIR:-$HOME/.config/herdr-app}

case "${1:-}" in
  --update)
    [ -d "$dst" ] || { echo "No config at $dst. Run ./install.sh without --update first." >&2; exit 1; }
    cp -R "$here/config/." "$dst/"
    echo "Updated mods, layouts, themes and settings in $dst. Your data/, shared.json and Jira config are untouched. Restart Herdr."
    exit 0
    ;;
  "") ;;
  *) echo "Usage: ./install.sh [--update]" >&2; exit 2 ;;
esac

if [ -d "$dst" ]; then
  backup="$dst.bak-$(date +%Y%m%d-%H%M%S)"
  mv "$dst" "$backup"
  echo "Backed up $dst to $backup"
fi
mkdir -p "$(dirname "$dst")"
cp -R "$here/config" "$dst"
cp "$here/examples/shared.json" "$dst/shared.json"
echo "Installed to $dst. Restart Herdr."
