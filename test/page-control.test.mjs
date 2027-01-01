// The app's controls, end to end: the page's server, the sitter's own command path, and the fake KVM on a socket.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import vm from 'node:vm';
import path from 'node:path';
import { fakeWorld } from '../src/fake.mjs';
import { checkIn, heardFrom, kvmsOf, ownerOf, record } from '../src/check-in.mjs';

const ROOT = path.join(import.meta.dirname, '..');

/** The fake KVM on a unix socket, the way kvmd serves the sitter: the same API without the /api prefix. A sitter seals
 *  its password to a KVM's own hardware, which this machine has not, so the socket adds it. */
async function kvmSocket(world) {
  const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'k-')), 's');
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const r = await world.request({ url: `https://kvm.fake/api${req.url}`, method: req.method, headers: { 'X-KVMD-Passwd': 'Fake-admin-pw-1' }, body: Buffer.concat(chunks) });
    res.writeHead(r.status).end(r.body);
  });
  const hands = []; // what each client that opens kvmd's own WebSocket asks for, signs in with and sends
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.on('error', () => {}).write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const hand = { url: req.url, passwd: req.headers['x-kvmd-passwd'], sent: [], closed: once(socket, 'close') };
    hands.push(hand);
    socket.on('data', (d) => { // short masked frames, which is all a hand sends
      while (d.length > 5) {
        const n = d[1] & 127;
        if ((d[0] & 15) === 8) return socket.end();
        if ((d[0] & 15) === 1) hand.sent.push(JSON.parse(d.subarray(6, 6 + n).map((b, i) => b ^ d[2 + (i % 4)])));
        d = d.subarray(6 + n);
      }
    });
  });
  await new Promise((done) => server.listen(sock, done));
  return { sock, server, hands };
}

async function open(t, options, config = {}) {
  const world = fakeWorld(options);
  const { sock, server, hands } = await kvmSocket(world);
  const page = spawn('python3', ['scripts/page-sample.py', '0', '--config', JSON.stringify({ kvmd_socket: sock, ...config })], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { page.kill(); server.close(); server.closeAllConnections(); });
  const ended = once(page, 'exit').then(([code]) => { throw new Error(`the page server ended before it listened (exit ${code})`); });
  const url = String(await Promise.race([once(page.stdout, 'data'), ended])).trim();
  const PAGE = { origin: 'https://kvm.example.ts.net', 'x-forwarded-host': 'kvm.example.ts.net' };
  const ask = async (at, body, headers = PAGE) => {
    const r = await fetch(url + at, { headers, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    // The server closes after every POST. Unless it says so, the next one can go out on the closing connection and be lost.
    if (body) assert.equal(r.headers.get('connection'), 'close');
    return { status: r.status, ...(await r.json()) };
  };
  const line = (at, headers = PAGE) => {
    const ws = new WebSocket(url.replace('http', 'ws') + at, { headers });
    ws.binaryType = 'arraybuffer';
    return ws;
  };
  return { world, url, hands, line, ask, press: (op) => ask('/api/do', { op }) };
}

const until = async (what) => { for (;;) { const got = await what(); if (got) return got; await new Promise((r) => setTimeout(r, 50)); } };
const EVIL = { origin: 'https://evil.example', 'x-forwarded-host': 'kvm.example.ts.net' };

test('native fixture preparation shares its overall deadline without changing the default limit', () => {
  const child = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', `
import ast, pathlib, types, os
source = pathlib.Path("scripts/page-sample.py").read_text()
function = next(node for node in ast.parse(source).body if isinstance(node, ast.FunctionDef) and node.name == "existing_macs")
expected = 50
def output(arguments, timeout):
    assert 0 < timeout <= expected, (timeout, expected)
    return b""
scope = {
    "importlib": types.SimpleNamespace(util=types.SimpleNamespace(module_from_spec=lambda spec: object())),
    "spec": types.SimpleNamespace(loader=types.SimpleNamespace(exec_module=lambda module: None)),
    "subprocess": types.SimpleNamespace(check_output=output), "os": os, "ROOT": "synthetic",
    "native_context": None, "native_limit": 5, "native_clock": 10,
    "time": types.SimpleNamespace(monotonic=lambda: 11),
}
exec(compile(ast.Module(body=[function], type_ignores=[]), "page-sample.py", "exec"), scope)
assert list(scope["existing_macs"]()) == []
expected = 4
scope["native_context"] = {"job": "synthetic"}
assert list(scope["existing_macs"]()) == []
`], { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('a native fixture exits after real result export, and fails on missing or malformed results', {
  skip: process.platform === 'win32',
  timeout: 20000,
}, async (t) => {
  for (const kind of ['exported', 'malformed', 'missing']) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'native-fixture-'));
    const results = path.join(temp, 'results');
    fs.mkdirSync(results);
    const page = spawn('python3', ['scripts/page-sample.py', '0'], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env, GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted',
        GITHUB_REPOSITORY: 'synthetic/app', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'phone', GITHUB_SHA: '1'.repeat(40), RUNNER_TEMP: temp,
        UDID: '00000000-0000-0000-0000-000000000001',
        HOUSESITTER_FIXTURE_RESULTS: results, HOUSESITTER_FIXTURE_SECONDS: '5',
      },
    });
    const exited = once(page, 'exit');
    t.after(() => { if (page.exitCode === null && page.signalCode === null) page.kill(); });
    let stderr = '';
    page.stderr.on('data', (data) => { stderr += data; });
    const ready = await Promise.race([
      once(page.stdout, 'data'),
      exited.then(([code]) => { throw new Error(`fixture ended before listening (${code}): ${stderr}`); }),
    ]);
    assert.match(String(ready[0]).trim(), /^http:\/\/127\.0\.0\.1:\d+$/);
    if (kind !== 'missing') {
      const metadata = path.join(results, 'native-metadata');
      fs.mkdirSync(metadata);
      fs.writeFileSync(path.join(metadata, 'index.json'), kind === 'exported' ? '{"bundle":"attempt.xcresult","cases":[]}' : '{"cases":42}');
      fs.writeFileSync(path.join(results, 'native-exports-complete.log'), JSON.stringify({ metadata: path.join(metadata, 'index.json') }));
    }
    const [code] = await exited;
    const started = JSON.parse(stderr.split('\n').find((line) => line.startsWith('Native fixture started: ')).slice('Native fixture started: '.length));
    const proof = JSON.parse(stderr.split('\n').find((line) => line.startsWith('Native fixture: ')).slice('Native fixture: '.length));
    assert.equal(started.pid, page.pid);
    assert.equal(started.started_at, proof.started_at);
    assert.equal(started.deadline, started.started_at + 5);
    assert.equal(proof.pid, page.pid);
    assert.equal(proof.context.GITHUB_JOB, 'phone');
    assert.equal(proof.udid, '00000000-0000-0000-0000-000000000001');
    assert.ok(proof.completed_at >= proof.started_at);
    assert.equal(proof.status, kind === 'exported' ? 'stopped' : 'failed');
    assert.equal(code === 0, kind === 'exported');
  }
});

test('the sample says how long ago the app asked for its Macs, for a UI test that finds none', async (t) => {
  const { ask } = await open(t);
  assert.equal((await ask('/sample/asked')).macs_asked_for_seconds_ago, null);
  await ask('/api/macs');
  assert.ok((await ask('/sample/asked')).macs_asked_for_seconds_ago < 30);
});

test('the sample houses and the other KVM answer the app', async (t) => {
  const memoryPage = http.createServer();
  await new Promise((done) => memoryPage.listen(4188, '127.0.0.1', done));
  t.after(() => memoryPage.close());
  const port = http.createServer();
  await new Promise((done) => port.listen(0, '127.0.0.1', done));
  const number = port.address().port;
  await new Promise((done) => port.close(done));
  const page = spawn('python3', ['scripts/page-sample.py', String(number)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => page.kill());
  const ended = once(page, 'exit').then(([code]) => { throw new Error(`the sample ended before it listened (exit ${code})`); });
  const url = String(await Promise.race([once(page.stdout, 'data'), ended])).trim();
  const read = async (url) => {
    const r = await fetch(url);
    assert.equal(r.status, 200);
    return r.json();
  };
  const house = await read('http://127.0.0.1:4182/api/macs');
  assert.equal(house.macs.length, 3);
  assert.ok('action' in house.macs[0]);
  const other = await read(new URL('/api/macs', house.macs[1].page));
  assert.equal(other.macs[0].name, 'Mac mini');
  assert.ok('action' in other.macs[0]);
  const guest = await read('http://127.0.0.1:4187/api/macs');
  assert.ok(!('action' in guest.macs[0]));
  const emptyHouse = await read('http://127.0.0.1:4193/api/macs');
  assert.equal(emptyHouse.macs.filter((m) => m.word === 'No Mac yet').length, 1);
  const main = await read(`${url}/api/macs`);
  const garage = main.macs.find((m) => m.name === 'Garage mini');
  const seen = await read(new URL('/api/macs', garage.page));
  assert.equal(seen.macs[0].name, 'Garage mini');
});

test('looking at a Mac sends it nothing', async (t) => {
  const { hands, line } = await open(t);
  const screen = line('/api/screen');
  await once(screen, 'message');
  screen.send(JSON.stringify({ event_type: 'key', event: { key: 'KeyA', state: true } })); // only the video hears it, and that has no keys
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(hands.length, 0, 'the keyboard and mouse were never opened');
  screen.close();
});

test('the phone sees the live video, and its pointer and keys reach the KVM, which hears when it leaves', async (t) => {
  const { hands, line } = await open(t);
  const screen = line('/api/screen');
  const frame = await new Promise((done) => screen.addEventListener('message', (e) => typeof e.data !== 'string' && done(new Uint8Array(e.data))));
  assert.deepEqual([...frame.subarray(0, 7)], [1, 1, 0, 0, 0, 1, 0x67], 'a key frame, from its first byte');
  screen.close();

  const ws = line('/api/hands');
  await once(ws, 'open');
  const events = [{ event_type: 'mouse_move', event: { to: { x: 5, y: -9 } } }, { event_type: 'key', event: { key: 'KeyA', state: true } }];
  for (const e of events) ws.send(JSON.stringify(e));
  const hand = await until(() => hands.find((h) => h.sent.length === 2));
  assert.deepEqual([hand.url, hand.passwd, hand.sent], ['/ws?stream=0', 'Fake-admin-pw-1', events]);
  ws.close();
  await hand.closed; // kvmd lets go of every key when it does
});

test('another web page gets no screen, no hands, no conversation and no restart', async (t) => {
  const { hands, line, ask } = await open(t);
  for (const headers of [EVIL, { 'x-forwarded-host': 'kvm.example.ts.net' }]) {
    for (const at of ['/api/screen', '/api/hands']) assert.equal((await once(line(at, headers), 'error')).length, 1, at);
    assert.equal((await ask('/api/do', { op: 'power_cycle' }, headers)).status, 403);
    assert.equal((await ask('/api/talk', { text: 'hi' }, headers)).status, 403);
  }
  assert.equal((await fetch((await open(t)).url + '/api/talk', { headers: EVIL })).headers.get('access-control-allow-origin'), null, 'the browser keeps the answer from it');
  assert.deepEqual([hands.length, (await ask('/api/talk')).said], [0, []]);
  assert.equal((await ask('/api/do', { op: 'type_secret' })).doing, null);
});

test('a message reaches the agent on the KVM, and its answer comes back', async (t) => {
  const { ask } = await open(t);
  assert.equal((await ask('/api/talk', { text: '  ' })).status, 400);
  assert.equal((await ask('/api/talk', { text: 'hi', id: 'not one' })).status, 400);
  const message = { text: 'Is it all right?', id: crypto.randomUUID() };
  for (const it of await Promise.all([ask('/api/talk', message), ask('/api/talk', message)])) assert.equal(it.ok, true); // the phone lost the first answer
  const during = await until(async () => { const c = await ask('/api/talk'); return c.said.length && c; });
  assert.deepEqual([during.working, during.said.map((m) => [m.from, m.text])], [true, [['me', 'Is it all right?']]]);
  const after = await until(async () => { const c = await ask('/api/talk'); return !c.working && c; });
  assert.deepEqual(after.said.map((m) => m.from), ['me', 'agent']);
  assert.equal((await ask('/api/talk', message)).ok, true);
  const again = await ask('/api/talk');
  assert.deepEqual([again.working, again.said.map((m) => [m.from, m.id])], [false, [['me', message.id], ['agent', message.id]]], 'sent again later, it is still there once');

  // The phone never heard: it asks the KVM to cancel. A message that came stays; one that didn't never will.
  assert.equal((await ask('/api/talk', { cancel: message.id })).sent, true);
  const lost = { text: 'Too late', id: crypto.randomUUID() };
  assert.equal((await ask('/api/talk', { cancel: lost.id })).sent, false);
  assert.equal((await ask('/api/talk', lost)).status, 410);
  assert.equal((await ask('/api/talk')).said.length, 2);
});

test('a restart and a turn-on run on whoever is looking, happen once, and say how they ended', async (t) => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plug-')), 'log');
  const plug = path.join(path.dirname(log), 'plug.sh');
  fs.writeFileSync(plug, `#!/bin/sh\necho "$1" >> ${log}\n`, { mode: 0o755 });
  const did = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  // The fake desktop's clock never moves, and nothing listens on port 1: a frozen Mac.
  const { world, press, ask } = await open(t, {}, { health: { host: '127.0.0.1', port: 1 }, cycle_guard: { reads: 3, gap_sec: 1 }, power: { kind: 'command', cycle: `${plug} cycle`, on: `${plug} on` } });
  const ended = async () => { for (;;) { const a = (await ask('/api/macs')).macs.find((m) => m.here); if (!a.doing) return a.did.text; await new Promise((r) => setTimeout(r, 200)); } };

  assert.deepEqual((await Promise.all([press('power_cycle'), press('power_cycle')])).map((a) => a.doing), ['power_cycle', 'power_cycle']);
  assert.match(await ended(), /power went off and on/);
  assert.deepEqual(did(), ['cycle']);
  await press('power_cycle');
  assert.match(await ended(), /too recently/);
  assert.deepEqual(did(), ['cycle']);

  world.st.video = false;
  await press('power_on');
  assert.match(await ended(), /power is on/);
  assert.deepEqual(did(), ['cycle', 'on']);
});

test('a KVM that joins the tailnet is on the other KVM\'s page at the next check-in, then its Mac is', async (t) => {
  const a = await open(t);
  const b = await open(t, {}, { about: { name: 'New mini', kind: 'personal' } });
  const at = { 'kvm-a.home.ts.net': a.url, 'kvm-b.home.ts.net': null };
  const fetchFn = (url, o = {}) => {
    const { hostname, pathname } = new URL(url);
    if (!at[hostname]) throw new Error('no page there yet');
    return fetch(at[hostname] + pathname, { ...o, headers: { ...o.headers, 'x-forwarded-host': `${hostname}:8443`, 'x-forwarded-for': '100.64.0.7' } });
  };
  const peer = (n) => ({ DNSName: `${n}.home.ts.net.`, Tags: ['tag:kvm'], Online: true });
  const minute = async (...on) => {
    const told = await checkIn(record({ hostname: 'air', freeGb: 200 }), await heardFrom(kvmsOf({ Peer: on.map(peer) }), { fetchFn }), { fetchFn });
    const { macs } = await (await fetch(`${a.url}/api/macs`)).json();
    return { told, words: Object.fromEntries(macs.map((m) => [m.name, m.word])), macs };
  };
  assert.equal((await minute('kvm-a')).words['kvm-b'], undefined);
  assert.equal((await minute('kvm-a', 'kvm-b')).words['kvm-b'], 'No Mac yet');
  at['kvm-b.home.ts.net'] = b.url;
  const set = await minute('kvm-a', 'kvm-b');
  assert.deepEqual([set.words['New mini'], set.words['kvm-b'], set.told.every((k) => k.ok)], ['Frozen', undefined, true]);
  assert.equal(set.macs.find((m) => m.name === 'New mini').page, 'https://kvm-b.home.ts.net:8443/');
});

test('ordinary check-ins label the matching windows, not another Mac with a similar name', async (t) => {
  const agents = ['Birch', 'Birchwood'];
  const names = agents.map((agent) => `${agent.toLowerCase()}-mini`);
  const pages = await Promise.all(agents.map((agent, i) => open(t, {}, { about: { name: names[i], agent } })));
  const kvms = names.map((name) => ({ kvm: `${name}.example.ts.net`, online: true }));
  for (const [i, agent] of agents.entries()) {
    const run = (cmd) => ({ stdout: cmd.endsWith('scutil') ? names[i] : 'Model Name: Mac mini\n' });
    const fetchFn = (url, opts) => {
      const { hostname, pathname } = new URL(url);
      const page = pages[kvms.findIndex((k) => k.kvm === hostname)];
      return fetch(page.url + pathname, { ...opts, headers: { 'x-forwarded-host': hostname, 'x-forwarded-for': `100.64.0.${i + 1}` } });
    };
    const rec = record({ fleet: { agent }, hostname: `${names[i]}.local`, run, freeGb: 200 });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-window-mac-'));
    const answers = await checkIn(rec, await heardFrom(kvms, { fetchFn }), { fetchFn, home });
    assert.ok(answers.every((a) => a.ok));
  }
  for (const [i, page] of pages.entries()) {
    const { macs } = await page.ask('/api/macs');
    const windows = macs.filter((m) => agents.includes(m.agent));
    assert.equal(windows.length, 2);
    for (const [j, agent] of agents.entries()) {
      const m = windows.find((m) => m.name === names[j]);
      assert.deepEqual(m.display_names, [`${agent}'s Mac mini`]);
      assert.equal(m.agent, agent);
      assert.equal(!!m.here, i === j);
      assert.equal(m.page, i === j ? undefined : `https://${kvms[j].kvm}:8443/`);
    }
  }
});

test('the owner is the person this Mac is signed in to Tailscale as, never a tag', () => {
  const User = { 7: { LoginName: 'ada@example.com' } };
  assert.equal(ownerOf({ Self: { UserID: 7 }, User }), 'ada@example.com');
  assert.equal(ownerOf({ Self: { UserID: 7, Tags: ['tag:kvm'] }, User }), null);
  assert.equal(ownerOf({}), null);
});

test('every script the phone loads parses', () => {
  for (const f of ['page.js', 'live.js', 'sw.js']) assert.equal(spawnSync(process.execPath, ['--check', new URL(`../device/page/${f}`, import.meta.url).pathname], { encoding: 'utf8' }).stderr, '');
});

test('a notification says what Housesitter said, that it needs your OK, or that Tailscale is off', async () => {
  const on = {}, shown = [];
  const world = { addEventListener: (n, f) => { on[n] = f; }, caches: { open: async () => ({}) }, location: { origin: 'https://kvm' }, AbortSignal, registration: { showNotification: async (title, o) => shown.push([title, o.body]) } };
  vm.runInNewContext(fs.readFileSync(new URL('../device/page/sw.js', import.meta.url), 'utf8'), world);
  const push = async (answer) => { world.fetch = async () => { if (!answer) throw new TypeError('no route'); return { json: async () => answer }; }; await new Promise((done) => on.push({ waitUntil: (p) => p.then(done) })); return shown.pop(); };
  const said = [{ from: 'agent', text: 'All well.' }, { from: 'me', text: 'And now?' }];
  assert.deepEqual(await push({ said, asks: [] }), ['Housesitter', 'All well.']);
  assert.deepEqual(await push({ said, asks: [{ id: '1', text: 'Approve restart' }] }), ['Housesitter needs your OK', 'Approve restart']);
  assert.deepEqual(await push(null), ['Housesitter', 'Has something for you. Turn on Tailscale to read it.']);
});
