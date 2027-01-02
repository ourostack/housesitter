#!/bin/bash
here=$(cd "$(dirname "$0")" && pwd); fails=0
sw_vers; csrutil status; export SEEN=/tmp/seen
pid() { pgrep -x fseventsd; }; first=$(pid)
ticker() { while :; do : > /tmp/tick.$RANDOM; rm -f /tmp/tick.*; sleep 0.05; done; }
cur() { ( ticker & k=$!; sudo FSEV_SET="$1" lldb -b -p "$(pid)" -o "command script import $here/cursor.py" 2>&1 | grep -E 'PROOF' | grep -v triple; kill $k 2>/dev/null ) ; }
churn() { python3 - "$1" <<'P'
import os,sys,tempfile
d=tempfile.mkdtemp(dir='/tmp',prefix='churn'); os.chdir(d)
for i in range(400000):
    n=f'{sys.argv[1]}-a-fairly-ordinary-file-name-{i}'; open(n,'w').close(); os.unlink(n)
P
}
mkdir -p /private/tmp/watched; cc -framework CoreServices -o /tmp/w "$here/watch.c"; /tmp/w /private/tmp/watched > /tmp/heard & sleep 3
want() { if grep -q "$2" <<< "$3"; then echo "ok   $1: $3"; else echo "FAIL $1: $3"; fails=1; fi; }
heard() { touch "/private/tmp/watched/$1"; for i in $(seq 40); do grep -q "$1" /tmp/heard && break; sleep .5; done; want "the watch from before still hears ($1)" "$1" "$(grep -m1 "$1" /tmp/heard)"; want "same process" "^$first$" "$(pid)"; }
job() { sudo SEEN=$SEEN "$@" "$here/fseventsd-unstick" 2>&1; echo "exit $?"; }
heard a0
want "small: looks at nothing" '^exit 0$' "$(job)"
want "healthy: left as it is" 'not stuck' "$(job OVER=0 MORE=0 | tr '\n' ' ')"; heard a1
want "no growth since: doesn't look again" '^exit 0$' "$(job OVER=0)"
want "no clean-up in time: lets go" 'left alone exit 1' "$(job OVER=0 MORE=-999 WAIT=0 | tr '\n' ' ')"; heard a2
sleep 20; heard a3
echo "== fill the table to its largest"
for i in 1 2 3 4 5 6 7 8 9 10; do cur 0xFFFFFC00 >/dev/null; churn g$i; sleep 5; o=$(cur ""); echo "$i $o"; case $o in *mask=0x3ffff*) break;; esac; done
cur 0xFFFFFC00; churn s1; churn s2; before=$(cur ""); echo "$before"
want "stuck by now" '0xfffffe00' "$before"
want "stuck: put back" 'STUCK, put back to 0 exit 0' "$(job OVER=0 MORE=-999 | tr '\n' ' ')"; heard a4
sleep 60; churn s3; after=$(cur ""); echo "$after"
b=$(sed 's/.*filled=//' <<< "$before") a=$(sed 's/.*filled=//' <<< "$after")
want "moving again" 'moving' "$(grep -q 0xfffffe00 <<< "$after" || echo moving)"
want "fewer slots in use ($b -> $a)" yes "$([ "$a" -lt "$b" ] && echo yes)"
heard a5; exit $fails
