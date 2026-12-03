#!/bin/bash
# Copies the compiled core bundle into pi-extension/vendor so the extension
# package is self-contained for publishing and for Pi's TypeScript loader.
set -e
SRC="$(dirname "$0")/../packages/core/dist"
DST="$(dirname "$0")/../packages/pi-extension/vendor"
[ -f "$SRC/index.mjs" ] || { echo "core dist missing — run pnpm build first" >&2; exit 1; }
mkdir -p "$DST"
cp "$SRC/index.mjs" "$DST/core.mjs"
[ -f "$SRC/index.d.mts" ] && cp "$SRC/index.d.mts" "$DST/core.d.mts"
echo "vendor synced"
