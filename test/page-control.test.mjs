// The fleet page's controls, end to end: the page's server, the sitter's own command path, and the fake KVM on a socket.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fakeWorld } from '../src/fake.mjs';
import { ownerOf } from '../src/check-in.mjs';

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

async function open(t, options) {
  const world = fakeWorld(options);
  const { sock, server } = await kvmSocket(world);
  const port = 20000 + (process.pid % 20000);
  const page = spawn('python3', ['scripts/page-sample.py', String(port), '--kvm', sock], { cwd: ROOT, stdio: 'ignore' });
  t.after(() => { page.kill(); server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { if (await fetch(url).then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 100)); }
  const press = async (body, headers = { origin: 'https://kvm.example.ts.net', 'x-forwarded-host': 'kvm.example.ts.net' }) => {
    const r = await fetch(`${url}/api/do`, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  return { world, press };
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
  for (const body of [{ op: 'type_secret', args: { name: 'mac' } }, { op: 'screenshot' }, { op: 'watch_check' }, { op: 'power_cycle', args: { attended: true } }, { op: 'unlock', args: { attended_test: true } }]) {
    assert.equal((await press(body)).ok, false, JSON.stringify(body));
  }
  for (const headers of [{}, { origin: 'https://evil.example', 'x-forwarded-host': 'kvm.example.ts.net' }]) assert.equal((await press({ op: 'click', args: { x: 1, y: 1 } }, headers)).status, 403);
  assert.equal(JSON.stringify([world.st.clicks, world.st.typed]), before);
});

test('the owner is the person this Mac is signed in to Tailscale as, never a tag', () => {
  const User = { 7: { LoginName: 'ada@example.com' } };
  assert.equal(ownerOf({ Self: { UserID: 7 }, User }), 'ada@example.com');
  assert.equal(ownerOf({ Self: { UserID: 7, Tags: ['tag:kvm'] }, User }), null);
  assert.equal(ownerOf({}), null);
});
