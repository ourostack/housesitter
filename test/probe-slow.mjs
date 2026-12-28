// Probe for #1779, never merged: logs every command that takes 3 s or more, and what lsof waits on while it is stuck.
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

fs.writeFileSync('/tmp/stuck.sh', `sleep 15
if pgrep -x lsof > /dev/null; then
  echo "STUCK at $(date +%T), load $(sysctl -n vm.loadavg)"
  ps -axo pid,state,etime,command | grep '[l]sof'
  sample lsof 2 -mayDie 2>&1 | sed -n '/Call graph/,/Total number/p' | head -40
  for how in '-b' '-b -u 501' '-u 501'; do
    s=$(date +%s)
    lsof -nP -w $how -a -d cwd -F pn > /tmp/alt.txt 2> /tmp/alt.err; c=$?
    echo "ALT lsof $how: exit $c, $(($(date +%s) - s)) s, $(grep -c '^p' /tmp/alt.txt) processes, $(grep -c '^n/' /tmp/alt.txt) folders"
  done
fi
`);
const real = cp.spawnSync;
cp.spawnSync = (cmd, args, o) => {
  const t = Date.now(), lsof = String(cmd).endsWith('lsof');
  const kid = lsof ? cp.spawn('/bin/sh', ['-c', 'exec /bin/sh /tmp/stuck.sh >> /tmp/stuck.log 2>&1'], { detached: true, stdio: 'ignore' }) : null;
  const r = real(cmd, args, o), ms = Date.now() - t;
  if (kid) { if (ms < 15000) { try { process.kill(-kid.pid); } catch { /* ended */ } } kid.unref(); }
  if (ms >= 3000 || r.error) console.log(`PROBE slow ${ms} ms: ${cmd} ${(args || []).join(' ').slice(0, 160)} -> status ${r.status} signal ${r.signal} error ${r.error?.code} stdout ${r.stdout?.length} limit ${o?.timeout}`);
  return r;
};
syncBuiltinESMExports();
