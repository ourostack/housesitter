// A Mac puts itself on the fleet page: which KVMs it tells, what it says, and that one silent KVM never keeps the rest.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { agentReport, checkIn, fetchThrough, goodName, heardFrom, housePhones, kvmsOf, maySleep, notForHouse, record, retireCopies, stillHere, tailnet, tellOfSilence, watchingKvms } from '../src/check-in.mjs';
import { installPage, realDeps } from '../src/adopt.mjs';

test('the KVMs are the tailnet\'s online devices with the KVM tag, and nothing else', () => {
  const Peer = {
    a: { DNSName: 'kvm-b.example.ts.net.', Tags: ['tag:kvm'], Online: true },
    b: { DNSName: 'kvm-a.example.ts.net.', Tags: ['tag:kvm'], Online: true },
    c: { DNSName: 'kvm-off.example.ts.net.', Tags: ['tag:kvm'], Online: false },
    d: { DNSName: 'server.example.ts.net.', Tags: ['tag:server'], Online: true },
    e: { DNSName: 'phone.example.ts.net.', Online: true },
  };
  assert.deepEqual(kvmsOf({ Peer }).filter((k) => k.online).map((k) => k.kvm), ['kvm-a.example.ts.net', 'kvm-b.example.ts.net']);
  assert.deepEqual(kvmsOf({ Peer: null }), []);
});

test('a Mac goes by its config\'s name, else its own, and says when its disk is nearly full', () => {
  assert.deepEqual(record({ hostname: 'studio.local', freeGb: 200 }), { name: 'studio', kind: null, agent: null, sleeps: false, gone: false, problems: [] });
  const r = record({ fleet: { name: 'Studio', kind: 'personal', agent: 'Slugger' }, hostname: 'x', freeGb: 3 });
  assert.deepEqual([r.name, r.kind, r.agent, r.problems.length], ['Studio', 'personal', 'Slugger', 1]);
});

test('a Mac given no name gets one a person would call it', () => {
  const mac = (own, model) => (cmd) => ({ stdout: cmd.endsWith('scutil') ? `${own}\n` : model ? `      Model Name: ${model}\n      Chip: Apple M5\n` : '' });
  assert.equal(goodName('Grace', mac("Ada's Mac mini", 'Mac mini')), "Ada's Mac mini", 'the name in its settings');
  assert.equal(goodName('Grace', mac('grace-mini', 'Mac mini')), "Grace's Mac mini", 'a hostname is no name');
  assert.equal(goodName('Grace', mac('Mac mini', 'Mac mini')), "Grace's Mac mini", 'nor is what every Mac mini is called');
  assert.equal(goodName('Grace', mac('Mac mini (2)', 'Mac mini')), "Grace's Mac mini", 'numbered by macOS');
  assert.equal(goodName(null, mac('grace-mini', 'Mac mini')), null, 'no name rather than one that others have');
  assert.equal(goodName('Grace', mac('grace-mini', null)), null, 'macOS would not say');
});

test('a prompt that waits on the screen is one of its problems', () => {
  assert.deepEqual(record({ hostname: 'x', freeGb: 200, prompts: ['a system prompt is waiting on its screen'] }).problems, ['a system prompt is waiting on its screen']);
});

test('a Mac whose Tailscale runs as its user alone still checks in, through Tailscale itself', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-tailnet-')), pem = (f) => path.join(dir, f);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', pem('k'), '-out', pem('c')]).status !== 0) return t.skip('no openssl here');
  const [key, cert] = ['k', 'c'].map((f) => fs.readFileSync(pem(f)));
  const got = [];
  const page = https.createServer({ key, cert }, async (q, r) => {
    got.push([q.method, q.url, Buffer.concat(await q.toArray()).toString()]);
    r.writeHead(q.method === 'POST' ? 400 : 200).end('{"error":"kind: personal or work"}');
  });
  await new Promise((up) => page.listen(0, '127.0.0.1', up));
  t.after(() => page.close());
  // It answers only on the socket in the user's folder, as such a Tailscale does.
  const sock = path.join(dir, '.local', 'state', 'tailscale', 'tailscaled.sock'), bin = path.join(dir, 'tailscale');
  fs.mkdirSync(path.dirname(sock), { recursive: true });
  fs.writeFileSync(sock, '');
  fs.writeFileSync(bin, `#!${process.execPath}
const [socket, cmd, host, port] = process.argv.slice(2);
if (socket !== ${JSON.stringify(`--socket=${sock}`)}) process.exit(1);
if (cmd === 'status') console.log('{"TUN":false}');
else { const s = require('net').connect(port, host); process.stdin.pipe(s).pipe(process.stdout); }
`, { mode: 0o755 });
  const net = tailnet({ bins: [bin], home: dir });
  assert.equal(net.status.TUN, false);
  const url = `https://localhost:${page.address().port}/api/check-in`;
  await assert.rejects(net.fetchFn(url), /self-signed/, 'a KVM that cannot prove its name is refused');
  const fetchFn = fetchThrough([bin, `--socket=${sock}`], { ca: cert });
  assert.equal((await fetchFn(url)).ok, true);
  const r = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"Studio"}', signal: AbortSignal.timeout(20000) });
  assert.deepEqual([r.ok, r.status, await r.json()], [false, 400, { error: 'kind: personal or work' }]);
  assert.deepEqual(got, [['GET', '/api/check-in', ''], ['POST', '/api/check-in', '{"name":"Studio"}']]);
  // Tailscale leaves once the KVM has answered. Here it has stopped listening before the answer is read, as on a busy Mac.
  const gone = path.join(dir, 'gone');
  fs.writeFileSync(gone, `#!${process.execPath}
const [, host, port] = process.argv.slice(2), s = require('net').connect(port, host), late = [];
process.stdin.pipe(s);
s.once('data', (hello) => { process.stdout.write(hello); s.on('data', (d) => late.push(d)); });
s.on('end', () => { process.stdin.destroy(); require('fs').closeSync(0); setTimeout(() => process.stdout.end(Buffer.concat(late)), 50); });
`, { mode: 0o755 });
  assert.equal((await fetchThrough([gone], { ca: cert })(url)).ok, true);
  await assert.rejects(fetchThrough([bin, 'wrong socket'])(url));
  await assert.rejects(fetchThrough([path.join(dir, 'missing')])(url));
});

test('only a laptop that is let sleep may go silent', () => {
  const mac = (batt, settings) => (_bin, args) => ({ stdout: args[1] === 'batt' ? batt : settings });
  assert.equal(maySleep(mac('-InternalBattery-0 80%', ' SleepDisabled\t\t0\n sleep 1')), true);
  assert.equal(maySleep(mac('-InternalBattery-0 80%', ' SleepDisabled\t\t1\n sleep 0')), false);
  assert.equal(maySleep(mac("Now drawing from 'AC Power'", ' sleep 0')), false);
});

test('each KVM passes on its own Mac; a new one, one that is down and one that is off have none', async () => {
  const fetchFn = async (url) => {
    if (url.includes('down')) throw new Error('fetch failed');
    return { json: async () => (url.includes('new') ? JSON.parse('<html>') : { own: { name: 'Studio' } }) };
  };
  const said = await heardFrom([{ kvm: 'a', online: true }, { kvm: 'new', online: true }, { kvm: 'down', online: true }, { kvm: 'off', online: false }], { fetchFn });
  assert.deepEqual(said.map((k) => [k.kvm, k.online, k.mac?.name ?? null]), [['a', true, 'Studio'], ['new', true, null], ['down', true, null], ['off', false, null]]);
});

test('an agent hears once that a KVM is silent and once that it is back, also when its Mac is down with it', async () => {
  const [a, b, now] = ['kvm-a.example.ts.net', 'kvm-b.example.ts.net', 1e12];
  const row = (checkedIn) => ({ name: 'Studio', silent: { kvm: b, since: now - 7 * 60000, checked_in: checkedIn } });
  const ask = (macs, back = false) => heardFrom([{ kvm: a, online: true }, { kvm: b, online: true }], { fetchFn: async (url) => {
    if (url.includes(b) && !back) throw new Error('fetch failed');
    return { json: async () => (url.includes(b) ? { own: { name: 'Studio' }, macs: [] } : { own: { name: 'Mac mini' }, macs }) };
  } });
  const said = [];
  const pass = async (kvms, told, tell = async (text) => { said.push(text); return { ok: true }; }) => tellOfSilence(await kvms, told, tell, now);
  const down = row(now - 8 * 60000);
  assert.deepEqual(await pass(ask([{ name: 'Studio', word: 'No news', silent: null }]), {}), {}, 'a few misses are not silence yet: the other KVM decides');
  assert.deepEqual(await pass(ask([down]), {}, async () => ({ ok: false })), {}, 'a message that failed is tried again');
  const told = await pass(ask([down]), {});
  assert.deepEqual(told, { [b]: 'Studio' });
  assert.match(said[0], /^The KVM on Studio .* last answered 7 minutes ago, .* last checked in 8 minutes ago, so both may be down/);
  assert.deepEqual(await pass(ask([down]), told), told);
  assert.deepEqual(await pass(ask([]), told), told, 'dropped from the list is not back');
  assert.equal(said.length, 1);
  assert.deepEqual(await pass(ask([down], true), told), {});
  assert.match(said[1], /answers again/);
  await pass(ask([row(now)]), {});
  assert.match(said[2], /still checks in/);
  await pass(ask([row(null)]), {});
  assert.match(said[3], /nothing here says whether the Mac is up/);
  assert.deepEqual(await pass(ask([down], true), {}), {}, 'one that answers this Mac is not silent');
  assert.equal(said.length, 4);
});

test('only the observing KVM can confirm a fresh watch of the exact target and its app registration', async () => {
  const now = Date.now();
  const target = 'studio.example.ts.net';
  const peer = (dns) => ({ DNSName: `${dns}.`, Tags: ['tag:kvm'], Online: true });
  const listed = () => ({ Peer: { a: peer(target), b: peer('desk.example.ts.net'), other: peer('desk.other.ts.net') } });
  const own = { name: 'Studio', agent: 'some agent' };
  const ask = (fetchFn) => watchingKvms(target, { network: () => ({ status: listed(), fetchFn }), now });
  const read = (page, watch) => ask(async (url) => {
    if (url !== 'https://desk.example.ts.net:8443/api/macs') throw new Error('not the observing KVM');
    return Response.json({ own, macs: [{ ...own, page: page && `https://${page}:8443/`, watch }] });
  });
  const check = { target: 'studio', at: now, answered_at: now, app: true };
  for (const app of [true, false, null]) {
    assert.deepEqual(await read(target, { ...check, app }), [{ kvm: 'desk', at: now, answered_at: now, app }]);
  }
  for (const watch of [undefined, { ...check, at: now - 150001, answered_at: now - 150001 }, { ...check, at: now + 1 }, { ...check, target: 'other' }, { ...check, answered_at: 0 }]) {
    assert.deepEqual(await read(target, watch), [{ kvm: 'desk', at: null, answered_at: null, app: null }]);
  }
  assert.deepEqual(await read('studio.other.ts.net', check), []);
  assert.deepEqual(await read(null, { ...check, target: 'other' }), []);
  for (const check_in_at of [now - 150001, now + 1]) {
    const [peer] = await read(target, { ...check, check_in_at });
    assert.equal(peer.check_in_at, undefined, 'another check may keep the watch fresh, but not this Mac');
  }
  const silent = (kvm) => ask(async () => Response.json({ macs: [{ silent: { kvm }, watch: check }] }));
  assert.equal((await silent(target))[0].silent, true);
  assert.deepEqual(await silent('studio.other.ts.net'), []);
  assert.equal(await ask(async () => { throw new Error('offline'); }), null);
});

test('every KVM is told, and one that fails says why', async () => {
  const seen = [];
  const fetchFn = async (url, o) => {
    seen.push([url, JSON.parse(o.body).name]);
    if (url.includes('down')) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return url.includes('old') ? { ok: false, status: 400, json: async () => ({ error: 'kind: personal or work' }) } : { ok: true };
  };
  assert.deepEqual(await checkIn({ name: 'Studio' }, [...['up', 'down', 'old'].map((kvm) => ({ kvm, online: true })), { kvm: 'gone', online: false }], { fetchFn }), [{ kvm: 'up', ok: true }, { kvm: 'down', ok: false, why: 'ECONNREFUSED' }, { kvm: 'old', ok: false, why: 'kind: personal or work' }]);
  assert.deepEqual(seen[0], ['https://up:8443/api/check-in', 'Studio']);
});

test('a Mac says the house is there for each phone, and drops only one the Worker does not know', async () => {
  const seen = [];
  const fetchFn = async (url, o) => { seen.push([o.method, new URL(url).pathname]); if (url.endsWith('c')) throw new Error('offline'); return { status: url.endsWith('b') ? 404 : url.endsWith('d') ? 500 : 200 }; };
  assert.deepEqual(await stillHere(['a', 'b', 'c', 'd'], { fetchFn }), { known: ['a', 'c', 'd'], received: true, watched: false });
  assert.equal((await stillHere(['c', 'd'], { fetchFn })).received, false);
  assert.deepEqual(seen[0], ['POST', '/here/a']);
  const page = async (_, o) => ({ ok: true, json: async () => (JSON.parse(o.body).house ? { house: ['a'] } : {}) });
  assert.deepEqual(await checkIn({ name: 'Studio', house: true }, [{ kvm: 'up', online: true }], { fetchFn: page }), [{ kvm: 'up', ok: true, house: ['a'] }]);
});

test('only a matching, answering daemon counts, not a live Mac, a paused agent or an offline bundle', (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  const ask = (data, status = 0) => agentReport('Ferry', { home: '/fixture', run: (bin, args, opts) => {
    assert.equal(bin, '/fixture/.local/bin/ouro-v2');
    assert.deepEqual(args, ['status', '--agent', 'Ferry', '--json']);
    assert.ok(opts.timeout > 0 && opts.timeout < 60000);
    return { status, stdout: data ? JSON.stringify({ data }) : 'not JSON' };
  } });
  const up = { agent: 'ferry', ready: true, daemon_running: true, paused: false };
  assert.equal(ask(up).ready, true);
  for (const patch of [{ ready: false }, { daemon_running: false }, { paused: true }, { daemon_running: 'true' }]) {
    assert.equal(ask({ ...up, ...patch }).ready, false);
  }
  for (const report of [ask({ ...up, agent: 'other' }), ask(up, null), ask(null)]) assert.equal(report, null);
  assert.equal(logs.mock.callCount(), 3);
  assert.equal(agentReport(null, { run: () => assert.fail('no agent configured') }), null);
});

test('the Worker gets only per-phone tags and readiness, never the local names or status details', async () => {
  const payloads = [];
  const fetchFn = async (_, opts) => { payloads.push(opts.body && JSON.parse(opts.body)); return Response.json({}); };
  const data = { agent: 'ferry', ready: true, daemon_running: true, chats: ['private'], message: 'private' };
  const run = () => ({ status: 0, stdout: JSON.stringify({ data }) });
  const key = (id, n) => `${id}.${n.repeat(32)}.${n.repeat(64)}`;
  const phones = housePhones(['one'], [{ house: [key('one', '1'), key('two', '2')] }, { house: ['one'] }]);
  assert.deepEqual(phones, [key('one', '1'), key('two', '2')]);
  assert.deepEqual(housePhones(phones, [{ house: [key('one', '4')] }]), phones, 'a new tailnet address is not a new Mac');
  assert.equal((await stillHere(phones, { fetchFn, report: agentReport('Ferry', { run }) })).watched, false, 'old Worker');
  await stillHere([key('one', '3'), 'one'], { fetchFn, report: agentReport('ferry', { run }) });
  const [first, second, copy, legacy] = payloads;
  for (const p of [first, second, copy]) {
    assert.deepEqual(Object.keys(p).sort(), ['agent', 'copy', 'proof', 'ready']);
    assert.match(p.agent, /^[0-9a-f]{32}$/);
    assert.match(p.copy, /^[0-9a-f]{32}$/);
    assert.equal(p.ready, true);
  }
  assert.notEqual(first.agent, second.agent);
  assert.notEqual(first.copy, second.copy);
  assert.equal(first.agent, copy.agent);
  assert.notEqual(first.copy, copy.copy);
  assert.equal(legacy, undefined);
});

test('only unconfirmed retirements need another attempt, and a re-enabled agent is left alone', async (t) => {
  t.mock.method(console, 'error', () => {});
  const pending = [{ agent: 'ferry', phones: ['one.a.b', 'two.c.d', 'three.e.f'] }];
  const left = await retireCopies(pending, null, async (url, opts) => {
    assert.equal(JSON.parse(opts.body).gone, true);
    return { status: url.endsWith('one') ? 200 : url.endsWith('two') ? 404 : 503 };
  });
  assert.deepEqual(left, [{ agent: 'ferry', phones: ['three.e.f'] }]);
  assert.deepEqual(await retireCopies(left, 'ferry', () => assert.fail('re-enabled')), []);
  assert.deepEqual(await retireCopies(left, null, async () => ({ status: 200 })), []);
});

test('only a personal Mac that is not managed and never sleeps speaks for the house', () => {
  const mac = (enrolled, batt = '') => (bin, args) => ({ stdout: bin.endsWith('profiles') ? enrolled : args[1] === 'batt' ? batt : '' });
  const no = 'Enrolled via DEP: No\nMDM enrollment: No\n';
  assert.equal(notForHouse({ kind: 'personal' }, mac(no)), null);
  for (const [fleet, run] of [[{}, mac(no)], [{ kind: 'work' }, mac(no)], [{ kind: 'personal' }, mac('MDM enrollment: Yes (User Approved)')], [{ kind: 'personal' }, mac(undefined)], [{ kind: 'personal' }, mac(no, 'InternalBattery-0')]]) assert.ok(notForHouse(fleet, run));
});

test('installing the page puts its server and every file it serves on the KVM', async () => {
  const put = [];
  const r = await installPage({ ssh: async (cmd, input) => { put.push(cmd.match(/cat > \S+housesitter\/(\S+)\.new/)[1]); assert.ok(input); return { status: 0 }; }, readDevice: () => 'x' });
  assert.ok(r.ok);
  assert.deepEqual(put.filter((f) => !f.includes('ouro/')), ['page.py', 'page/app.webmanifest', 'page/brand.css', 'page/favicon.svg', 'page/icon-180.png', 'page/icon-512.png', 'page/index.html', 'page/live.js', 'page/page.js', 'page/sw.js']);
  assert.equal(put.filter((f) => f.includes('ouro/')).length, 4);
  assert.equal((await installPage({ ssh: async () => ({ status: 1, stderr: 'No space left' }), readDevice: () => 'x' })).ok, false);
  assert.equal(realDeps('mini', {}).readDevice('page/icon-180.png')[0], 0x89, 'a picture goes over as it is, never as text');
});
