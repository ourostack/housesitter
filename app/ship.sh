#!/bin/sh
# Archives, signs and uploads the app to TestFlight: app/ship.sh <build number> [upload]. Without `upload` it stops at the signed file.
# Once the build is in a tester group, app/ship.sh <build number> out marks it as out (out.mjs).
# It adds the build to nobody's group. The App Store Connect key is read from Apple Distribution Kit's config on this Mac.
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
send() {
  plutil -create xml1 "$out/$1.plist"
  plutil -insert method -string app-store-connect "$out/$1.plist"
  plutil -insert destination -string "$1" "$out/$1.plist"
  plutil -insert teamID -string "$team" "$out/$1.plist"
  plutil -insert signingStyle -string automatic "$out/$1.plist"
  plutil -insert manageAppVersionAndBuildNumber -bool false "$out/$1.plist"
  plutil -insert testFlightInternalTestingOnly -bool true "$out/$1.plist"
  xcodebuild -exportArchive -quiet -archivePath "$out/H.xcarchive" -exportOptionsPlist "$out/$1.plist" -exportPath "$out/$1" -allowProvisioningUpdates \
    -authenticationKeyPath "$(jq -r .privateKeyPath "$config")" -authenticationKeyID "$(jq -r .keyId "$config")" -authenticationKeyIssuerID "$(jq -r .issuerId "$config")"
}
send export
unzip -q "$out/export/Housesitter.ipa" -d "$out/signed"
codesign -d --entitlements - --xml "$out/signed/Payload/Housesitter.app" 2>/dev/null | plutil -extract aps-environment raw -o - - | grep -qx production ||
  { echo "the signed app has no permission to be sent notifications; not uploading" >&2; exit 1; }
echo "signed, with notifications: app/$out/export/Housesitter.ipa"
if [ "$where" = upload ]; then
  send upload; echo "uploaded build $number"
  jq -n --arg ref "$commit" --arg n "$number" '{ref: $ref, environment: "testflight-builds", task: "testflight:build", description: "iPhone build \($n)", auto_merge: false, required_contexts: []}' |
    gh api 'repos/{owner}/{repo}/deployments' --input - --silent
  echo "add it to a tester group, then run app/ship.sh $number out"
fi
