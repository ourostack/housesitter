#!/bin/sh
# Run every minute from root's crontab. After the 2026-11-10 reboot test, rcS never started the S99housesitter* or
# S99ouro scripts, so this doesn't depend on it. Every run: the sitter (an idempotent start; a no-op while it runs),
# and the video encoder's memory (below). First run after each boot (marker in /run, which is tmpfs): Housesitter's
# sampler, daemon and watcher. Once per boot only, so the ouro supervisor's own circuit breaker and a deliberate
# `ouro stop` are respected.
DATA=${HOUSESITTER_DATA:-/userdata}
LOG=$DATA/ouro/samples/boot-start.log
# The sitter keeps its state on /userdata. On 2026-12-20 two logs filled it, and the sitter could not answer the Mac's
# watch. Under 64 MB free, clear logs over 1 MB, largest first, until 128 MB is free: a log is emptied, so its writer
# keeps going; a compressed old one is deleted. The logs of the
# sitter and the watcher, and an agent's session history (.ndjson outside a logs folder), are never touched.
# The watcher's log is kept to 4 MB, plus one older copy, because nothing else limits it.
W=$DATA/ouro/housesitter/watch.log
[ -f "$W" ] && [ "$(wc -c <"$W")" -gt 4194304 ] && cp "$W" "$W.1" && : >"$W"
free_kb() { df -k "$DATA" | awk 'NR==2{print $4}'; }
if [ "$(free_kb)" -lt 65536 ]; then
  find "$DATA/ouro" -xdev -type f \( -name '*.log' -o -name '*.log.[0-9]' -o -name '*.csv' -o -name '*.csv.[0-9]' -o -path '*/logs/*.ndjson' -o -path '*/logs/*.ndjson.gz' \) \
    ! -name 'sitter.log*' ! -name 'watch.log*' -size +2048 -exec du -k {} \; | sort -rn | while read -r kb f; do
    [ "$(free_kb)" -lt 131072 ] || break
    case "$f" in *.gz) rm -f "$f" ;; *) : >"$f" ;; esac
    echo "$(date -u +%FT%TZ) $DATA nearly full: cleared $f (${kb} KB)" >>"$LOG"
  done
fi
# Node's compile cache keeps every version's files and is never cleaned: 90 MB by 2026-12-23. Once a day, drop what no start
# has read for 20 days; Node writes again what it needs.
S=$DATA/ouro/samples/compile-cache-cleaned
if [ -z "$(find "$S" -mtime -1 2>/dev/null)" ]; then
  touch "$S"
  find "$DATA/ouro/home/.ouro-cli/cache/node-compile" -type f -atime +20 -exec rm -f {} + 2>/dev/null || :
fi
/etc/init.d/S99housesitter status >/dev/null 2>&1 || { /etc/init.d/S99housesitter start; echo "$(date -u +%FT%TZ) started the sitter" >>$LOG; }
# kvmd's streamer needs 64 KB (order-4) contiguous kernel blocks to start its encoder. This kernel has no compaction,
# so when free memory fragments the encoder fails ("open valloc failed", "page allocation failure: order:4") and the
# sitter loses its picture (2026-11-10: 117 of 144 starts failed in half an hour). Dropping the page cache lets the
# freed pages merge back. Done only when order-4-and-up free blocks fall under FRAG_MIN.
# It costs every program its own code, read again from slow storage. With an agent starting and little memory left, that
# stalled the whole KVM for minutes (2026-12-24), and 9 drops in 10 merged nothing. So: never with under 300 MB
# available, and after one that didn't help, not for 10 minutes.
FRAG_MIN=250
PROC=${HOUSESITTER_PROC:-/proc}
NO_HELP=${HOUSESITTER_RUN:-/run}/housesitter-cache-drop-no-help
blocks() { awk '/Normal/{n=0; for(i=9;i<=NF;i++) n+=$i; print n}' "$PROC/buddyinfo"; }
big=$(blocks)
if [ -n "$big" ] && [ "$big" -lt "$FRAG_MIN" ] && [ "$(awk '/^MemAvailable:/{print $2}' "$PROC/meminfo")" -ge 300000 ] \
  && [ -z "$(find "$NO_HELP" -mmin -10 2>/dev/null)" ]; then
  sync; echo 1 > "$PROC/sys/vm/drop_caches"
  now=$(blocks)
  [ "$now" -ge $((big + 10)) ] || : >"$NO_HELP"
  echo "$(date -u +%FT%TZ) fragmented ($big free blocks of 64 KB+): dropped the page cache, now $now" >>"$LOG"
fi
# Which engine Housesitter lives on. On ouro-v2 the old one stays installed to go back to, and never starts beside it. Nothing else
# on this firmware starts a program again when it ends, so every minute v2's own script does, unless it was stopped on purpose.
E=S99ouro
if [ -x /etc/init.d/S99ouro-v2 ]; then E=S99ouro-v2; /etc/init.d/S99ouro-v2 keep >>"$LOG" 2>&1; fi
M=/run/housesitter-boot-started
[ -f $M ] && exit 0
touch $M
for s in S99housesitter-samples $E S99housesitter-watch; do
  /etc/init.d/$s start >/dev/null 2>&1
  echo "$(date -u +%FT%TZ) boot start $s: $(/etc/init.d/$s status 2>&1 | tail -1)" >>$LOG
done
