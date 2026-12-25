#!/bin/sh
# Trial only: when the tests have said nothing for 4 minutes, keep what the app is doing, then stop them so the log is uploaded.
out="$RUNNER_TEMP/duo-out"; log="$out/test.log"; began=$(date +%s)
while sleep 15; do
  [ -f "$log" ] || continue
  grep -q "TEST EXECUTE" "$log" && exit 0
  [ $(( $(date +%s) - $(stat -f %m "$log") )) -gt 240 ] || [ $(( $(date +%s) - began )) -gt 3120 ] || continue
  { date; echo "last word $(( $(date +%s) - $(stat -f %m "$log") )) s ago, $(( $(date +%s) - began )) s in"; ps -axo pid,stat,%cpu,etime,command | grep -E "Housesitter|xcodebuild|SpringBoard|testmanagerd|backboardd|devicehub" | grep -v grep | cut -c1-220; } > "$out/stuck.txt" 2>&1
  screencapture -x "$out/stuck.png" &
  for n in Housesitter HousesitterUITests-Runner SpringBoard xcodebuild; do
    for p in $(pgrep -x "$n"); do sample "$p" 3 -file "$out/stuck-$n-$p.txt" > /dev/null 2>&1 & done
  done
  sleep 60
  pkill -KILL -x sample
  pkill -INT -x xcodebuild
  sleep 40
  pkill -KILL -x xcodebuild
  exit 0
done
