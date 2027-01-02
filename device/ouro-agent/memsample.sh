#!/bin/sh
# Housesitter memory sampler, in /userdata so samples survive reboots. Every 30 s, one line in mem.csv: the KVM's memory, the
# sitter's heartbeat (status.json "at", written every look) and what the agent's processes hold. Every minute, one line in
# top.log: the kernel's own share and the 8 largest processes, so a drop in memory names what took it.
# If avail falls and none of these numbers rises, a driver holds the memory.
# On 2026-12-21 a leak left the KVM thrashing for five hours, blind and off the network. So when available memory stays
# under LOW_KB for LOW_LOOKS minutes in a row, and the KVM has been up half an hour, it saves the logs that live in
# memory (low-memory/, the last time only) and restarts itself. Replayed on six weeks of samples, 150 MB fires once: that
# day, 18 minutes before it locked up. 120 MB fires too late.
# Each file is kept to MAX_KB, plus one older copy.
OUT=${1:-/userdata/ouro/samples/mem.csv}
TOP=$(dirname "$OUT")/top.log
PROC=${PROC:-/proc}
MAX_KB=${MAX_KB:-4096}
LOW_KB=${LOW_KB:-153600}
LOW_LOOKS=${LOW_LOOKS:-10}
LOGS=${LOGS:-/var/log}
DMABUF=/sys/kernel/debug/dma_buf/bufinfo
mkdir -p "$(dirname "$OUT")"
trim() { [ -f "$1" ] && [ "$(( $(wc -c < "$1") / 1024 ))" -ge "$MAX_KB" ] && mv -f "$1" "$1.1"; return 0; }
args() { { tr '\0' ' ' < "$PROC/$1/cmdline"; } 2>/dev/null; } # a process can end between two reads
kb() { awk -v k="$1:" '$1 == k {print $2}' "$PROC/meminfo"; }
# "rss_kb pid" of every process that has any, largest first
rss() { cat "$PROC"/[0-9]*/status 2>/dev/null | awk '/^Pid:/{p=$2} /^VmRSS:/{print $2, p}' | sort -rn; }
restart_low() {
  keep=$(dirname "$OUT")/low-memory; mkdir -p "$keep"
  cp "$LOGS"/kvmd.log* "$LOGS"/messages "$keep/" 2>/dev/null
  dmesg 2>/dev/null | tail -500 > "$keep/dmesg"
  echo "$at restarting the KVM: under $((LOW_KB / 1024)) MB available for $low minutes (logs in $keep)" >> "$TOP"
  sync; ${REBOOT:-reboot}
}
n=0; low=0
while true; do
  now=$(date +%s); at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  st=/etc/kvmd/user/housesitter/status.json
  sat=$(grep -o '"at": *[0-9]*' "$st" 2>/dev/null | head -1 | grep -o '[0-9]*$') # the first: later ones belong to other fields
  sstate=$(grep -o '"state": *"[a-z_-]*"' "$st" 2>/dev/null | head -1 | cut -d'"' -f4)
  age=""; [ -n "$sat" ] && age=$(( now - sat / 1000 ))
  arss=0; an=0; prss=0; top=""; i=0
  while read -r r p; do
    [ -n "$p" ] || continue
    c=$(args "$p")
    [ $i -lt 8 ] && top="$top | $r $p $(echo "$c" | cut -c1-90)"
    i=$((i + 1))
    case "$c" in
      */userdata/ouro/*node*|*ouro*daemon*|*/bin/ouro-v2\ *|*housesitter/plugin*|*plugins/housesitter*) arss=$((arss + r)); an=$((an + 1)) ;;
      *sitter.py*) prss=$((prss + r)) ;;
    esac
  done <<EOF
$(rss)
EOF
  trim "$OUT"
  [ -s "$OUT" ] || echo "at_utc,epoch,mem_available_kb,mem_free_kb,sitter_at_ms,sitter_age_s,sitter_state,agent_rss_kb,agent_procs,python_rss_kb" > "$OUT"
  echo "$at,$now,$(kb MemAvailable),$(kb MemFree),$sat,$age,$sstate,$arss,$an,$prss" >> "$OUT"
  if [ $((n % 2)) -eq 0 ]; then
    trim "$TOP"
    dma=$(awk '/^Total [0-9]+ objects/{print int($4 / 1024)}' "$DMABUF" 2>/dev/null)
    echo "$at avail_kb=$(kb MemAvailable) anon_kb=$(kb AnonPages) shmem_kb=$(kb Shmem) cached_kb=$(kb Cached) slab_kb=$(kb Slab) slab_fixed_kb=$(kb SUnreclaim) cma_free_kb=$(kb CmaFree) dma_buf_kb=$dma$top" >> "$TOP"
    if [ "$(kb MemAvailable)" -lt "$LOW_KB" ]; then low=$((low + 1)); else low=0; fi
    [ $low -ge "$LOW_LOOKS" ] && [ "$(cut -d. -f1 "$PROC/uptime")" -ge 1800 ] && restart_low && low=0
  fi
  n=$((n + 1))
  [ "$n" = "${SAMPLES:-}" ] && exit 0
  sleep "${EVERY:-30}"
done
