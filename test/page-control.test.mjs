// The fleet page's controls, end to end: the page's server, the sitter's own command path, and the fake KVM on a socket.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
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
  server.on('upgrade', (req, socket) => socket.on('error', () => {}).write('HTTP/1.1 101 Switching Protocols\r\n\r\n')); // a video client: starts the stream
  await new Promise((done) => server.listen(sock, done));
  return { sock, server };
}

async function open(t, options, config = {}) {
  const world = fakeWorld(options);
  const { sock, server } = await kvmSocket(world);
  const page = spawn('python3', ['scripts/page-sample.py', '0', '--config', JSON.stringify({ kvmd_socket: sock, ...config })], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { page.kill(); server.close(); server.closeAllConnections(); });
  const ended = once(page, 'exit').then(([code]) => { throw new Error(`the page server ended before it listened (exit ${code})`); });
  const url = String(await Promise.race([once(page.stdout, 'data'), ended])).trim();
  const press = async (body, headers = { origin: 'https://kvm.example.ts.net', 'x-forwarded-host': 'kvm.example.ts.net' }) => {
    const r = await fetch(`${url}/api/do`, { method: 'POST', headers, body: JSON.stringify(body) });
    // The server closes after every POST. Unless it says so, the next press can go out on the closing connection and be lost.
    assert.equal(r.headers.get('connection'), 'close');
    return { status: r.status, ...(await r.json()) };
  };
  return { world, press, url };
}

test('a tap, words and a key on the phone reach the fake Mac, each with a fresh picture; nothing else gets through', async (t) => {
  const { world, press } = await open(t, { ocr: false });
  const look = await press({});
  assert.deepEqual([look.ok, look.w, look.h, Buffer.from(look.picture, 'base64')[0]], [true, 1920, 1080, 0xff]);

  assert.equal((await press({ op: 'click', args: { x: 960, y: 540, w: 1920, h: 1080 } })).ok, true);
  assert.equal(world.st.clicks.length, 1);
  assert.ok(world.st.clicks[0].at.every((v) => Math.abs(v) < 40), `the middle of the picture is the middle of the screen: ${world.st.clicks[0].at}`);
  assert.equal((await press({ op: 'type', args: { text: 'hello' } })).ok, true);
  assert.deepEqual(world.st.typed, ['hello']);
  assert.equal((await press({ op: 'key', args: { combo: 'Enter' } })).ok, true);
  assert.deepEqual(world.st.keys.at(-1), 'Enter');

  const before = JSON.stringify([world.st.clicks, world.st.typed]);
  for (const body of [{ op: 'type_secret', args: { name: 'mac' } }, { op: 'screenshot' }, { op: 'watch_check' }]) {
    assert.equal((await press(body)).ok, false, JSON.stringify(body));
  }
  for (const headers of [{}, { origin: 'https://evil.example', 'x-forwarded-host': 'kvm.example.ts.net' }]) assert.equal((await press({ op: 'click', args: { x: 1, y: 1 } }, headers)).status, 403);
  assert.equal(JSON.stringify([world.st.clicks, world.st.typed]), before);
});

test('a restart and a turn-on run on whoever is looking, happen once, and say how they ended', async (t) => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plug-')), 'log');
  const plug = path.join(path.dirname(log), 'plug.sh');
  fs.writeFileSync(plug, `#!/bin/sh\necho "$1" >> ${log}\n`, { mode: 0o755 });
  const did = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  // The fake desktop's clock never moves, and nothing listens on port 1: a frozen Mac.
  const { world, press } = await open(t, {}, { health: { host: '127.0.0.1', port: 1 }, cycle_guard: { reads: 3, gap_sec: 1 }, power: { kind: 'command', cycle: `${plug} cycle`, on: `${plug} on` } });
  const ended = async () => { for (;;) { const a = await press({}); if (!a.doing) return a.did.text; await new Promise((r) => setTimeout(r, 200)); } };

  assert.deepEqual((await Promise.all([press({ op: 'power_cycle' }), press({ op: 'power_cycle' })])).map((a) => a.doing), ['power_cycle', 'power_cycle']);
  const during = await press({ op: 'type', args: { text: 'not yet' } });
  assert.deepEqual([during.ok, during.doing, world.st.typed], [false, 'power_cycle', []]);
  assert.match(await ended(), /power went off and on/);
  assert.deepEqual(did(), ['cycle']);
  await press({ op: 'power_cycle' });
  assert.match(await ended(), /too recently/);
  assert.deepEqual(did(), ['cycle']);

  world.st.video = false;
  assert.equal((await press({})).picture, null, 'no live video, no picture');
  await press({ op: 'power_on' });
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

test('the owner is the person this Mac is signed in to Tailscale as, never a tag', () => {
  const User = { 7: { LoginName: 'ada@example.com' } };
  assert.equal(ownerOf({ Self: { UserID: 7 }, User }), 'ada@example.com');
  assert.equal(ownerOf({ Self: { UserID: 7, Tags: ['tag:kvm'] }, User }), null);
  assert.equal(ownerOf({}), null);
});
