#!/usr/bin/env bash
set -euo pipefail
source="$GITHUB_WORKSPACE/released"
evidence="$RUNNER_TEMP/evidence"
build="$RUNNER_TEMP/native-build"
mkdir -p "$build"
echo "CREATED $build"
if ! grep -Eq 'iphonesimulator27|iOS Simulator 27' "$evidence/sdks.txt"; then
  echo "BLOCKED: stock hosted runner has no iOS 27 simulator SDK; released Ouro Duo sources require Xcode 27.1 or newer." | tee "$evidence/duo-verdict.txt"
  exit 0
fi
git clone -q --depth 1 --branch v1.29.0 https://github.com/ourostack/ouro-ui-apple "$RUNNER_TEMP/native-tooling"
bash "$RUNNER_TEMP/native-tooling/scripts/install-xcodegen.sh" --prefix "$RUNNER_TEMP/native-xcodegen"
"$RUNNER_TEMP/native-xcodegen/bin/xcodegen" --version | tee "$evidence/xcodegen-version.txt"
(cd "$source/app" && "$RUNNER_TEMP/native-xcodegen/bin/xcodegen" -q)
cp "$GITHUB_WORKSPACE/probe/tools/probe-1999-native.swift" "$source/app/UITests/Native1999Tests.swift"
# Generate once more to include the supplied evaluator test, not a product change.
(cd "$source/app" && "$RUNNER_TEMP/native-xcodegen/bin/xcodegen" -q)
node "$GITHUB_WORKSPACE/probe/tools/probe-1999-deadline.mjs" 600 "$evidence/native-build.log" \
  xcodebuild build-for-testing -project "$source/app/Housesitter.xcodeproj" -scheme Housesitter \
  -configuration Release -destination 'generic/platform=iOS Simulator' -derivedDataPath "$build" \
  CODE_SIGNING_ALLOWED=NO CURRENT_PROJECT_VERSION="$RELEASE1999_BUILD"
device=$(xcrun simctl list devices available -j | jq -r '[.devices[][] | select(.name | startswith("iPhone")) | select(.name | contains("Duo") | not)][0].udid // empty')
if [ -z "$device" ]; then
  echo "BLOCKED: no installed ordinary iPhone simulator for the separate native message walk." > "$evidence/native-message-verdict.txt"
else
  node "$GITHUB_WORKSPACE/probe/tools/probe-1999-native.mjs" "$source" "$evidence" > "$evidence/native-fixture.log" 2>&1 &
  fixture=$!
  echo "STARTED $fixture owned fictional fixture; deadline 20 minutes"
  trap 'kill -TERM "$fixture" 2>/dev/null || true; xcrun simctl shutdown "$device" 2>/dev/null || true' EXIT
  for _ in $(seq 90); do [ ! -f "$evidence/native-fixture.json" ] || break; sleep 1; done
  test -f "$evidence/native-fixture.json"
  export TEST_RUNNER_RELEASE1999_KVMS
  TEST_RUNNER_RELEASE1999_KVMS=$(jq -r .launch "$evidence/native-fixture.json")
  code=0
  node "$GITHUB_WORKSPACE/probe/tools/probe-1999-deadline.mjs" 300 "$evidence/native-message.log" \
    xcodebuild test-without-building -project "$source/app/Housesitter.xcodeproj" -scheme Housesitter \
    -configuration Release -destination "id=$device" -derivedDataPath "$build" \
    -only-testing:HousesitterUITests/Native1999Tests -parallel-testing-enabled NO \
    -resultBundlePath "$evidence/native-message.xcresult" || code=$?
  echo "Native message walk exit $code; see actual capture, journal and accessibility assertions." > "$evidence/native-message-verdict.txt"
  node --input-type=module - "$evidence" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const e=process.argv[2], setup=JSON.parse(fs.readFileSync(path.join(e,'native-fixture.json')));
const journal=setup.homes.flatMap(({home,name})=>JSON.parse(fs.readFileSync(path.join(home,'journal.json'))).map(row=>({...row,synthetic_kvm:name})));
const turns=journal.filter(row=>row.type==='user_message'&&row.data.text.endsWith('\n\non both'));
fs.writeFileSync(path.join(e,'native-journals.json'),JSON.stringify({turns:turns.length,journal},null,2));
if(turns.length!==1) console.log(`OBSERVED exactly-once fault: ${turns.length} turns`);
NODE
  kill -TERM "$fixture" 2>/dev/null || true
  wait "$fixture" || true
  xcrun simctl shutdown "$device"
  trap - EXIT
fi
if ! jq -e '.devicetypes[] | select(.name | contains("iPhone Duo"))' "$evidence/device-types.json" >/dev/null; then
  echo "BLOCKED: stock hosted runner has no iPhone Duo device type; a normal phone does not prove folding." > "$evidence/duo-verdict.txt"
elif [ ! -d "$(xcode-select -p)/../Applications/DeviceHub.app" ]; then
  echo "BLOCKED: stock hosted runner has no Device Hub for the actual Duo hinge." > "$evidence/duo-verdict.txt"
else
  tooling="$RUNNER_TEMP/native-tooling"
  node "$GITHUB_WORKSPACE/probe/tools/probe-1999-deadline.mjs" 420 "$evidence/devicehub-build.log" \
    swift build --package-path "$tooling" -c release --product ouro-devicehub
  hub="$(swift build --package-path "$tooling" -c release --show-bin-path)/ouro-devicehub"
  export OURO_SIM_FAMILY=Duo
  node "$GITHUB_WORKSPACE/probe/tools/probe-1999-deadline.mjs" 180 "$evidence/duo-start.log" \
    python3 -I "$tooling/scripts/ci-simulator.py" start release-1999
  node "$GITHUB_WORKSPACE/probe/tools/probe-1999-deadline.mjs" 300 "$evidence/duo-boot.log" \
    python3 -I "$tooling/scripts/ci-simulator.py" wait release-1999 240
  duo=$(grep '^UDID=' "$GITHUB_ENV" | tail -1 | cut -d= -f2-)
  test -n "$duo"
  open -a "$(xcode-select -p)/../Applications/DeviceHub.app"
  sleep 20
  "$hub" dump > "$evidence/devicehub-dump.txt"
  mkdir -p "$evidence/hinge"
  "$hub" serve "$evidence/hinge" > "$evidence/devicehub.log" 2>&1 &
  driver=$!
  python3 "$source/scripts/page-sample.py" 4173 > "$evidence/duo-page.log" 2>&1 &
  page=$!
  echo "STARTED $driver owned hinge driver and $page fictional page; bounded Duo repetitions"
  trap 'kill -TERM "$driver" "$page" 2>/dev/null || true; xcrun simctl shutdown "$duo" 2>/dev/null || true' EXIT
  for _ in $(seq 30); do curl -fsS http://127.0.0.1:4173/api/macs >/dev/null && break; sleep 1; done
  export TEST_RUNNER_OURO_DUO_POSTURE_DIR="$evidence/hinge"
  for repeat in 1 2 3; do
    code=0
    node "$GITHUB_WORKSPACE/probe/tools/probe-1999-deadline.mjs" 300 "$evidence/duo-$repeat.log" \
      xcodebuild test-without-building -project "$source/app/Housesitter.xcodeproj" -scheme Housesitter \
      -configuration Release -destination "id=$duo" -derivedDataPath "$build" \
      -only-testing:HousesitterUITests/DuoTests/testAMacFollowsTheFold -parallel-testing-enabled NO \
      -resultBundlePath "$evidence/duo-$repeat.xcresult" || code=$?
    echo "Released build $RELEASE1999_BUILD, folded-Duo repeat $repeat: exit $code" >> "$evidence/duo-verdict.txt"
  done
  kill -TERM "$driver" "$page" 2>/dev/null || true
  wait "$driver" || true
  wait "$page" || true
  xcrun simctl shutdown "$duo"
  trap - EXIT
fi
