#!/bin/sh
# Sets the project's version everywhere it is written. One version for every
# part (server, menu bar app, editor plugin, Firefox extension, Claude Code
# plugin): MAJOR.MINOR.PATCH, where parts on the same MAJOR.MINOR line work
# together and PATCH is for fixes that change nothing they rely on.
#   scripts/set-version.sh 0.8.1
#   scripts/set-version.sh --check   (fails if a file does not match VERSION)
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ "${1:-}" = "--check" ]; then VERSION="$(cat "$ROOT/VERSION")"; CHECK=1; else VERSION="${1:?usage: set-version.sh X.Y.Z | --check}"; CHECK=0; fi
echo "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "Not a version: $VERSION" >&2; exit 1; }

node - "$ROOT" "$VERSION" "$CHECK" <<'JS'
const fs = require('fs');
const path = require('path');
const [root, version, check] = process.argv.slice(2);
const V = String.raw`\d+\.\d+\.\d+`;
// [file, pattern capturing the text before and after the version]
const places = [
  ['VERSION', new RegExp(`^()${V}()`)],
  ['mcp-server/package.json', new RegExp(`("version": ")${V}(")`)],
  ['mcp-server/package-lock.json', new RegExp(`("name": "onlyoffice-claude-bridge-mcp",\\s*"version": ")${V}(")`)],
  ['mcp-server/package-lock.json', new RegExp(`("": \\{\\s*"name": "onlyoffice-claude-bridge-mcp",\\s*"version": ")${V}(")`)],
  ['mcp-server/src/index.mjs', new RegExp(`(const VERSION = ')${V}(')`)],
  ['editor-plugin/config.json', new RegExp(`("version": ")${V}(")`)],
  ['editor-plugin/plugin.js', new RegExp(`(var PLUGIN_VERSION = ')${V}(')`)],
  ['editor-plugin/index.html', new RegExp(`(plugin\\.js\\?v=)${V}()`)],
  ['editor-plugin/panel.html', new RegExp(`(panel\\.js\\?v=)${V}()`)],
  ['firefox-extension/manifest.json', new RegExp(`("version": ")${V}(")`)],
  ['.claude-plugin/plugin.json', new RegExp(`("version": ")${V}(")`)],
];
let bad = 0;
for (const [rel, re] of places) {
  const file = path.join(root, rel);
  const text = fs.readFileSync(file, 'utf8');
  const m = text.match(re);
  if (!m) { console.error(`${rel}: version not found`); bad++; continue; }
  const current = m[0].slice(m[1].length, m[0].length - m[2].length);
  if (check === '1') {
    if (current !== version) { console.error(`${rel}: ${current}, expected ${version}`); bad++; }
  } else if (current !== version) {
    fs.writeFileSync(file, text.replace(re, `$1${version}$2`));
    console.log(`${rel}: ${current} -> ${version}`);
  }
}
if (bad) process.exit(1);
if (check === '1') console.log(`All parts at ${version}`);
JS
