#!/bin/sh
set -eu
version=${1:?Usage: ./release.sh vX.Y.Z}
cd "$(dirname "$0")"
[ -z "$(git status --porcelain)" ] || { echo "Commit your changes first." >&2; exit 1; }
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "Push main first." >&2; exit 1; }
previous=$(git describe --tags --abbrev=0 2>/dev/null || true)
range=HEAD
[ -z "$previous" ] || range="$previous..HEAD"
notes=$(git log --format='- %s' "$range")
git tag "$version"
git push -q origin "$version"
gh release create "$version" --title "$version" --notes "$notes"
