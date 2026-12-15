#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
stage="$(mktemp -d)"
trap 'rm -r "$stage"' EXIT
contents="$stage/InputProbe.app/Contents"
mkdir -p "$contents/MacOS"
swiftc -swift-version 5 ../../Sources/{MouseButtons,NaviWebView,WindowChrome}.swift main.swift -o "$contents/MacOS/InputProbe"
plist="$contents/Info.plist"
plutil -create xml1 "$plist"
plutil -insert CFBundleExecutable -string InputProbe "$plist"
"$contents/MacOS/InputProbe"
plutil -insert NaviMouseInputDuringCompositionOnly -bool YES "$plist"
"$contents/MacOS/InputProbe" --compat
