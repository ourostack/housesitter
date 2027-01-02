#!/bin/sh
# Puts Housesitter on this KVM, on ouro-v2, or finishes what an earlier run began: `housesitter strand <mac>` sends this folder and the
# plugin to /userdata/ouro/kit and runs it as root. Each step looks first whether it is done, so it can be run again at any time.
# On a KVM where he lives on the old engine it moves him, and `way-back.sh` puts him back. The sitter is never touched.
# usage: set-up.sh <the Mac's hostname>
set -e
MAC=$1
D=${HOUSESITTER_DATA:-/userdata}/ouro
KIT=$(cd "$(dirname "$0")" && pwd)
INIT=${HOUSESITTER_INIT:-/etc/init.d}
ETC=${HOUSESITTER_ETC:-/etc}
CAME=$D/records-on-v2 # his records from the old engine are all in the new one. ouro.db can't tell: it is there before they are
[ -n "$MAC" ] || { echo "usage: set-up.sh <the Mac's hostname>"; exit 2; }
step() { echo "· $*"; }
stop() { echo "✗ $*"; exit 1; }
free_kb() { awk '/^MemAvailable:/{print $2}' "${HOUSESITTER_PROC:-/proc}/meminfo"; }
disk_kb() { df -k "$D" | awk 'NR==2{print $4}'; }
mkdir -p "$D/bin" "$D/samples" "$D/housesitter" "$D/secrets" "$D/tmp"

WEB=${HOUSESITTER_HOME:-$ETC/kvmd/user/housesitter}
if [ -f "$WEB/page.py" ]; then
  grep -q AgentV2 "$WEB/page.py" || stop "the page on this KVM can't talk to ouro-v2 yet: run housesitter update-kvm first. Nothing was changed"
fi
if [ -f "$D/home/.ouro-cli/plugins/housesitter/watch.py" ]; then
  grep -q on_v2 "$D/home/.ouro-cli/plugins/housesitter/watch.py" || stop "the plugin on this KVM can't talk to ouro-v2 yet: run housesitter update-kvm first. Nothing was changed"
fi
[ "$(free_kb)" -ge 256000 ] || stop "only $(free_kb) kB of memory is available, and the sitter needs its share. Nothing was changed; run it again later"
[ -x "$D/home/.local/bin/ouro-v2" ] || [ "$(disk_kb)" -ge 204800 ] || stop "only $(disk_kb) kB is free on the KVM, and this needs 200 MB. Nothing was changed"

# 1. What this KVM is told. Settings somebody chose stay; only missing ones are added.
[ -f "$D/env.sh" ] || { echo "# Housesitter's environment on this KVM: source it before any ouro command." >"$D/env.sh"; chmod 600 "$D/env.sh"; }
[ ! -f "$D/strand.env" ] || . "$D/strand.env" # from the KVM he already lives on: BUNDLE_REMOTE, AGENT, and the peer gists where they aren't the usual ones
has() { grep -q "^export $1=" "$D/env.sh"; }
put() { has "$1" || echo "export $1=$2" >>"$D/env.sh"; }
put HOME "$D/home"
put OURO_VAULT_UNLOCK_STORE plaintext-file
put TMPDIR "$D/tmp"
put HOUSESITTER_MAC "$MAC"
# One strand watches the KVMs' heartbeats: the one that did before. Where he is new he leaves that alone.
ls -d "$D"/home/AgentBundles/*.ouro >/dev/null 2>&1 || put HOUSESITTER_FLEET_GIST none
put HOUSESITTER_PEER_NAME "housesitter@$MAC-kvm"
put HOUSESITTER_AGENT_STATE "$D/home/AgentBundles/${AGENT:-Housesitter}.ouro/state"
[ -z "$PEER_IN" ] || put HOUSESITTER_PEER_IN "$PEER_IN"
[ -z "$PEER_OUT" ] || put HOUSESITTER_PEER_OUT "$PEER_OUT"
grep -q '/home/.local/bin' "$D/env.sh" || echo "export PATH=$D/home/.local/bin:$D/git/bin:\$PATH" >>"$D/env.sh"
. "$D/env.sh"
MAC=$HOUSESITTER_MAC # one set here before goes on being its name
step "settings for $MAC in env.sh"

# 2. git, for the memory he shares with himself on the other KVMs. The firmware has none; this one runs on its own loader.
if ! git --version >/dev/null 2>&1; then
  [ -x "$D/git/bin/git" ] || stop "$D/git is missing: run housesitter strand with --from a KVM he already lives on"
  [ -e /lib/ld-musl-aarch64.so.1 ] || ln -s "$D/git/lib/ld-musl-aarch64.so.1" /lib/ld-musl-aarch64.so.1
  [ -s /etc/ld-musl-aarch64.path ] || printf '%s\n' "$D/git/lib" "$D/git/usr/lib" >/etc/ld-musl-aarch64.path
  git --version >/dev/null || stop "git doesn't run here"
fi
step "$(git --version)"

# 3. Something to tell this machine from the others by. A KVM's own hostname is the same on every one.
[ -s "$ETC/machine-id" ] || tr -d - </proc/sys/kernel/random/uuid >"$ETC/machine-id"
ID=$HOME/.ouro-cli/machine.json
mkdir -p "$HOME/.ouro-cli"
[ -s "$ID" ] && grep -q "\"$MAC-kvm\"" "$ID" || python3 - "$ID" "$MAC-kvm" <<'P'
import json, os, sys, uuid
path, name = sys.argv[1:]
try:
    with open(path) as f:
        it = json.load(f)
except (OSError, ValueError):
    it = {"schemaVersion": 1, "machineId": "machine_" + uuid.uuid4().hex}
it["hostnameAliases"] = [name] + [a for a in it.get("hostnameAliases", []) if a != name]
with open(path + ".new", "w") as f:
    json.dump(it, f, indent=2)
os.chmod(path + ".new", 0o600)
os.replace(path + ".new", path)
P
step "this strand is called $MAC-kvm"

# 4. The engine: the newest release, checked against GitHub's own digest. It updates itself after that (S99ouro-v2).
[ -x "$HOME/.local/bin/ouro-v2" ] || python3 "$KIT/get-ouro-v2.py" "$HOME/.local/bin"
step "$(ouro-v2 --version)"

# 5. The plugin, his hands on the Mac. `housesitter update-kvm` keeps it new from here on.
P=$HOME/.ouro-cli/plugins/housesitter
[ -f "$P/mcp/server.py" ] || { mkdir -p "$HOME/.ouro-cli/plugins"; rm -rf "$P.coming" "$P"; cp -r "$KIT/plugin" "$P.coming"; mv "$P.coming" "$P"; }
step "plugin $(sed -n 's/.*"version": *"\([0-9.]*\)".*/\1/p' "$P/.claude-plugin/plugin.json")"

# 6. Himself.
B=$HOME/AgentBundles/${AGENT:-Housesitter}.ouro
if [ ! -d "$B" ]; then
  [ -n "$BUNDLE_REMOTE" ] || stop "nothing says where his memory is kept: run housesitter strand with --from a KVM he already lives on"
  rm -rf "$B.coming"; mkdir -p "$HOME/AgentBundles"
  git clone -q "$BUNDLE_REMOTE" "$B.coming" # a clone that was cut off is never taken for him
  mv "$B.coming" "$B"
fi
step "his memory, at $(git -C "$B" rev-parse --short HEAD)"

# 7. Can he think here? Asked before anything that runs is stopped.
ouro-v2 models --test --bundle "$B" --json >"$D/samples/models-test.json" 2>/dev/null || stop "his model doesn't answer with the sign-in in his vault: $(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["error"]["problem"][:300])' "$D/samples/models-test.json" 2>/dev/null). Nothing that runs was stopped"
step "his model answers"

# From here on he can be silent because of this, so the sitter is told. If this is cut off, the mark ends by itself.
WATCH= # whether his watcher has to be started again
over() {
  rc=$?
  [ -z "$WATCH" ] || "$INIT/S99housesitter-watch" start >/dev/null 2>&1 || :
  python3 "$KIT/drill.py" "$D/housesitter" end $rc || :
}
trap over EXIT
python3 "$KIT/drill.py" "$D/housesitter" start "putting Housesitter on ouro-v2" 20 || step "the sitter couldn't be told of this work, so it may say he has not replied"

# 8. Off the old engine, if he is on it here. It stays installed.
if [ -x "$INIT/S99ouro" ] && { [ ! -f "$CAME" ] || pgrep -f daemon-entry.js >/dev/null; }; then
  if pgrep -f daemon-entry.js >/dev/null; then python3 "$KIT/keep-talk.py" "$B" || step "what was said in the app stays on the old engine"; fi
  # His watcher would start the old engine again to hand it a message. However this ends, the watcher goes on.
  WATCH=1
  "$INIT/S99housesitter-watch" stop >/dev/null 2>&1 || :
  "$INIT/S99ouro" stop >/dev/null 2>&1 || :
  n=0; while pgrep -f daemon-entry.js >/dev/null && [ $n -lt 60 ]; do sleep 1; n=$((n + 1)); done
  ! pgrep -f daemon-entry.js >/dev/null || stop "the old engine won't stop, so the new one isn't started beside it. Look at $INIT/S99ouro status"
  [ -f "$D/agent.json.before-v2" ] || { cp "$B/agent.json" "$D/agent.json.before-v2.new" && mv "$D/agent.json.before-v2.new" "$D/agent.json.before-v2"; }
  step "the old engine has stopped"
fi
python3 "$KIT/agent-json-v2.py" "$B/agent.json" "$D/env.sh" "$P/mcp/server.py"
[ -f "$CAME" ] || ouro-v2 migrate-arc --bundle "$B" --json >"$D/samples/migrate-arc.json" || stop "his records didn't come over: see $D/samples/migrate-arc.json. Run this again, or put the old engine back: sh $KIT/way-back.sh --anyway"
: >"$CAME"
step "his settings and records are ready for ouro-v2"

# 9. What starts him, wakes him and keeps count of the memory.
for f in boot-start.sh memsample.sh publish-agent-status.py; do cp "$KIT/$f" "$D/bin/.$f.new"; chmod 755 "$D/bin/.$f.new"; mv "$D/bin/.$f.new" "$D/bin/$f"; done
for f in S99housesitter-samples S99housesitter-watch S99ouro-v2; do cp "$KIT/$f" "$INIT/.$f.new"; chmod 755 "$INIT/.$f.new"; mv "$INIT/.$f.new" "$INIT/$f"; done
crontab -l 2>/dev/null | grep -q boot-start.sh || { crontab -l 2>/dev/null; echo "* * * * * $D/bin/boot-start.sh # Housesitter: the agent, its watcher and its memory samples"; } | crontab -
"$INIT/S99ouro-v2" start
n=0
# Until his first turn ouro-v2 says null for can_answer, which is fine: his model answered above.
until ouro-v2 status --bundle "$B" --json 2>/dev/null | python3 -c 'import json,sys; d = json.load(sys.stdin)["data"]; sys.exit(not d["ready"] or d["can_answer"] is False)' 2>/dev/null; do
  n=$((n + 1)); [ $n -lt 60 ] || stop "he started and can't answer: ouro-v2 status --bundle $B. To put the old engine back: sh $KIT/way-back.sh --anyway"
  sleep 2
done
"$INIT/S99housesitter-samples" stop; "$INIT/S99housesitter-samples" start; "$INIT/S99housesitter-watch" restart
echo "✓ Housesitter lives on $MAC's KVM: $(ouro-v2 --version), $(free_kb) kB of memory free"
