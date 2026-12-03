#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src=${HERDR_APP_DIR:-$HOME/.config/herdr-app}
local_excludes=$here/export-exclude.local
[ -f "$local_excludes" ] || local_excludes=/dev/null
rsync -a --delete --exclude-from="$here/export-exclude" --exclude-from="$local_excludes" "$src/" "$here/config/"
python3 -I - "$here/config" <<'PY'
import json, os, sys
root = sys.argv[1]
mods = set(os.listdir(f"{root}/mods"))
def prune(node):
    if isinstance(node, list):
        return [prune(n) for n in node if not (isinstance(n, dict) and n.get("content", {}).get("mod") not in (None, *mods))]
    if isinstance(node, dict):
        return {k: prune(v) for k, v in node.items()}
    return node
for name in os.listdir(f"{root}/layouts"):
    if name.endswith(".json"):
        path = f"{root}/layouts/{name}"
        layout = json.load(open(path))
        pruned = prune(layout)
        if pruned != layout:
            json.dump(pruned, open(path, "w"), indent=2)
PY
