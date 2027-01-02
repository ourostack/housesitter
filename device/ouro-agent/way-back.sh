#!/bin/sh
# Puts Housesitter back on the engine he was on before set-up.sh, or takes him off a KVM he was new on. His memory stays where it is.
# The old engine doesn't know his other strands: both would answer, and his old settings would reach them. So it first asks for those to
# be taken off; `--anyway` goes back at once.
D=${HOUSESITTER_DATA:-/userdata}/ouro
INIT=${HOUSESITTER_INIT:-/etc/init.d}
. "$D/env.sh"
B=$(ls -d "$HOME"/AgentBundles/*.ouro 2>/dev/null | head -1)
[ -n "$B" ] || { echo "✗ Housesitter doesn't live on this KVM"; exit 1; }
if [ -x "$INIT/S99ouro" ] && [ "$1" != --anyway ]; then
  others=$(ouro-v2 doctor --bundle "$B" --json 2>/dev/null | python3 -c 'import json, sys
print(", ".join(c["name"] for c in json.load(sys.stdin)["data"]["copies"] if not c.get("here") and (c.get("unreadable") or c.get("alive") and not c.get("stopped"))))' 2>/dev/null) ||
    { echo "✗ he can't say whether he also lives on another KVM. If he doesn't, or it can't wait: $0 --anyway. Nothing was changed"; exit 1; }
  [ -z "$others" ] || { echo "✗ he also lives on $others. Run way-back.sh there first, or here with --anyway. Nothing was changed"; exit 1; }
fi
# The sitter is told that he is silent because of this. If this is cut off, the mark ends by itself.
drill() { python3 "$(dirname "$0")/drill.py" "$D/housesitter" "$@"; }
waits=$(drill waiting); [ -z "$waits" ] || echo "· $waits"
trap 'drill end $? || :' EXIT
drill start "taking Housesitter off ouro-v2" 20 || echo "· the sitter couldn't be told of this work, so it may say he has not replied"
if [ -x "$INIT/S99ouro-v2" ]; then "$INIT/S99ouro-v2" stop; fi
rm -f "$D/records-on-v2" # first, so that a move after this brings his records again wherever this is cut off
# Which engine he is on is told by this file: page.py and watch.py look for it.
at=$(date -u +%Y%m%dT%H%M%SZ)
for f in ouro.db ouro.db-wal ouro.db-shm; do [ ! -e "$B/state/$f" ] || mv "$B/state/$f" "$B/state/$f.v2-$at"; done
rm -f "$INIT/S99ouro-v2"
if [ -x "$INIT/S99ouro" ]; then
  [ ! -f "$D/agent.json.before-v2" ] || mv "$D/agent.json.before-v2" "$B/agent.json"
  # The old engine runs, but hands nothing to an agent marked as ouro-v2's. ouro-v2 has no command that takes its mark away.
  python3 - "$B/bundle-meta.json" <<'P' || { echo "✗ he is still marked as ouro-v2's, so the old engine would answer nobody. Put $B/bundle-meta.json right, then run this again"; exit 1; }
import json, os, sys
path = sys.argv[1]
if os.path.exists(path):
    with open(path) as f:
        meta = json.load(f)
    if meta.get("engine") == "rust-v2":
        before = meta.pop("previousEngine", None)
        del meta["engine"]
        if before:
            meta["engine"] = before
        if isinstance(meta.get("migrations"), dict):
            meta["migrations"].pop("arcV1Import", None)
            if not meta["migrations"]:
                del meta["migrations"]
        with open(path + ".new", "w") as f:
            json.dump(meta, f, indent=2)
        os.replace(path + ".new", path)
P
  "$INIT/S99ouro" start; "$INIT/S99housesitter-watch" restart
  echo "✓ back on the old engine: $("$INIT/S99ouro" status)"
else
  "$INIT/S99housesitter-watch" stop; "$INIT/S99housesitter-samples" stop
  crontab -l 2>/dev/null | grep -v boot-start.sh | crontab -
  mv "$B" "$D/taken-off-$at"
  echo "✓ Housesitter is off this KVM. The sitter goes on as before"
fi
rm -f "$D/stopped-on-purpose" # last: until now it kept the minute's `keep` from starting him again
