#!/usr/bin/env bash
# Builds AV Courier for macOS as a .dmg (+ .zip, which Electron auto-update
# needs). Run it ON A MAC (Windows cannot make a .dmg):
#
#   bash scripts/build-mac.sh            # for this Mac (Apple silicon or Intel)
#   bash scripts/build-mac.sh universal  # one .dmg for both (larger)
#   bash scripts/build-mac.sh arm64|x64
#
# Needs Node.js 20 or newer (nodejs.org) and the Xcode command-line tools
# (xcode-select --install). The result lands in dist/.
#
# Signing, driven purely by environment variables (never commit any of these):
#   CSC_LINK + CSC_KEY_PASSWORD
#       Developer ID Application certificate (.p12, base64 or file path/URL).
#       With these set the app is signed with the hardened runtime.
#   APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID
#       Additionally notarizes and staples the build (needs the cert above).
# With none of them set the app is only "ad hoc" signed, as before: it runs,
# but Gatekeeper makes the first launch a right-click -> Open (see the end).
set -euo pipefail
cd "$(dirname "$0")/.."

[[ "$(uname)" == "Darwin" ]] || { echo "Run this on a Mac: a .dmg can only be built on macOS."; exit 1; }
command -v node >/dev/null || { echo "Install Node.js 20 or newer from https://nodejs.org first."; exit 1; }
node -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)' || { echo "Node.js 20 or newer is needed (found $(node -v))."; exit 1; }
command -v codesign >/dev/null || { echo "Install the Xcode command-line tools first: xcode-select --install"; exit 1; }

ARCH="${1:-$(uname -m)}"
case "$ARCH" in
  arm64|x64|universal) ;;
  x86_64) ARCH=x64 ;;
  *) echo "Unknown architecture '$ARCH': use arm64, x64 or universal."; exit 1 ;;
esac
VERSION=$(node scripts/version.mjs print)
node scripts/version.mjs check
echo "Building AV Courier $VERSION for macOS ($ARCH)…"

npm ci
npm test
rm -rf dist

if [[ -n "${CSC_LINK:-}" ]]; then
  # Signed path: Developer ID + hardened runtime (+ notarization when the
  # APPLE_* variables are also present). electron-builder reads CSC_LINK /
  # CSC_KEY_PASSWORD / APPLE_* from the environment itself.
  NOTARIZE=false
  if [[ -n "${APPLE_ID:-}" && -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
    NOTARIZE=true
  else
    echo "WARNING: CSC_LINK is set but APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID"
    echo "         are not all set: the app will be signed but NOT notarized, so Gatekeeper"
    echo "         will still warn on other Macs."
  fi
  npx electron-builder --mac dmg zip --"$ARCH" --publish never \
    -c.mac.hardenedRuntime=true \
    -c.mac.entitlements=scripts/entitlements.mac.plist \
    -c.mac.entitlementsInherit=scripts/entitlements.mac.plist \
    -c.mac.notarize="$NOTARIZE"
  echo
  echo "Done (signed${NOTARIZE:+ + notarized}): $(ls dist/*.dmg | head -n 1)"
  echo "Verify with: spctl --assess --type execute -vv \"/Applications/AV Courier.app\""
else
  # No Apple Developer ID: build the app unsigned, sign it "ad hoc" (Apple silicon
  # refuses to run apps with no signature at all), then wrap that app in the .dmg/.zip.
  echo "WARNING: CSC_LINK not set: building UNSIGNED (ad-hoc signature only)."
  export CSC_IDENTITY_AUTO_DISCOVERY=false
  npx electron-builder --mac dir --"$ARCH" -c.mac.identity=null --publish never
  APP=$(find dist -maxdepth 2 -name "AV Courier.app" -type d | head -n 1)
  [[ -n "$APP" ]] || { echo "The app was not built: see the messages above."; exit 1; }
  codesign --force --deep --sign - "$APP"
  npx electron-builder --mac dmg zip --"$ARCH" --prepackaged "$APP" -c.mac.identity=null --publish never

  DMG=$(ls dist/*.dmg | head -n 1)
  echo
  echo "Done: $DMG"
  echo
  echo "Install: open the .dmg and drag AV Courier to Applications. The first time, right-click"
  echo "AV Courier in Applications → Open → Open (it is not signed by an Apple developer)."
  echo "If macOS says it is damaged, run once:"
  echo "  xattr -dr com.apple.quarantine \"/Applications/AV Courier.app\""
fi

node scripts/checksums.mjs dist
