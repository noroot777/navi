#!/bin/bash
# 封整个 app 的签名：desktop/macos/scripts/sign-app.sh <Navi.app>
#
# 没有 Apple 开发者证书，用 ad-hoc 签名。系统设置里的授权（录屏、辅助功能）是按签名的 designated
# requirement 记的，而 ad-hoc 默认的那条就是这一版的 cdhash：每次更新都变，更新后开关还开着，系统却不认。
# 所以显式写成包标识，换版本不变。
#
# 它不证明这个包是谁出的（谁都能写同一个标识）。更新包的真伪不靠它：Info.plist 里的
# SUVerifyUpdateBeforeExtraction 让 Sparkle 必须先验过 EdDSA 才解包；没有那个键时，Sparkle 会拿已装那份的
# 这条要求当作 EdDSA 之外的另一条放行依据。
set -euo pipefail

APP="$1"
BUNDLE_ID="$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$APP/Contents/Info.plist")"
REQUIREMENT="designated => identifier \"$BUNDLE_ID\""

codesign --force --sign - -r="$REQUIREMENT" "$APP" 2>/dev/null
codesign --verify --deep --strict "$APP"
ACTUAL="$(codesign -d -r- "$APP" 2>/dev/null)"
[[ "$ACTUAL" == "$REQUIREMENT" ]] || { echo "✕ 签名要求不是「${REQUIREMENT}」，而是「${ACTUAL}」" >&2; exit 1; }
