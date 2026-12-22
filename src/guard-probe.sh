#!/bin/bash
# What a guard (src/guard.mjs) runs on the Mac it watches: itself, or a buddy over SSH (`bash -s`). It needs nothing installed there,
# so an outside guard can still see and act when that Mac's own Housesitter is broken.
#   read                      one `key=value` line each, then `end`; a reading without `end` was cut short and is not used
#   webview <read_at> <who>   end the app's biggest webview, and nothing else
#   shed <read_at> <who>      end the GitHub Copilot app (its opener brings it back through its own gate)
#   kick                      restart this Mac's guard (launchctl kickstart; never an install)
# An action belongs to one reading: `read_at` is that reading's own clock, and one over 20 s old is refused. Each action is written
# down here, on the watched Mac, and guards take turns, so two guards that see the same spike act on it once.
STATE="${GUARD_STATE:-$HOME/Library/Caches/housesitter/restart-copilot}"; ACTS="$STATE/guard-acts.log"
APP="/Applications/GitHub Copilot.app/Contents/MacOS/github"
now=$(date +%s)
last() { awk -v k="$1" '$2==k{t=$1} END{print t+0}' "$ACTS" 2>/dev/null || echo 0; }

# WebKit starts every WebContent under launchd (ppid 1), so the owner comes from libSystem's responsibility call. Safari's are left out.
webviews() {
  local app pids
  app=$(ps -Axo pid=,comm= | awk -v a="$APP" '{p=$1; sub(/^ *[0-9]+ +/,"")} $0==a{print p; exit}')
  pids=$(ps -Axo pid=,comm= | awk '/com\.apple\.WebKit\.WebContent$/{print $1}')
  [ -n "$app" ] && [ -n "$pids" ] || return 0
  /usr/bin/python3 -c 'import ctypes,sys
f=ctypes.CDLL("/usr/lib/libSystem.B.dylib").responsibility_get_pid_responsible_for_pid
f.argtypes=[ctypes.c_int];f.restype=ctypes.c_int
print(",".join(p for p in sys.argv[2:] if f(int(p))==int(sys.argv[1])))' "$app" $pids 2>/dev/null
}

act() { # <kind> <read_at> <who> <minimum seconds since the last one>
  mkdir -p "$STATE"
  case "$2" in ''|*[!0-9]*) echo "none: no reading was named"; return 1;; esac
  [ $(( now - $2 )) -le 20 ] && [ $(( now - $2 )) -ge 0 ] || { echo "none: that reading is $(( now - $2 )) s old"; return 1; }
  # One guard at a time. A lock left by one that died goes after a minute.
  [ -d "$STATE/guard-act.lock" ] && [ $(( now - $(stat -f %m "$STATE/guard-act.lock") )) -gt 60 ] && rmdir "$STATE/guard-act.lock"
  mkdir "$STATE/guard-act.lock" 2>/dev/null || { echo "none: another guard is acting"; return 1; }
  trap 'rmdir "$STATE/guard-act.lock" 2>/dev/null' EXIT
  local t; t=$(last "$1")
  [ $(( now - t )) -ge "$4" ] || { echo "none: already done $(( now - t )) s ago by $(awk -v t="$t" '$1==t{print $3}' "$ACTS" | tail -1)"; return 1; }
  # A reading from before the last action describes memory that action has since freed.
  t=$(last shed); [ "$(last webview)" -gt "$t" ] && t=$(last webview)
  [ "$2" -gt "$t" ] || { echo "none: that reading is from before the last action"; return 1; }
}

case "${1:-read}" in
read)
  echo "at=$now"
  echo "app_installed=$([ -e "$APP" ] && echo 1 || echo 0)"
  echo "raw_mb=$(vm_stat | awk '/page size of/{for(i=1;i<=NF;i++)if($i=="of")s=$(i+1)} /Pages free/{printf "%d",$3*s/1048576}')"
  echo "pressure=$(/usr/sbin/sysctl -n kern.memorystatus_vm_pressure_level)"
  echo "pageouts=$(vm_stat | awk '/^Pageouts/{gsub(/[^0-9]/,"",$2);print $2}')"
  mine=$(webviews); web=0
  [ -n "$mine" ] && web=$(ps -o rss= -p "$mine" | awk '{s+=$1; if($1>m)m=$1} END{printf "%d %d",s/1024,m/1024}')
  set -- $web
  rss=$(ps -Axo rss,command | grep -iE "copilot-runtime|copilot-sdk/cli|agency copilot|GitHub Copilot.app/Contents/MacOS/github" | grep -v grep | awk '{s+=$1}END{printf "%d",s/1024}')
  echo "copilot_mb=$(( ${rss:-0} + ${1:-0} ))"; echo "webview_mb=${2:-0}"
  echo "webview_ended_at=$(last webview)"; echo "shed_at=$(last shed)"
  echo "top=$(ps -Axo rss,comm | sort -rn | head -5 | awk '{r=$1; sub(/^ *[0-9]+ +/,""); n=split($0,p,"/"); printf "%d MB %s; ", r/1024, p[n]}')"
  # This Mac's guard and Housesitter's jobs, as they last wrote them down.
  echo "guard_beat=$(stat -f %m "$STATE/guard.json" 2>/dev/null || echo 0)"
  echo "jobs_at=$(stat -f %m "$STATE/agents.json" 2>/dev/null || echo 0)"
  echo "jobs_failing=$(/usr/bin/python3 -c 'import json,sys
print(", ".join(a["label"] for a in json.load(open(sys.argv[1]))["agents"] if a["state"]=="failing"))' "$STATE/agents.json" 2>/dev/null)"
  # How far a macOS update has got, from the OS-update job: a restart can wait at the login window with nobody there.
  echo "update=$(/usr/bin/python3 -c 'import json,sys
o=json.load(open(sys.argv[1]))
if o.get("stage") and o.get("pending"): print(o["pending"]["label"]+" is "+str(o["stage"]))' "$STATE/os-update.json" 2>/dev/null)"
  echo "end";;
webview)
  act webview "$2" "$3" 600 || exit 0
  mine=$(webviews); [ -n "$mine" ] || { echo "none: the app has no webview"; exit 0; }
  read -r big pid < <(ps -o rss=,pid= -p "$mine" | sort -rn | head -1)
  [ $(( big / 1024 )) -gt 4096 ] || { echo "none: its biggest webview is $(( big / 1024 )) MB now"; exit 0; }
  kill -9 "$pid" && echo "$now webview $3" >> "$ACTS" && echo "done: ended webview $pid ($(( big / 1024 )) MB)";;
shed)
  act shed "$2" "$3" 60 || exit 0
  echo "$now shed $3" >> "$ACTS"
  pkill -9 -f "copilot-runtime"; pkill -9 -f "copilot-sdk/cli"; pkill -9 -f "agency copilot"; sleep 1
  pkill -9 -f "GitHub Copilot.app/Contents/MacOS/github"
  echo "done: ended the GitHub Copilot app";;
kick)
  /bin/launchctl kickstart -k "gui/$(id -u)/bot.ouro.housesitter.guard" 2>&1 && echo "done: restarted the guard";;
esac
