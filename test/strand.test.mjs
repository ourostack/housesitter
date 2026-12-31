// Housesitter on a KVM's ouro-v2: `housesitter strand` against pretend KVMs, and the scripts it leaves there against a pretend engine.
import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { kit, strand } from '../src/strand.mjs';

const SCRIPTS = fileURLToPath(new URL('../device/ouro-agent/', import.meta.url));
const pack = () => ({ scripts: 'U0NSSVBUUw==', plugin: 'UExVR0lO' });

// A KVM: what its first look says, and how set-up.sh ends.
function kvm(looks, { ends = '· settings\n✓ Housesitter lives on attic\'s KVM: ouro-v2 v2-2.0.344', status = 0 } = {}) {
  const asked = [];
  const ssh = async (cmd, input = '') => {
    asked.push([cmd, input]);
    if (cmd.includes('S99ouro-v2 ] && echo')) return { status: 0, stdout: looks, stderr: '' };
    if (cmd.includes('strand.env')) return { status: 0, stdout: 'T1dO', stderr: '' };
    return cmd.includes('set-up.sh') ? { status, stdout: ends, stderr: '' } : { status: 0, stdout: '', stderr: '' };
  };
  return { ssh, asked };
}

test('a KVM he is new on gets his memory, sign-ins and git from one he lives on, then the kit', async () => {
  const attic = kvm(''), mini = kvm('v2\n/userdata/ouro/home/AgentBundles/Housesitter.ouro\n'), lines = [];
  const r = await strand({ name: 'attic', host: 'attic', ssh: attic.ssh, from: { name: 'mini', ssh: mini.ssh }, pack, say: (l) => lines.push(l) });
  assert.deepEqual([r.ok, r.engine, r.text], [true, 'v2', "Housesitter lives on attic's KVM: ouro-v2 v2-2.0.344"]);
  assert.deepEqual(attic.asked.map(([, input]) => input), ['', 'T1dO', 'U0NSSVBUUw==', 'UExVR0lO', '']);
  assert.match(mini.asked[0][0], /rm -f \/userdata\/ouro\/strand\.env$/);
  assert.equal(lines.some((l) => l.includes('T1dO')), false, 'what one strand gives another is never shown');
});

test('he is one agent: without a KVM he lives on, a new one is refused before anything is sent', async () => {
  const attic = kvm('');
  const r = await strand({ name: 'attic', host: 'attic', ssh: attic.ssh, pack });
  assert.equal(r.ok, false);
  assert.match(r.text, /he is one agent.*--from/);
  assert.equal(attic.asked.length, 1);
});

test('on the old engine he is moved, a dry run only says so, and a set-up that stops says why', async () => {
  const old = 'old\n/userdata/ouro/home/AgentBundles/Housesitter.ouro\n';
  const dry = kvm(old);
  assert.match((await strand({ name: 'mini', host: 'mini', ssh: dry.ssh, dryRun: true, pack })).text, /^would move him from the old engine/);
  assert.equal(dry.asked.length, 1);
  const stuck = kvm(old, { status: 1, ends: "· settings\n✗ his model doesn't answer. Nothing that runs was stopped" });
  const r = await strand({ name: 'mini', host: 'mini', ssh: stuck.ssh, pack });
  assert.deepEqual([r.ok, r.engine], [false, 'old']);
  assert.match(r.text, /his model doesn't answer/);
});

test('the kit has everything set-up.sh installs', () => {
  const list = spawnSync('tar', ['tf', '-'], { input: Buffer.from(kit().scripts, 'base64'), encoding: 'utf8' }).stdout;
  const wants = [...fs.readFileSync(path.join(SCRIPTS, 'set-up.sh'), 'utf8').matchAll(/for f in ([^;]+);/g)].flatMap((m) => m[1].split(' '));
  assert.ok(wants.length >= 6);
  for (const f of [...wants, 'set-up.sh', 'way-back.sh', 'get-ouro-v2.py', 'agent-json-v2.py', 'keep-talk.py']) assert.match(list, new RegExp(`\\./${f.replaceAll('.', '\\.')}$`, 'm'));
});

// A KVM's folders, with an `ouro-v2` that notes what it is asked and starts a pretend daemon.
function machine() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-v2-')), ouro = path.join(data, 'ouro'), bundle = path.join(ouro, 'home/AgentBundles/Housesitter.ouro');
  const bin = path.join(data, 'bin'), proc = path.join(data, 'proc'), init = path.join(data, 'init');
  for (const d of [path.join(bundle, 'state'), path.join(ouro, 'samples'), bin, proc, init]) fs.mkdirSync(d, { recursive: true });
  const plugin = path.join(ouro, 'home/.ouro-cli/plugins/housesitter');
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(plugin, 'skills/housesitter'), { recursive: true });
  const release = (v) => { fs.writeFileSync(path.join(plugin, '.claude-plugin/plugin.json'), `{"name": "housesitter", "version": "${v}"}`); fs.writeFileSync(path.join(plugin, 'skills/housesitter/SKILL.md'), v); };
  release('0.6.9');
  fs.writeFileSync(path.join(ouro, 'env.sh'), `export HOME=${ouro}/home\nexport PATH=${bin}:$PATH\n`);
  const memory = (kb) => fs.writeFileSync(path.join(proc, 'meminfo'), `MemTotal: 1000000 kB\nMemAvailable: ${kb} kB\n`);
  memory(500000);
  fs.writeFileSync(path.join(data, 'version'), 'v2-2.0.1');
  fs.writeFileSync(path.join(bin, 'ouro-v2'), `#!/bin/sh
echo "$1" >>${data}/asked
[ ! -f ${data}/broken ] || [ "$1" != up ] || { echo "no such thing" >&2; exit 1; }
case "$1" in
  --version) echo "ouro-v2 $(cat ${data}/version)" ;;
  up) mkdir -p ${proc}/77; echo ouro-v2 >${proc}/77/cmdline; echo '{"addr": "x", "pid": 77}' >${bundle}/state/daemon.json ;;
  down) rm -rf ${proc}/77 ${bundle}/state/daemon.json ;;
  status) echo '{"data":{"active_turns":['$(cat ${data}/turns 2>/dev/null)'],"can_answer":true}}' ;;
  update) [ ! -f ${data}/next ] || mv ${data}/next ${data}/version ;;
  rollback) echo v2-2.0.1 >${data}/version; rm -f ${data}/broken ;;
esac
`, { mode: 0o755 });
  const sh = (file, ...args) => spawnSync('sh', [path.join(SCRIPTS, file), ...args], { encoding: 'utf8', env: { ...process.env, HOUSESITTER_DATA: data, HOUSESITTER_PROC: proc, HOUSESITTER_INIT: init } });
  const asked = () => { try { return fs.readFileSync(path.join(data, 'asked'), 'utf8').trim().split('\n'); } catch { return []; } };
  return { data, ouro, bundle, init, proc, release, memory, sh, asked, engine: (...a) => sh('S99ouro-v2', ...a), put: (f, text) => fs.writeFileSync(path.join(data, f), text), die: () => fs.rmSync(path.join(proc, '77'), { recursive: true }) };
}

test('every minute it starts what has ended, and leaves alone what was stopped on purpose', () => {
  const m = machine();
  fs.writeFileSync(path.join(m.ouro, 'samples/ouro-v2-updated'), '');
  assert.match(m.engine('keep').stdout, /started/);
  m.die();
  assert.equal(m.engine('status').status, 3);
  assert.match(m.engine('keep').stdout, /started/);
  assert.equal(m.engine('status').status, 0);
  m.engine('keep');
  assert.equal(m.asked().at(-1), 'mind', 'one that runs is asked whether it still answers');
  m.engine('stop');
  m.engine('keep');
  assert.equal(m.engine('status').status, 3);
  m.engine('start');
  assert.equal(m.engine('status').status, 0);
});

test('the sitter comes first: with little memory left it does not start', () => {
  const m = machine();
  m.memory(200000);
  assert.match(m.engine('keep').stdout, /not started: 200000 kB/);
  assert.equal(m.asked().includes('up'), false);
});

test('a new release goes in once a day, starts when no turn runs, and one that will not start goes back', () => {
  const m = machine();
  m.engine('start');
  m.put('next', 'v2-2.0.2');
  m.put('turns', '{}');
  assert.match(m.engine('keep').stdout, /installed ouro-v2 v2-2\.0\.2, was ouro-v2 v2-2\.0\.1/);
  assert.equal(m.asked().includes('down'), false, 'a turn runs');
  m.put('turns', '');
  m.put('broken', '');
  const out = m.engine('keep').stdout;
  assert.match(out, /did not start: no such thing/);
  assert.match(out, /went back to ouro-v2 v2-2\.0\.1/);
  assert.equal(m.engine('status').status, 0);
  assert.equal(m.asked().filter((a) => a === 'update').length, 1);
});

test('the newest way to use his hands reaches his own folder, and an older release never undoes it', () => {
  const m = machine(), skill = () => fs.readFileSync(path.join(m.bundle, 'skills/housesitter/SKILL.md'), 'utf8');
  const start = (v) => { m.release(v); m.engine('stop'); m.engine('start'); return skill(); };
  assert.deepEqual([start('0.6.9'), start('0.6.10'), start('0.6.9')], ['0.6.9', '0.6.10', '0.6.10']);
});

test('the way back puts the old engine on again, and the new one can no longer start', () => {
  const m = machine();
  m.engine('start');
  fs.writeFileSync(path.join(m.bundle, 'state/ouro.db'), 'his');
  fs.writeFileSync(path.join(m.bundle, 'agent.json'), 'new');
  fs.writeFileSync(path.join(m.ouro, 'agent.json.before-v2'), 'old');
  fs.copyFileSync(path.join(SCRIPTS, 'S99ouro-v2'), path.join(m.init, 'S99ouro-v2'));
  for (const s of ['S99ouro', 'S99housesitter-watch']) fs.writeFileSync(path.join(m.init, s), `#!/bin/sh\necho "${s} $1" >>${m.data}/asked\necho "ouro running"\n`, { mode: 0o755 });
  fs.chmodSync(path.join(m.init, 'S99ouro-v2'), 0o755);
  const r = m.sh('way-back.sh');
  assert.match(r.stdout, /back on the old engine: ouro running/, r.stderr);
  assert.equal(fs.readFileSync(path.join(m.bundle, 'agent.json'), 'utf8'), 'old');
  assert.deepEqual([fs.existsSync(path.join(m.init, 'S99ouro-v2')), fs.existsSync(path.join(m.bundle, 'state/ouro.db'))], [false, false]);
  assert.equal(fs.readdirSync(path.join(m.bundle, 'state')).filter((f) => f.startsWith('ouro.db.v2-')).length, 1, 'what he did meanwhile is kept');
  assert.ok(m.asked().includes('S99ouro start'));
});
