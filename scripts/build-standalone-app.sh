#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KOKORO_SOURCE_DIR="${KOKORO_SOURCE_DIR:-"$(cd "$ROOT_DIR/../kokoro-tts" && pwd)"}"
TEAM_ID="${DEVELOPMENT_TEAM:-XAEQ9MWECF}"
SIGN_IDENTITY="${CODE_SIGN_IDENTITY:-Apple Development}"
SIGN_STYLE="${CODE_SIGN_STYLE:-$([[ "$SIGN_IDENTITY" == "-" ]] && echo Manual || echo Automatic)}"
DERIVED_DATA="/tmp/kokoro-release"
RUNTIME_STAGE="/tmp/kokoro-runtime-stage"
REQS_FILE="/tmp/kokoro-reqs.txt"
APP_NAME="Kokoro Page Reader.app"
DEST_APP="/Applications/$APP_NAME"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/Current/Frameworks/LaunchServices.framework/Versions/Current/Support/lsregister"

cleanup() {
  rm -rf "$DERIVED_DATA" "$RUNTIME_STAGE" "$REQS_FILE" /tmp/kokoro-app.entitlements /tmp/kokoro-ext.entitlements
}
trap cleanup EXIT

cleanup

echo "==> Building Release app via xcodebuild..."
xcodebuild \
  -project "$ROOT_DIR/safari/Kokoro Page Reader.xcodeproj" \
  -scheme "Kokoro Page Reader" \
  -configuration Release \
  -derivedDataPath "$DERIVED_DATA" \
  CODE_SIGN_STYLE="$SIGN_STYLE" \
  DEVELOPMENT_TEAM="$TEAM_ID" \
  CODE_SIGN_IDENTITY="$SIGN_IDENTITY" \
  -allowProvisioningUpdates \
  build

BUILT_APP="$DERIVED_DATA/Build/Products/Release/$APP_NAME"
if [[ ! -d "$BUILT_APP" ]]; then
  echo "Built app missing at $BUILT_APP" >&2
  exit 1
fi

echo "==> Preparing standalone Python 3.12 runtime..."
uv python install 3.12.13 >/dev/null
BASE_PYTHON_DIR="$(dirname "$(dirname "$(uv python find 3.12.13)")")"
ditto "$BASE_PYTHON_DIR" "$RUNTIME_STAGE"

SITE_PACKAGES_SRC="$KOKORO_SOURCE_DIR/.venv/lib/python3.12/site-packages"
SITE_PACKAGES_DST="$RUNTIME_STAGE/lib/python3.12/site-packages"
ditto "$SITE_PACKAGES_SRC" "$SITE_PACKAGES_DST"
rm -rf "$SITE_PACKAGES_DST"/pip* "$SITE_PACKAGES_DST"/setuptools* "$SITE_PACKAGES_DST"/_distutils_hack* "$SITE_PACKAGES_DST"/distutils-precedence.pth
find "$RUNTIME_STAGE" -type d -name "__pycache__" -prune -exec rm -rf {} +
find "$RUNTIME_STAGE/lib/python3.12/site-packages" -type f -name "*.pyc" -delete

"$RUNTIME_STAGE/bin/python3.12" -m compileall -q "$RUNTIME_STAGE/lib/python3.12"

echo "==> Embedding runtime and Kokoro-82M weights into $APP_NAME..."
RESOURCES_DIR="$BUILT_APP/Contents/Resources"
ditto "$RUNTIME_STAGE" "$RESOURCES_DIR/kokoro-runtime"

mkdir -p "$RESOURCES_DIR/models/voices"
cp "$KOKORO_SOURCE_DIR/models/config.json" "$RESOURCES_DIR/models/config.json"
cp "$KOKORO_SOURCE_DIR/models/kokoro-v1_0.pth" "$RESOURCES_DIR/models/kokoro-v1_0.pth"
cp "$KOKORO_SOURCE_DIR/models/voices/"*.pt "$RESOURCES_DIR/models/voices/"
chmod -R u+w "$RESOURCES_DIR/models" "$RESOURCES_DIR/kokoro-runtime"
if [[ -d "$ROOT_DIR/server/voices" ]]; then
  cp -f "$ROOT_DIR/server/voices/"*.pt "$RESOURCES_DIR/models/voices/"
fi
chmod -R u+w "$RESOURCES_DIR/models" "$RESOURCES_DIR/kokoro-runtime"

echo "==> Extracting entitlements and signing bundled Mach-O binaries..."
APPEX_PATH="$BUILT_APP/Contents/PlugIns/Kokoro Page Reader Extension.appex"
codesign -d --entitlements - --xml "$BUILT_APP" > /tmp/kokoro-app.entitlements
codesign -d --entitlements - --xml "$APPEX_PATH" > /tmp/kokoro-ext.entitlements

xattr -cr "$BUILT_APP"

# Resolve exact signing certificate SHA-1 from the built appex
CERT_HASH="$(codesign -dvv "$APPEX_PATH" 2>&1 | awk -F= '/^Authority=Apple Development:/ {if (!seen) {print $2; seen=1}}')"
if [[ -z "$CERT_HASH" ]]; then
  CERT_HASH="$SIGN_IDENTITY"
fi

while IFS= read -r -d '' bin_file; do
  if file -b "$bin_file" | grep -q "Mach-O"; then
    codesign --force --sign "$CERT_HASH" --timestamp=none "$bin_file"
  fi
done < <(find "$RESOURCES_DIR/kokoro-runtime" -type f \( -name "*.dylib" -o -name "*.so" -o -path "*/bin/*" \) -print0)

codesign --force --sign "$CERT_HASH" --entitlements /tmp/kokoro-ext.entitlements --timestamp=none --generate-entitlement-der "$APPEX_PATH"
codesign --force --sign "$CERT_HASH" --entitlements /tmp/kokoro-app.entitlements --timestamp=none --generate-entitlement-der "$BUILT_APP"

echo "==> Verifying deep strict code signature..."
codesign --verify --deep --strict --verbose=2 "$BUILT_APP"

echo "==> Installing to $DEST_APP..."
rm -rf "$DEST_APP"
ditto "$BUILT_APP" "$DEST_APP"
"$LSREGISTER" -u "$BUILT_APP" >/dev/null 2>&1 || true
"$LSREGISTER" -f -R -trusted "$DEST_APP"
pluginkit -e use -i com.kokoro.Kokoro-Page-Reader.Extension

echo "==> Done! App size:"
du -sh "$DEST_APP"
