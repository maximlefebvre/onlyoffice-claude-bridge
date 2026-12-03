#!/bin/sh
# Packages the editor plugin for ONLYOFFICE Desktop Editors: a .plugin file (a
# zip of this folder) to install with Plugins → Plugin Manager → Install plugin
# manually. Browsers get the plugin through the Firefox extension instead
# (firefox-extension/build.sh bundles this folder).
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
VERSION="$(node -p 'require(process.argv[1]).version' "$HERE/config.json")"
mkdir -p "$HERE/dist"
OUT="$HERE/dist/claude-bridge-$VERSION.plugin"
rm -f "$OUT"
(cd "$HERE" && zip -q -r "$OUT" config.json index.html panel.html panel.js plugin.js styles.css resources)
echo "Built $OUT"
