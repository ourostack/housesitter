// Housesitter on a KVM's ouro-v2: `housesitter strand` against pretend KVMs, and the scripts it leaves there against a pretend engine.
import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { kit, strand } from '../src/strand.mjs';

const SCRIPTS = fileURLToPath(new URL('../device/ouro-agent/', import.meta.url));
const pack = () => ({ scripts: 'U0NSSVBUUw==', plugin: 'UExVR0lO' });

// A KVM: what its first look says, and how set-up.sh ends.
function kvm(looks, { waits = '', ends = '· settings\n✓ Housesitter lives on attic\'s KVM: ouro-v2 v2-2.0.344', status = 0 } = {}) {
  const asked = [];
  const ssh = async (cmd, input = '') => {
    asked.push([cmd, input]);
    if (cmd.includes('S99ouro-v2 ] && echo')) return { status: 0, stdout: looks, stderr: '' };
    if (cmd.startsWith('python3 -')) return { status: 0, stdout: waits, stderr: '' };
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
  assert.match(mini.asked[0][0], /rm -f \/userdata\/ouro\/strand\.env /);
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
  assert.equal(dry.asked.some(([cmd]) => cmd.includes('kit')), false);
  const stuck = kvm(old, { status: 1, ends: "· settings\n✗ his model doesn't answer. Nothing that runs was stopped" });
  const r = await strand({ name: 'mini', host: 'mini', ssh: stuck.ssh, pack });
  assert.deepEqual([r.ok, r.engine], [false, 'old']);
  assert.match(r.text, /his model doesn't answer/);
});

test('a message that already waits is said before he is touched, in a dry run too', async () => {
  const lives = 'v2\n/userdata/ouro/home/AgentBundles/Housesitter.ouro\n', waits = 'already waiting for his answer: 1 message\n';
  const dry = await strand({ name: 'mini', host: 'mini', ssh: kvm(lives, { waits }).ssh, dryRun: true, pack });
  assert.equal(dry.waiting, waits.trim());
  const mini = kvm(lives, { waits }), before = [];
  await strand({ name: 'mini', host: 'mini', ssh: mini.ssh, pack, say: (l) => { if (l.includes('already waiting')) before.push(mini.asked.length); } });
  assert.deepEqual(before, [2], 'only the two looks came first');
  assert.match(mini.asked[2][0], /kit/);
});

test('the mark on planned work: what waits is said, a longer drill goes on, and what waited gets five minutes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-drill-')), file = path.join(dir, 'drill.json');
  const run = (...args) => { const r = spawnSync('python3', [path.join(SCRIPTS, 'drill.py'), dir, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const put = (f, v) => fs.writeFileSync(path.join(dir, f), JSON.stringify(v)), read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const left = () => Math.round((Date.parse(read().until) - Date.now()) / 60e3), inbox = (pending, age = 0) => put('watch-state.json', { agent: { checked_at: Date.now() - age * 60e3, pending, oldest_at: Date.now() - 7.5 * 60e3 } });
  assert.equal(run('waiting'), '');
  inbox(0);
  assert.equal(run('waiting'), '');
  inbox(2);
  assert.match(run('waiting'), /2 messages, the oldest for 7 min/);
  inbox(0, 4);
  assert.match(run('waiting'), /can't be told/);

  inbox(1);
  run('start', 'a move', '20');
  assert.deepEqual([read().label, left()], ['a move', 20]);
  run('end', '0');
  assert.equal(left(), 5);
  run('start', 'a move', '20');
  run('end', '1');
  assert.ok(left() <= 0, 'work that failed leaves nobody to answer');

  const longer = { label: 'a battle test', until: new Date(Date.now() + 60 * 60e3).toISOString() };
  put('drill.json', longer);
  run('start', 'a move', '20');
  run('start', 'a move', '20'); // the first was cut off
  assert.equal(left(), 60);
  run('end', '0');
  assert.deepEqual(read(), longer);
  run('end', '0');
  assert.deepEqual(read(), longer, "somebody else's drill is not ended");
});

test('the kit has everything set-up.sh installs', () => {
  const list = spawnSync('tar', ['tf', '-'], { input: Buffer.from(kit().scripts, 'base64'), encoding: 'utf8' }).stdout;
  const wants = [...fs.readFileSync(path.join(SCRIPTS, 'set-up.sh'), 'utf8').matchAll(/for f in ([^;]+);/g)].flatMap((m) => m[1].split(' '));
  assert.ok(wants.length >= 6);
  for (const f of [...wants, 'set-up.sh', 'way-back.sh', 'get-ouro-v2.py', 'agent-json-v2.py', 'keep-talk.py', 'drill.py']) assert.match(list, new RegExp(`\\./${f.replaceAll('.', '\\.')}$`, 'm'));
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
  status) echo '{"data":{"active_turns":['$(cat ${data}/turns 2>/dev/null)'],"ready":true,"can_answer":null}}' ;;
  update) [ "$2" != --check ] || { echo "{\\"latest_version\\":\\"$(cat ${data}/next)\\"}"; exit; }; [ ! -f ${data}/next ] || mv ${data}/next ${data}/version ;;
  rollback) echo v2-2.0.1 >${data}/version; rm -f ${data}/broken ;;
  doctor) cat ${data}/copies 2>/dev/null ;;
  migrate-arc) : >${bundle}/state/ouro.db; [ ! -f ${data}/stuck ] || exit 1 ;;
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
  assert.match(m.engine('keep').stdout, /installed v2-2\.0\.2, was v2-2\.0\.1/);
  assert.equal(m.asked().includes('down'), false, 'a turn runs');
  m.put('turns', '');
  m.put('broken', '');
  const out = m.engine('keep').stdout;
  assert.match(out, /did not start: no such thing/);
  assert.match(out, /went back to v2-2\.0\.1/);
  assert.equal(m.engine('status').status, 0);
  assert.equal(m.asked().filter((a) => a === 'update').length, 1);
  m.put('next', 'v2-2.0.2');
  fs.rmSync(path.join(m.ouro, 'samples/ouro-v2-updated'));
  assert.match(m.engine('keep').stdout, /v2-2\.0\.2 would not start here/, 'the next day it is not tried again');
  m.put('next', 'v2-2.0.3');
  fs.rmSync(path.join(m.ouro, 'samples/ouro-v2-updated'));
  assert.match(m.engine('keep').stdout, /installed v2-2\.0\.3/);
});

test('with little memory a new release waits, and is not taken for one that will not start', () => {
  const m = machine();
  m.engine('start');
  m.put('next', 'v2-2.0.2');
  m.put('turns', '{}');
  m.engine('keep');
  m.put('turns', '');
  m.memory(200000);
  m.engine('keep');
  assert.deepEqual([m.asked().includes('down'), m.asked().includes('rollback')], [false, false]);
  m.memory(500000);
  m.engine('keep');
  assert.deepEqual([m.asked().includes('down'), m.asked().includes('rollback')], [true, false]);
  assert.equal(m.engine('status').status, 0);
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
  const meta = path.join(m.bundle, 'bundle-meta.json');
  fs.writeFileSync(meta, '{"engine": "rust-v2", "previousEngine": null, "bundleSchemaVersion": 3, "migrations": {"arcV1Import": {"importer_version": 1}}}');
  fs.copyFileSync(path.join(SCRIPTS, 'S99ouro-v2'), path.join(m.init, 'S99ouro-v2'));
  for (const s of ['S99ouro', 'S99housesitter-watch']) fs.writeFileSync(path.join(m.init, s), `#!/bin/sh\necho "${s} $1" >>${m.data}/asked\necho "ouro running"\n`, { mode: 0o755 });
  fs.chmodSync(path.join(m.init, 'S99ouro-v2'), 0o755);
  assert.match(m.sh('way-back.sh').stdout, /can't say whether he also lives on another KVM/);
  assert.equal(m.engine('status').status, 0);
  m.put('copies', '{"data": {"copies": [{"name": "here-kvm", "here": true, "alive": true, "stopped": false}]}}');
  const drill = () => JSON.parse(fs.readFileSync(path.join(m.ouro, 'housesitter/drill.json'), 'utf8'));
  assert.throws(drill, /ENOENT/, 'nothing has begun');
  fs.mkdirSync(path.join(m.ouro, 'housesitter'));
  fs.writeFileSync(path.join(m.ouro, 'housesitter/watch-state.json'), JSON.stringify({ agent: { checked_at: Date.now(), pending: 1, oldest_at: Date.now() - 60e3 } }));
  fs.writeFileSync(path.join(m.init, 'S99ouro'), `#!/bin/sh\necho "S99ouro $1" >>${m.data}/asked\ncp ${m.ouro}/housesitter/drill.json ${m.data}/meanwhile\necho "ouro running"\n`);
  const r = m.sh('way-back.sh');
  assert.match(r.stdout, /^· already waiting for his answer: 1 message/);
  assert.match(r.stdout, /back on the old engine: ouro running/, r.stderr);
  const minutes = (d) => Math.round((Date.parse(d.until) - Date.now()) / 60e3);
  assert.deepEqual([minutes(JSON.parse(fs.readFileSync(path.join(m.data, 'meanwhile'), 'utf8'))), minutes(drill())], [20, 5]);
  assert.equal(fs.readFileSync(path.join(m.bundle, 'agent.json'), 'utf8'), 'old');
  assert.deepEqual([fs.existsSync(path.join(m.init, 'S99ouro-v2')), fs.existsSync(path.join(m.bundle, 'state/ouro.db'))], [false, false]);
  assert.equal(fs.readdirSync(path.join(m.bundle, 'state')).filter((f) => f.startsWith('ouro.db.v2-')).length, 1, 'what he did meanwhile is kept');
  assert.ok(m.asked().includes('S99ouro start'));
  assert.deepEqual(JSON.parse(fs.readFileSync(meta, 'utf8')), { bundleSchemaVersion: 3 }, 'the old engine hands nothing to an agent marked as ouro-v2\'s');
});

test('a move that was cut off is finished by running it again, and keeps the settings the old engine had', () => {
  const m = machine(), put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text, { mode: 0o755 }); };
  const etc = path.join(m.data, 'etc'), web = path.join(m.data, 'web'), bin = path.join(m.data, 'bin'), old = path.join(m.data, 'old-runs');
  put(path.join(etc, 'machine-id'), 'x');
  put(path.join(m.bundle, 'agent.json'), '{"name": "Housesitter"}');
  for (const f of ['mcp', 'peer.py']) fs.cpSync(path.join(SCRIPTS, '../../plugins/housesitter', f), path.join(m.ouro, 'home/.ouro-cli/plugins/housesitter', f), { recursive: true });
  put(path.join(m.ouro, 'home/.ouro-cli/plugins/housesitter/watch.py'), 'on_v2');
  fs.mkdirSync(path.join(m.ouro, 'home/.local/bin'), { recursive: true });
  fs.copyFileSync(path.join(bin, 'ouro-v2'), path.join(m.ouro, 'home/.local/bin/ouro-v2'));
  put(path.join(bin, 'git'), '#!/bin/sh\necho git\n');
  put(path.join(bin, 'crontab'), '#!/bin/sh\n[ "$1" = - ] && cat >/dev/null || echo boot-start.sh\n');
  put(path.join(bin, 'pgrep'), `#!/bin/sh\n[ -f ${old} ]\n`);
  put(path.join(m.init, 'S99ouro'), `#!/bin/sh\n[ "$1" != stop ] || { rm -f ${old}; sed 's/.*"until": "\\([^"]*\\)".*/\\1/' ${m.ouro}/housesitter/drill.json >${m.data}/held; }\necho "old $1" >>${m.data}/asked\n`);
  const kitDir = path.join(m.data, 'kit'), watch = `#!/bin/sh\necho "watch $1" >>${m.data}/asked\n`;
  fs.cpSync(SCRIPTS, kitDir, { recursive: true });
  put(path.join(kitDir, 'S99housesitter-samples'), '#!/bin/sh\n'); // the real two would start real programs here
  for (const d of [kitDir, m.init]) put(path.join(d, 'S99housesitter-watch'), watch);
  put(path.join(web, 'page.py'), 'an older page');
  fs.writeFileSync(old, '');
  const setUp = () => spawnSync('sh', [path.join(kitDir, 'set-up.sh'), 'aris-mac-mini'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOUSESITTER_DATA: m.data, HOUSESITTER_PROC: m.proc, HOUSESITTER_INIT: m.init, HOUSESITTER_ETC: etc, HOUSESITTER_HOME: web } });
  assert.match(setUp().stdout, /page on this KVM can't talk to ouro-v2 yet/);
  assert.ok(fs.existsSync(old), 'nothing that runs was stopped');
  fs.writeFileSync(path.join(web, 'page.py'), 'class AgentV2');
  m.put('stuck', '');
  assert.match(setUp().stdout, /his records didn't come over/);
  assert.deepEqual([fs.existsSync(old), m.asked().at(-1)], [false, 'watch start']);
  const drill = () => JSON.parse(fs.readFileSync(path.join(m.ouro, 'housesitter/drill.json'), 'utf8'));
  assert.ok(Date.parse(fs.readFileSync(path.join(m.data, 'held'), 'utf8')) > Date.now(), 'the sitter knew while he was stopped');
  assert.ok(Date.parse(drill().until) <= Date.now(), 'a move that failed is not planned silence');
  fs.rmSync(path.join(m.data, 'stuck'));
  const r = setUp();
  assert.match(r.stdout, /✓ Housesitter lives on aris-mac-mini's KVM/, r.stdout + r.stderr);
  assert.equal(m.asked().filter((a) => a === 'migrate-arc').length, 2, 'ouro.db was there already, and his records were not');
  assert.equal(fs.readFileSync(path.join(m.ouro, 'agent.json.before-v2'), 'utf8'), '{"name": "Housesitter"}');
  assert.doesNotMatch(fs.readFileSync(path.join(m.ouro, 'env.sh'), 'utf8'), /FLEET_GIST/, 'he goes on watching the heartbeats');
  const front = JSON.parse(fs.readFileSync(path.join(m.bundle, 'agent.json'), 'utf8')).frontTools;
  for (const t of ['send_message', 'mcp__housesitter__sitter_unlock', 'mcp__housesitter__peer_send', 'mcp__housesitter__house_card']) assert.ok(front.includes(t), t + ' is in view at every turn');
  const heartbeat = path.join(m.bundle, 'habits/heartbeat.md');
  assert.match(fs.readFileSync(heartbeat, 'utf8'), /^---\ntitle: Heartbeat\ncadence: 30m\nstatus: paused\n/);
  put(heartbeat, '---\ncadence: 30m\nstatus: active\n---\n');
  spawnSync('python3', [path.join(SCRIPTS, 'agent-json-v2.py'), path.join(m.bundle, 'agent.json'), path.join(m.ouro, 'env.sh'), path.join(m.ouro, 'home/.ouro-cli/plugins/housesitter/mcp/server.py')]);
  assert.match(fs.readFileSync(heartbeat, 'utf8'), /status: active/, 'one his owner turned on stays on');
  m.put('copies', '{"data": {"copies": [{"name": "attic-kvm", "here": false, "alive": true, "stopped": false}]}}');
  assert.match(m.sh('way-back.sh').stdout, /he also lives on attic-kvm/);
  assert.equal(m.engine('status').status, 0);
});

test('the newest ouro-v2 with a build for this KVM is fetched, whatever else the repository releases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-get-')), repo = '/repos/ourostack/ouroboros';
  fs.mkdirSync(path.join(dir, 'pkg'));
  fs.writeFileSync(path.join(dir, 'pkg/ouro-v2'), 'the engine');
  assert.equal(spawnSync('tar', ['-czf', path.join(dir, 'a.tgz'), '-C', dir, 'pkg/ouro-v2']).status, 0);
  const archive = fs.readFileSync(path.join(dir, 'a.tgz')), digest = 'sha256:' + createHash('sha256').update(archive).digest('hex');
  const asked = [];
  const server = http.createServer((q, r) => {
    asked.push([q.url === '/a.tgz' ? 'download' : 'api', q.headers.authorization]);
    if (q.headers.authorization === 'Bearer ended') return r.writeHead(401).end();
    const build = (os_) => ({ name: `ouro-v2-${os_}.tar.gz`, digest, browser_download_url: `http://127.0.0.1:${server.address().port}/a.tgz` });
    const json = {
      [`${repo}/git/matching-refs/tags/v2-`]: ['v2-2.0.9', 'v2-2.0.805', 'v2-alpha.7', 'v2-2.0.806', 'v2-2.0.807'].map((t) => ({ ref: `refs/tags/${t}` })),
      [`${repo}/releases/tags/v2-2.0.806`]: { assets: [build('aarch64-apple-darwin')] },
      [`${repo}/releases/tags/v2-2.0.805`]: { assets: [build('aarch64-unknown-linux-gnu')] },
    }[q.url];
    if (q.url === '/a.tgz') r.end(archive);
    else r.writeHead(json ? 200 : 404).end(JSON.stringify(json || {}));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    for (const token of ['synthetic-token', 'ended']) {
      fs.writeFileSync(path.join(dir, 'token'), token + '\n');
      const p = spawn('python3', [path.join(SCRIPTS, 'get-ouro-v2.py'), path.join(dir, token)], { env: { ...process.env, HOUSESITTER_TOKEN_FILE: path.join(dir, 'token'), HOUSESITTER_GITHUB_API: `http://127.0.0.1:${server.address().port}` }, stdio: 'inherit' });
      assert.equal(await new Promise((done) => p.on('close', done)), 0, token);
      assert.equal(fs.readFileSync(path.join(dir, token, 'ouro-v2'), 'utf8'), 'the engine');
    }
    assert.deepEqual(asked[0], ['api', 'Bearer synthetic-token'], 'it asks as the KVM');
    assert.ok(asked.every(([what, token]) => what === 'api' || !token), 'the download never sees the token');
  } finally { server.close(); }
});
