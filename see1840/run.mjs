import fs from 'node:fs'; import os from 'node:os'; import { spawnSync } from 'node:child_process';
const hs = process.argv[2], H = os.homedir(), LABEL = `gui/${process.getuid()}/bot.ouro.housesitter.check-in`;
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000)), sh = (c) => spawnSync('/bin/sh', ['-c', c], { encoding: 'utf8' }).stdout.trim();
const V = spawnSync(hs, ['--version'], { encoding: 'utf8' }).stdout.trim();
const read = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const logs = () => sh(`cat "${H}"/Library/Logs/housesitter-check-in*.log "${H}"/Library/Logs/housesitter/*check-in*.log 2>/dev/null`);
const has = (names) => fs.writeFileSync('/tmp/status.json', JSON.stringify({ BackendState: 'Running', TUN: true, Self: {}, Peer: Object.fromEntries(names.map((n) => [n, { DNSName: `kvm-${n}.example.ts.net.`, Tags: ['tag:kvm'], Online: true }])) }));
const running = () => /\bpid = \d+/.test(sh(`launchctl print ${LABEL}`)), idle = async () => { for (let i = 0; i < 240 && running(); i++) await sleep(0.5); };
const by = (l) => ['kvm-a', 'kvm-b', 'kvm-c'].map((k) => [k, l.filter((x) => x === k).length]).filter(([, n]) => n).map((x) => x.join(' x')).join(', ') || 'none';
const job = async (name, mode, down = '', times = 2) => {
  for (let i = 1; i <= times; i++) {
    await idle();
    fs.writeFileSync('/tmp/mode', `${mode}\n`); fs.writeFileSync('/tmp/down', down);
    for (const f of ['/tmp/got', '/tmp/asked']) fs.writeFileSync(f, '');
    const mark = logs().length; const t = Date.now();
    sh(`launchctl kickstart ${LABEL}`); await sleep(1); await idle();
    const code = /last exit code = (\S+)/.exec(sh(`launchctl print ${LABEL}`))?.[1];
    console.log(`RESULT ${V} | ${name} | run ${i} | reached: ${by(read('/tmp/got'))} | exit ${code} | tailscale asked ${read('/tmp/asked').length} | ${Math.round((Date.now() - t) / 1000)} s`);
    for (const l of [...new Set(logs().slice(mark).split('\n').filter(Boolean))].slice(0, 5)) console.log(`   LOG ${l.slice(0, 420)}`);
  }
};
const hand = async (name, mode) => {
  await idle(); sh(`launchctl bootout ${LABEL}`); // so the job's own run can't be counted here
  fs.writeFileSync('/tmp/mode', `${mode}\n`); fs.writeFileSync('/tmp/down', '-'); for (const f of ['/tmp/got', '/tmp/asked']) fs.writeFileSync(f, '');
  const r = spawnSync(hs, ['fleet', 'check-in'], { encoding: 'utf8', timeout: 120000 });
  console.log(`RESULT ${V} | by hand: ${name} | reached: ${by(read('/tmp/got'))} | exit ${r.status} | tailscale asked ${read('/tmp/asked').length}\n   SAID ${(r.stdout + r.stderr).trim().slice(0, 600).replaceAll('\n', '\n   SAID ')}`);
  sh(`launchctl bootstrap gui/${process.getuid()} "${H}/Library/LaunchAgents/bot.ouro.housesitter.check-in.plist"`); await sleep(2);
};
console.log('VERSION', V); has(['a', 'b']); fs.writeFileSync('/tmp/down', '-'); fs.writeFileSync('/tmp/mode', 'good\n');
const r = spawnSync(hs, ['fleet', 'check-in', '--install', '--as', 'Pretend Mac', '--kind', 'personal', '--json'], { encoding: 'utf8', timeout: 240000 });
console.log(`INSTALL exit ${r.status} ${r.stdout.slice(0, 600)} ${r.stderr.slice(0, 600)}`); console.log('JOB', sh(`launchctl print ${LABEL} | grep -E "state|program|runs|exit code"`));
if (!sh(`launchctl print ${LABEL}`)) { console.log('NO JOB'); process.exit(1); }
await job('Tailscale answers properly', 'good');
await job('words once, then its status (as reported)', 'words once', '-', 3);
await job('words every time (as reported)', 'words always', '-', 3);
await job('words every time, one KVM down', 'words always', 'kvm-a');
await job('words every time, both KVMs down', 'words always', 'kvm-a kvm-b');
await job('words every time, both KVMs back', 'words always');
for (const m of ['empty', 'cut', 'stderr', 'exit1', 'hangs']) { await job(`${m} once`, `${m} once`); await job(`${m} every time`, `${m} always`); }
has(['b', 'c']); await job('kvm-a left and kvm-c joined, good answer', 'good');
await job('words every time after that', 'words always');
await job('back to normal', 'good');
await hand('words once', 'words once'); await hand('words every time', 'words always'); await hand('good', 'good');
await job('the job after that, words every time', 'words always');
await idle();
const saved = sh(`grep -rlF kvm-b.example "${H}/.local" "${H}/.config" "${H}/.housesitter" "${H}/Library/Application Support" "${H}/Library/Caches" 2>/dev/null`).split('\n').filter((f) => f && !/node_modules/.test(f));
console.log('SAVED IN', saved.join(' ') || 'nothing');
for (const f of saved) fs.renameSync(f, `${f}.aside`);
await job('words every time, nothing saved', 'words always');
await job('good again after that', 'good');
