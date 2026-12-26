#!/bin/sh
# Archives and signs the app for TestFlight, and with `upload` sends it: app/ship.sh <build number> [upload].
# .github/workflows/testflight.yml runs it. Signing is Apple's cloud-managed certificate, through the App Store Connect key, so nothing is created.
# Apple Distribution Kit uploads, and refuses unless Ouro Feel passed on this very commit on a folded iPhone Duo.
set -eu
cd "$(dirname "$0")"
team=$(sed -n 's/^ *DEVELOPMENT_TEAM: *//p' project.yml); number=$1; out=.build/ship; app=$out/H.xcarchive/Products/Applications/Housesitter.app
key() { jq -r ".$1" "$APPLE_DISTRIBUTION_KIT_CONFIG"; }
mkdir -p "$out"; xcodegen -q
xcodebuild archive -quiet -project Housesitter.xcodeproj -scheme Housesitter -destination 'generic/platform=iOS' -archivePath "$out/H.xcarchive" CODE_SIGNING_ALLOWED=NO CURRENT_PROJECT_VERSION="$number"
# An unsigned archive has lost its entitlements, and the export signs only what it finds there. Without this the app can never be sent a notification.
codesign -f -s - --entitlements Notice/Notice.entitlements "$app/PlugIns/Notice.appex"
codesign -f -s - --entitlements Housesitter/Support/Housesitter.entitlements "$app"
cat > "$out/export.plist" <<P
<plist version="1.0"><dict>
<key>method</key><string>app-store-connect</string><key>teamID</key><string>$team</string><key>signingStyle</key><string>automatic</string>
<key>manageAppVersionAndBuildNumber</key><false/><key>testFlightInternalTestingOnly</key><true/>
</dict></plist>
P
xcodebuild -exportArchive -quiet -archivePath "$out/H.xcarchive" -exportOptionsPlist "$out/export.plist" -exportPath "$out/export" -allowProvisioningUpdates \
  -authenticationKeyPath "$(key privateKeyPath)" -authenticationKeyID "$(key keyId)" -authenticationKeyIssuerID "$(key issuerId)"
unzip -q "$out/export/Housesitter.ipa" -d "$out/signed"
codesign -d --entitlements - --xml "$out/signed/Payload/Housesitter.app" 2>/dev/null | plutil -extract aps-environment raw -o - - | grep -qx production ||
  { echo "the signed app has no permission to be sent notifications; not uploading" >&2; exit 1; }
echo "build $number is signed, with notifications"
[ "${2:-}" = upload ] || exit 0
node "$APPLE_DISTRIBUTION_KIT_BIN" xcode run --kind altool-upload --mode apply --platform ios --package-path "$out/export/Housesitter.ipa" --why "$KIT_WHY" \
  --api-key "$(key keyId)" --api-issuer "$(key issuerId)" --p8-file-path "$(key privateKeyPath)"
echo "uploaded build $number"
