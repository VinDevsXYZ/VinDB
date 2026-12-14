#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:?Usage: macos/build-studio.sh /absolute/path/VDON Studio.app}"
case "$OUT" in /*.app) ;; *) echo "Use an absolute .app path" >&2; exit 1;; esac
if [[ -e "$OUT" || -L "$OUT" ]]; then echo "Destination already exists: $OUT" >&2; exit 1; fi
mkdir -p "$(dirname "$OUT")"
work="$(mktemp -d "$(dirname "$OUT")/.vdon-build.XXXXXX")"
trap 'rm -rf "$work"' EXIT
app="$work/VDON Studio.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$ROOT/macos/Info.plist" "$app/Contents/Info.plist"
cp "$ROOT/examples/catalog.vdon" "$app/Contents/Resources/Starter.vdon"
printf '\nrun:\n  select Assets where item.rarity == '\''rare'\''\n  count Templates\n' >> "$app/Contents/Resources/Starter.vdon"
/usr/bin/xcrun swiftc -target "$(uname -m)-apple-macos13.0" -O "$ROOT/macos/Studio.swift" "$ROOT/macos/VDONHighlight.swift" -o "$app/Contents/MacOS/VDON Studio"
/usr/bin/xcrun swift "$ROOT/macos/MakeIcon.swift" "$work/VDON.iconset"
/usr/bin/iconutil -c icns "$work/VDON.iconset" -o "$app/Contents/Resources/VDON.icns"
(cd "$ROOT/engine" && CGO_ENABLED=0 go build -trimpath -o "$app/Contents/MacOS/vindb" .)
/usr/bin/codesign --force --sign - "$app/Contents/MacOS/vindb"
/usr/bin/codesign --force --sign - "$app"
/usr/bin/codesign --verify --deep --strict "$app"
"$app/Contents/MacOS/VDON Studio" --self-test >/dev/null
if [[ -e "$OUT" || -L "$OUT" ]]; then echo "Destination appeared: $OUT" >&2; exit 1; fi
/bin/mv -n "$app" "$OUT"
if [[ -d "$app" ]]; then echo "Destination changed: $OUT" >&2; exit 1; fi
printf '%s\n' "$OUT"
