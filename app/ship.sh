#!/bin/sh
# Archives, signs and uploads the app to TestFlight: app/ship.sh <build number> [upload]. Without `upload` it stops at the signed file.
# It adds the build to nobody's group. Apple Distribution Kit uploads it, with the App Store Connect key from its config on this Mac, and
# refuses unless Ouro Feel passed on this very commit on a folded iPhone Duo (the "Ouro Feel" job in app.yml) and the app can be sent notifications.
# Once the build is in a tester group, app/ship.sh <build number> out marks it as out (out.mjs).
set -eu
cd "$(dirname "$0")"
if [ "${2:-}" = out ]; then exec node out.mjs "$1"; fi
team=$(sed -n 's/^ *DEVELOPMENT_TEAM: *//p' project.yml); number=$1; where=${2:-export}; out=.build/ship; app=$out/H.xcarchive/Products/Applications/Housesitter.app
config="$HOME/Library/Application Support/AppleDistributionKit/app-store-connect/config.json"
commit=$(git rev-parse HEAD)
rm -rf "$out"; mkdir -p "$out"; xcodegen -q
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
key() { jq -r ".$1" "$config"; }
xcodebuild -exportArchive -quiet -archivePath "$out/H.xcarchive" -exportOptionsPlist "$out/export.plist" -exportPath "$out/export" -allowProvisioningUpdates \
  -authenticationKeyPath "$(key privateKeyPath)" -authenticationKeyID "$(key keyId)" -authenticationKeyIssuerID "$(key issuerId)"
echo "signed: app/$out/export/Housesitter.ipa"
[ "$where" = upload ] || exit 0
[ -d .build/kit ] || git clone -q https://github.com/ourostack/apple-distribution-kit .build/kit
git -C .build/kit pull -q; npm ci --prefix .build/kit --silent
node .build/kit/dist/cli.js xcode run --kind altool-upload --mode apply --platform ios --package-path "$out/export/Housesitter.ipa" \
  --why "Housesitter build $number, by app/ship.sh" \
  --api-key "$(key keyId)" --api-issuer "$(key issuerId)" --p8-file-path "$(key privateKeyPath)"
echo "uploaded build $number"
jq -n --arg ref "$commit" --arg n "$number" '{ref: $ref, environment: "testflight-builds", task: "testflight:build", description: "iPhone build \($n)", auto_merge: false, required_contexts: []}' |
  gh api 'repos/{owner}/{repo}/deployments' --input - --silent
echo "add it to a tester group, then run app/ship.sh $number out"
