#!/bin/sh
# Puts Housesitter back on the engine he was on before set-up.sh, or takes him off a KVM he was new on. His memory stays where it is.
D=${HOUSESITTER_DATA:-/userdata}/ouro
INIT=${HOUSESITTER_INIT:-/etc/init.d}
. "$D/env.sh"
B=$(ls -d "$HOME"/AgentBundles/*.ouro | head -1)
"$INIT/S99ouro-v2" stop
rm -f "$INIT/S99ouro-v2" "$D/stopped-on-purpose"
# Which engine he is on is told by this file: page.py and watch.py look for it.
at=$(date -u +%Y%m%dT%H%M%SZ)
for f in ouro.db ouro.db-wal ouro.db-shm; do [ ! -e "$B/state/$f" ] || mv "$B/state/$f" "$B/state/$f.v2-$at"; done
if [ -x "$INIT/S99ouro" ]; then
  [ ! -f "$D/agent.json.before-v2" ] || cp "$D/agent.json.before-v2" "$B/agent.json"
  "$INIT/S99ouro" start; "$INIT/S99housesitter-watch" restart
  echo "✓ back on the old engine: $("$INIT/S99ouro" status)"
else
  "$INIT/S99housesitter-watch" stop; "$INIT/S99housesitter-samples" stop
  crontab -l 2>/dev/null | grep -v boot-start.sh | crontab -
  mv "$B" "$D/taken-off-$at"
  echo "✓ Housesitter is off this KVM. The sitter goes on as before"
fi
