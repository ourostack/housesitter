#!/bin/sh
# Does a refused iptables-restore transaction leave HOUSESITTER_IN and INPUT as they were? Builds the real away
# transaction with sitter.ingress_restore(..., track=True), which asks for connection tracking and is refused by the
# Comet's kernel.
# usage: HS_LAN=<the KVM's LAN address> refused-change.sh > 7-a-refused-change-keeps-the-rules.txt
: "${HS_LAN:?set HS_LAN}"
ssh -i "$HOME/.ssh/housesitter-mini-ecdsa" -o "UserKnownHostsFile=$HOME/.ssh/housesitter-mini-known_hosts" -o BatchMode=yes -o ConnectTimeout=8 -o LogLevel=ERROR "root@$HS_LAN" '
cd /etc/kvmd/user/housesitter
trap "rm -f .before-chain .before-input .after-chain .after-input .refused-tx .refused-out" 0
date -u +"at %H:%M:%SZ"; sha256sum sitter.py
echo "before (HOUSESITTER_IN):"; iptables -S HOUSESITTER_IN | tee .before-chain
echo "before (INPUT):"; iptables -S INPUT | tee .before-input
python3 -c "import sys, sitter; sys.stdout.write(sitter.ingress_restore(\"iptables\", \"tailnet\", sys.stdin.read().splitlines(), track=True))" < .before-input > .refused-tx || exit 1
echo; echo "the transaction:"; sed "s/^/  /" .refused-tx
iptables-restore --noflush < .refused-tx > .refused-out 2>&1; rc=$?
sed "s/^/  stderr: /" .refused-out; echo "iptables-restore exit $rc"
echo; echo "after (HOUSESITTER_IN):"; iptables -S HOUSESITTER_IN | tee .after-chain
echo "after (INPUT):"; iptables -S INPUT | tee .after-input
ok=0
cmp -s .after-chain .before-chain && echo "HOUSESITTER_IN after == before: unchanged" || { echo "HOUSESITTER_IN CHANGED"; ok=1; }
cmp -s .after-input .before-input && echo "INPUT after == before: unchanged" || { echo "INPUT CHANGED"; ok=1; }
exit $ok'
