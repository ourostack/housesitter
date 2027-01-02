// The KVM's memory sampler against a pretend /proc: it names the largest processes and keeps its files small.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = path.join(import.meta.dirname, '..', 'device', 'ouro-agent', 'memsample.sh');

function kvm() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-memsample-'));
  const proc = path.join(d, 'proc');
  const add = (pid, rss, cmd) => {
    fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
    fs.writeFileSync(path.join(proc, String(pid), 'status'), `Name:\tx\nPid:\t${pid}\n${rss ? `VmRSS:\t   ${rss} kB\n` : ''}`);
    if (cmd) fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), cmd.replaceAll(' ', '\0'));
  };
  add(1, 100, 'init');
  add(2, 0, ''); // a kernel thread
  add(3, 90000, 'python3 /etc/kvmd/user/housesitter/sitter.py run');
  add(4, 500000, 'kvmd/streamer: /usr/bin/ustreamer');
  add(5, 700, null); // ended before its command line was read
  for (let p = 10; p < 20; p++) add(p, 1000 + p, `helper ${p}`);
  fs.writeFileSync(path.join(proc, 'meminfo'), 'MemFree: 5000 kB\nMemAvailable: 33000 kB\nSlab: 70 kB\nSUnreclaim: 20 kB\nCmaFree: 9 kB\nAnonPages: 8 kB\nShmem: 7 kB\nCached: 6 kB\n');
  const out = path.join(d, 'samples', 'mem.csv');
  const top = path.join(d, 'samples', 'top.log');
  const run = (env) => { const r = spawnSync('/bin/sh', [SCRIPT, out], { encoding: 'utf8', env: { ...process.env, PROC: proc, EVERY: '0', ...env } }); assert.equal(r.status, 0, r.stderr); assert.equal(r.stderr, ''); };
  return { d, proc, out, top, add, run };
}

test('memsample names the 8 largest processes, stays quiet about ones that ended, and trims its files', () => {
  const { out, top, run } = kvm();
  run({ SAMPLES: '3' });
  const csv = fs.readFileSync(out, 'utf8').trim().split('\n');
  assert.equal(csv.length, 4, 'a header and three samples');
  assert.match(csv[1], /,33000,5000,.*,0,0,90000$/);
  const lines = fs.readFileSync(top, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2, 'every other sample');
  const parts = lines[0].split(' | ');
  assert.match(parts[0], /avail_kb=33000 anon_kb=8 shmem_kb=7 cached_kb=6 slab_kb=70 slab_fixed_kb=20 cma_free_kb=9/);
  assert.equal(parts.length, 9);
  assert.equal(parts[1].trim(), '500000 4 kvmd/streamer: /usr/bin/ustreamer');
  assert.match(parts[2], /^90000 3 python3 .*sitter\.py run/);

  for (const f of [out, top]) fs.writeFileSync(f, 'x'.repeat(3000));
  run({ SAMPLES: '1', MAX_KB: '2' });
  for (const f of [out, top]) { assert.equal(fs.statSync(`${f}.1`).size, 3000); assert.ok(fs.statSync(f).size < 2000); }
});

test("the agent's memory counts ouro-v2 itself and his helpers, and not the sitter", () => {
  const { out, add, run } = kvm();
  add(30, 75000, '/userdata/ouro/home/.local/bin/ouro-v2 up --foreground --bundle /userdata/ouro/home/AgentBundles/Housesitter.ouro');
  add(31, 20000, 'python3 /userdata/ouro/home/.ouro-cli/plugins/housesitter/watch.py');
  run({ SAMPLES: '1' });
  assert.match(fs.readFileSync(out, 'utf8').trim(), /,95000,2,90000$/);
});

test('low memory for ten minutes in a row saves the logs and restarts the KVM once; a dip or a fresh boot does not', () => {
  const { d, proc, top, run } = kvm(); // 33 MB available
  const logs = path.join(d, 'log');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'kvmd.log'), 'no signal\n');
  const reboots = () => (fs.existsSync(path.join(d, 'reboots')) ? fs.readFileSync(path.join(d, 'reboots'), 'utf8').length / 2 : 0);
  const script = path.join(d, 'reboot.sh');
  fs.writeFileSync(script, `#!/bin/sh\necho x >> "${d}/reboots"\n`, { mode: 0o755 });
  const env = { LOGS: logs, REBOOT: script };
  fs.writeFileSync(path.join(proc, 'uptime'), '1700.5 1\n');
  run({ ...env, SAMPLES: '24' });
  assert.equal(reboots(), 0, 'up less than half an hour');
  fs.writeFileSync(path.join(proc, 'uptime'), '9000.5 1\n');
  run({ ...env, SAMPLES: '18' });
  assert.equal(reboots(), 0, 'nine minutes');
  run({ ...env, SAMPLES: '20' });
  assert.equal(reboots(), 1);
  assert.equal(fs.readFileSync(path.join(d, 'samples', 'low-memory', 'kvmd.log'), 'utf8'), 'no signal\n');
  assert.match(fs.readFileSync(top, 'utf8'), /restarting the KVM: under 150 MB available for 10 minutes/);
  run({ ...env, SAMPLES: '40', LOW_KB: '32000' });
  assert.equal(reboots(), 1, 'enough memory');
});
