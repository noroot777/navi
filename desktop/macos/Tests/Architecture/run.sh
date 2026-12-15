#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
stage="$(mktemp -d)"
trap 'rm -r "$stage"' EXIT
app="$stage/Navi.app"
dest="$stage/Applications"
mkdir -p "$app/Contents/Resources/app" "$dest/Navi.app"
touch "$app/Contents/Resources/app/.in-use" "$dest/Navi.app/original"
plist="$app/Contents/Info.plist"
plutil -create xml1 "$plist"

native=x64
wrong=arm64
cpu=x86_64
if [[ "$(/usr/sbin/sysctl -in hw.optional.arm64)" == 1 ]]; then
  native=arm64
  wrong=x64
  cpu=arm64
fi
plutil -insert NaviArchitecture -string "$native" "$plist"
bash scripts/install-app.sh "$app" "$dest" --check-architecture
plutil -replace NaviArchitecture -string "$wrong" "$plist"
for mode in --check-architecture --open; do
  if bash scripts/install-app.sh "$app" "$dest" "$mode" >"$stage/log" 2>&1; then exit 1; fi
  grep '没有安装.*重新下载' "$stage/log"
  test -f "$dest/Navi.app/original"
done

printf 'MacArchitecture.checkAtLaunch()\nprint("NATIVE_OK")\n' > "$stage/main.swift"
compile() {
  swiftc -swift-version 5 -target "$1-apple-macos14.0" Sources/MacArchitecture.swift "$stage/main.swift" -o "$stage/$1"
}
compile "$cpu"
"$stage/$cpu" --start-server | grep NATIVE_OK
if [[ "$native" == arm64 ]] && /usr/bin/arch -x86_64 /usr/bin/true 2>/dev/null; then
  compile x86_64
  status=0
  "$stage/x86_64" --start-server >"$stage/log" 2>&1 || status=$?
  test "$status" == 1
  grep '这台 Mac 需要 Apple 芯片版 Navi' "$stage/log"
  grep 'releases/latest' "$stage/log"
  if grep -q NATIVE_OK "$stage/log"; then exit 1; fi
fi
