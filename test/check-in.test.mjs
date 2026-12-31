// A Mac puts itself on the fleet page: which KVMs it tells, what it says, and that one silent KVM never keeps the rest.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { agentReport, keepHeld, checkIn, housePhones, fetchThrough, goodName, heardFrom, kvmsOf, macId, maySleep, notForHouse, record, stillHere, tailnet, tellOfSilence, UNSAID, watching, watchingKvms } from '../src/check-in.mjs';
import { installPage, realDeps } from '../src/adopt.mjs';
import { readJson } from '../src/recovery.mjs';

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

const mac = (own, model) => (cmd) => ({ stdout: cmd.endsWith('scutil') ? `${own}\n` : model ? `      Model Name: ${model}\n      Chip: Apple M5\n` : '' });

test('a Mac given no name gets one a person would call it', () => {
  assert.equal(goodName('Grace', mac("Ada's Mac mini", 'Mac mini')), "Ada's Mac mini", 'the name in its settings');
  assert.equal(goodName('Grace', mac('grace-mini', 'Mac mini')), "Grace's Mac mini", 'a hostname is no name');
  assert.equal(goodName('Grace', mac('Mac mini', 'Mac mini')), "Grace's Mac mini", 'nor is what every Mac mini is called');
  assert.equal(goodName('Grace', mac('Mac mini (2)', 'Mac mini')), "Grace's Mac mini", 'numbered by macOS');
  assert.equal(goodName(null, mac('grace-mini', 'Mac mini')), null, 'no name rather than one that others have');
  assert.equal(goodName('Grace', mac('grace-mini', null)), null, 'macOS would not say');
});

test('an existing Mac shows the same name as at setup without changing how it checks in', () => {
  const fleet = Object.freeze({ agent: 'Birch', kind: 'personal' });
  const input = { fleet, hostname: 'birch-mini.local', freeGb: 200 };
  for (const own of ['birch-mini', 'Mac mini (2)', 'The Workshop']) {
    const run = mac(own, 'Mac mini');
    const ordinary = record({ ...input, run });
    const setup = record({ ...input, fleet: { ...fleet, name: goodName(fleet.agent, run) } });
    assert.equal(ordinary.name, 'birch-mini');
    assert.equal(ordinary.display_names[0], setup.name);
    assert.equal(setup.display_names, undefined);
  }
  assert.deepEqual(record({ ...input, run: mac('The Workshop (2)', 'Mac mini') }).display_names, ['The Workshop', "Birch's Mac mini"]);
  const chosen = record({ ...input, fleet: { ...fleet, name: 'Studio' }, run: () => assert.fail('already named') });
  assert.deepEqual([chosen.name, chosen.display_names], ['Studio', undefined]);
  const unknown = record({ ...input, run: mac('birch-mini', null) });
  assert.deepEqual([unknown.name, unknown.display_names], ['birch-mini', undefined]);
});

test('a prompt that waits on the screen is one of its problems', () => {
  assert.deepEqual(record({ hostname: 'x', freeGb: 200, prompts: ['a system prompt is waiting on its screen'] }).problems, ['a system prompt is waiting on its screen']);
});

test('no name of a program, a window or a Mac makes a KVM refuse a check-in', () => {
  const odd = ['\u200eWhatsApp', 'Caf\u00e9\u00a0Bar', '\u5fae\u4fe1', 'one\ttwo\u2028three', 'cut \ud83d', '\ue000tool', '\u2066x\u2069', 'x'.repeat(400), '\u{1f600}'.repeat(400), '\u200b'];
  const said = odd.map((name) => record({ hostname: 'x', freeGb: 200, prompts: [name] }));
  assert.deepEqual(said.slice(0, 7).map((r) => r.problems[0]), ['WhatsApp', 'Caf\u00e9 Bar', '\u5fae\u4fe1', 'one two three', 'cut', 'tool', 'x']);
  assert.deepEqual(said.at(-1).problems, [], 'nothing is left of it to say');
  said.push(record({ fleet: { name: 'The\u00a0Workshop', agent: '\u200eBirch' }, freeGb: 200 }), record({ fleet: { agent: 'Birch' }, hostname: 'x', freeGb: 200, run: mac('The\u00a0Work shop', 'Mac mini') }));
  assert.deepEqual([said.at(-2).name, said.at(-2).agent, said.at(-1).display_names[0]], ['The Workshop', 'Birch', 'The Work shop']);
  assert.deepEqual([said.at(-2).full, said.at(-1).full], [{ name: 'The\u00a0Workshop', agent: '\u200eBirch' }, undefined], 'what its own KVM may know it by');
  // Its KVM matches it by the exact name: on an older release `name`, on this one `full` where there is one.
  for (const name of [' Studio', 'Studio ', 'The  Studio']) for (const r of [record({ fleet: { name, agent: name }, freeGb: 200 })]) assert.deepEqual([r.name, r.agent, r.full], [name, name, undefined]);
  for (const name of ['\u00a0Studio', '\uf8ff Studio', '\u0378 Studio', '\u200eStudio', 'x'.repeat(75)]) assert.equal(record({ fleet: { name }, freeGb: 200 }).full.name, name);
  const nameless = [{ name: '\u200b' }, { name: ' ', agent: 'Birch' }].flatMap((fleet) => ['oak-mini.local', '\u200b.local'].map((hostname) => record({ fleet, hostname, freeGb: 200, run: mac('', 'Mac mini') })));
  assert.deepEqual(nameless.map((r) => r.name), ['oak-mini', 'A Mac with no name', 'oak-mini', "Birch's Mac"]);
  said.push(...nameless);
  const teller = ['birch', '\u200b'].map((tell) => record({ fleet: { agent: '\u200b', tell }, hostname: '\u200b', freeGb: 200, run: mac('', 'Mac mini') }));
  assert.deepEqual(teller.map((r) => [r.name, r.agent, r.display_names]), [["birch's Mac", 'birch', undefined], ['A Mac with no name', null, undefined]]);
  said.push(...teller);
  assert.deepEqual(['The\u00a0Workshop', 'The\u3000Workshop', 'birch-mini', 'Mac\u00a0mini'].map((own) => goodName('Birch', mac(own, 'Mac mini'))), ['The Workshop', 'The Workshop', "Birch's Mac mini", "Birch's Mac mini"]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-names-'));
  const r = spawnSync('python3', ['-c', 'import json, sys; sys.path.insert(0, "device"); import page; page.HOME = sys.argv[1]; print(json.dumps([page.check_in(b, "100.64.0.1") for b in json.load(sys.stdin)]))', home],
    { cwd: path.join(import.meta.dirname, '..'), input: JSON.stringify(said), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  fs.rmSync(home, { recursive: true });
  assert.deepEqual(JSON.parse(r.stdout || 'null'), said.map(() => null), r.stderr);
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

test('a Tailscale that exits 0 with words where its status belongs is asked again', () => {
  const words = 'The Tailscale CLI failed to start: not enough memory\nmore', good = JSON.stringify({ TUN: true, Peer: {} });
  const ask = (...answers) => { let n = 0; const run = () => answers[n++] ?? { status: 1 }; return { net: () => tailnet({ run, bins: [process.execPath], home: '/none', pause: 0 }), asked: () => n }; };
  const slow = ask({ status: 0, stdout: words }, { status: 0, stdout: good });
  assert.deepEqual([slow.net().odd, slow.asked()], [words.split('\n')[0], 2]);
  const never = ask(...Array(9).fill({ status: 0, stdout: words }));
  assert.throws(never.net, /answered "The Tailscale CLI failed to start: not enough memory" instead of its status/);
  assert.equal(never.asked(), 2);
  assert.throws(ask({ status: 0, stdout: '' }).net, /answered "nothing"/);
  const out = ask({ status: 1 });
  assert.throws(out.net, /not answering on this Mac/);
  assert.equal(out.asked(), 1, 'a Tailscale that is off is not waited for');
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

test('a KVM with an unknown caller still tells the Macs what it knows', async () => {
  const fetchFn = async () => Response.json({ error: "Can't check your identity", own: { name: 'Studio' }, macs: [] }, { status: 503 });
  const [said] = await heardFrom([{ kvm: 'a', online: true }], { fetchFn });
  assert.equal(said.mac.name, 'Studio');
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
  const answer = (status, body) => ask(async () => Response.json(body, { status }));
  const macs = [{ page: `https://${target}:8443/`, watch: check }];
  assert.equal((await answer(503, { error: 'who asks is unknown', macs }))[0].kvm, 'desk', 'it still says what it watches');
  assert.equal(await answer(503, { error: 'busy' }), null);
  assert.equal(await answer(500, { macs }), null);
});

test('every KVM is told, and one that fails says why', async () => {
  const seen = [];
  const fetchFn = async (url, o) => {
    seen.push([url, JSON.parse(o.body).name]);
    if (url.includes('down')) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return url.includes('old') ? { ok: false, status: 400, json: async () => ({ error: 'kind: personal or work' }) } : { ok: true };
  };
  assert.deepEqual(await checkIn({ name: 'Studio' }, [...['up', 'down', 'old'].map((kvm) => ({ kvm, online: true })), { kvm: 'gone', online: false }], { fetchFn, home: process.env.HOME }), [{ kvm: 'up', ok: true }, { kvm: 'down', ok: false, why: 'ECONNREFUSED' }, { kvm: 'old', ok: false, why: 'kind: personal or work' }]);
  assert.deepEqual(seen[0], ['https://up:8443/api/check-in', 'Studio']);
});

test('health and list check-ins keep one anonymous identity across address and name changes, distinct from another installation', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-mac-id-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-mac-id-other-'));
  const seen = [];
  const fetchFn = async (_, o) => { seen.push(JSON.parse(o.body)); return { ok: true, json: async () => ({ asked: true }) }; };
  for (const rec of [{ name: 'Studio' }, { asked_from: 'Workshop', takes: true }, { name: 'Workshop' }])
    await checkIn(rec, [{ kvm: 'up', online: true }], { home, fetchFn });
  assert.equal(new Set(seen.map((r) => r.mac_id)).size, 1);
  assert.notEqual(seen[0].mac_id, macId(other));
  assert.equal(fs.readFileSync(path.join(home, '.local', 'state', 'housesitter', 'mac-id'), 'utf8').trim(), seen[0].mac_id);
  assert.equal(seen[1].name, undefined, 'a list is still not a health reading for an older KVM');
});

test('separate check-in processes starting together adopt the same fully written identity', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-mac-id-race-'));
  const source = `import { macId } from ${JSON.stringify(new URL('../src/check-in.mjs', import.meta.url).href)}; console.log(macId(process.argv[1]));`;
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source, home], { timeout: 5000 });
    let out = '', err = '';
    child.stdout.on('data', (s) => { out += s; });
    child.stderr.on('data', (s) => { err += s; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(out.trim()) : reject(new Error(err || `identity process exited ${code}`)));
  });
  const ids = await Promise.all(Array.from({ length: 6 }, run));
  assert.equal(new Set(ids).size, 1);
  assert.equal(macId(home), ids[0]);
  assert.deepEqual(fs.readdirSync(path.join(home, '.local', 'state', 'housesitter')), ['mac-id']);
});

test('a damaged saved identity fails explicitly before sending any check-in', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-mac-id-bad-'));
  macId(home);
  fs.writeFileSync(path.join(home, '.local', 'state', 'housesitter', 'mac-id'), '');
  await assert.rejects(checkIn({ name: 'Studio' }, [{ kvm: 'up', online: true }], { home, fetchFn: () => assert.fail('must not send a replacement identity') }), /Invalid Mac identity.*Restore/);
});

test('a full or inaccessible identity store still reports health, explicitly without a persistent identity', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  for (const code of ['EACCES', 'ENOSPC']) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-mac-id-io-'));
    const link = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error(`synthetic ${code}`), { code }); });
    const seen = [];
    const fetchFn = async (_, o) => { seen.push(JSON.parse(o.body)); return { ok: true }; };
    const result = await checkIn({ name: 'Studio', problems: ['the disk is nearly full'] }, [{ kvm: 'up', online: true }], { home, fetchFn });
    assert.deepEqual(result, [{ kvm: 'up', ok: true }]);
    assert.deepEqual(seen[0].problems, ['the disk is nearly full']);
    assert.equal('mac_id' in seen[0], false);
    assert.match(errors.mock.calls.at(-1).arguments[0], new RegExp(`${code}.*Checking in without it.*housesitter fleet check-in`));
    assert.deepEqual(fs.readdirSync(path.join(home, '.local', 'state', 'housesitter')), []);
    link.mock.restore();
  }
});

test('a failed identity write closes and removes only its exclusively created temporary file', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-mac-id-write-'));
  const dir = path.join(home, '.local', 'state', 'housesitter');
  const originalWrite = fs.writeFileSync;
  let fd;
  const write = t.mock.method(fs, 'writeFileSync', (file, _data, options) => {
    if (typeof file === 'number') fd = file;
    originalWrite(file, 'partial', options);
    throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' });
  });
  assert.throws(() => macId(home), { code: 'ENOSPC' });
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  write.mock.restore();
  const originalOpen = fs.openSync;
  let collision;
  t.mock.method(fs, 'openSync', (file, flags, mode) => {
    if (flags !== 'wx') return originalOpen(file, flags, mode);
    collision = file;
    const other = originalOpen(file, flags, mode);
    originalWrite(other, 'not this process\'s file');
    fs.closeSync(other);
    throw Object.assign(new Error('synthetic collision'), { code: 'EEXIST' });
  });
  assert.throws(() => macId(home), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(collision, 'utf8'), 'not this process\'s file');
  assert.equal(fs.existsSync(path.join(dir, 'mac-id')), false);
});

test('a Mac says the house is there for each phone, and drops only one the Worker does not know', async () => {
  const seen = [];
  const fetchFn = async (url, o) => { seen.push([o.method, new URL(url).pathname]); if (url.endsWith('c')) throw new Error('offline'); return { status: url.endsWith('b') ? 404 : url.endsWith('d') ? 500 : 200 }; };
  assert.deepEqual(await stillHere(['a', 'b', 'c', 'd'], { fetchFn }), { known: ['a', 'c', 'd'], received: true, watched: false, held: null });
  assert.equal((await stillHere(['c', 'd'], { fetchFn })).received, false);
  assert.deepEqual(seen[0], ['POST', '/here/a']);
  const page = async (_, o) => ({ ok: true, json: async () => (JSON.parse(o.body).house ? { house: ['a'] } : {}) });
  assert.deepEqual(await checkIn({ name: 'Studio', house: true }, [{ kvm: 'up', online: true }], { fetchFn: page, home: process.env.HOME }), [{ kvm: 'up', ok: true, house: ['a'] }]);
});

test('the agent is asked for by its own folder, however the fleet spells it', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-spelling-'));
  for (const f of ['Tern.ouro', 'ferry.ouro', 'ferry-old.ouro']) fs.mkdirSync(path.join(home, 'AgentBundles', f), { recursive: true });
  t.mock.method(console, 'error', () => {});
  const asked = (name) => { let as; agentReport(name, { home, run: (_, args) => { as = args[2]; return { status: 1 }; } }); return as; };
  assert.deepEqual(['Ferry', ' ferry ', 'tern', 'Gull'].map(asked), ['ferry', 'ferry', 'Tern', 'Gull']);
});

test('only a matching, answering daemon counts, not a live Mac or an offline bundle; a pause stops no reply', (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  const ask = (data, status = 0) => agentReport('Ferry', { home: '/fixture', run: (bin, args, opts) => {
    assert.equal(bin, '/fixture/.local/bin/ouro-v2');
    assert.deepEqual(args, ['status', '--agent', 'Ferry', '--json']);
    assert.ok(opts.timeout > 0 && opts.timeout < 60000);
    return { status, stdout: data ? JSON.stringify({ data }) : 'not JSON' };
  } });
  const up = { agent: 'ferry', ready: true, daemon_running: true, paused: false };
  assert.equal(ask(up).ready, true);
  assert.equal(ask({ ...up, paused: true }).ready, true, 'the person paused its notes, and it still answers');
  for (const patch of [{ ready: false }, { daemon_running: false }, { daemon_running: false, paused: true }, { daemon_running: 'true' }]) {
    assert.equal(ask({ ...up, ...patch }).ready, false);
  }
  for (const report of [ask({ ...up, agent: 'other' }), ask(up, null), ask(null)]) assert.equal(report, null);
  assert.equal(logs.mock.callCount(), 3);
  assert.equal(agentReport(null, { run: () => assert.fail('no agent configured') }), null);
});

test('answerability uses the last reply, without alerting on an old or unknown sign-in refusal', () => {
  const up = { agent: 'ferry', ready: true, daemon_running: true };
  const ask = (patch) => agentReport('Ferry', { home: '/fixture', run: () => ({
    status: 0, stdout: JSON.stringify({ data: { ...up, ...patch } }),
  }) }).ready;
  assert.equal(ask({ can_answer: true, cannot_answer: null }), true, 'a working fallback answers');
  assert.equal(ask({ can_answer: false, cannot_answer: { reason: 'sign_in', last_ms_ago: 0 } }), false);
  assert.equal(ask({ can_answer: false, cannot_answer: { reason: 'sign_in', last_ms_ago: 299999 } }), false);
  assert.equal(ask({ can_answer: false, cannot_answer: { reason: 'sign_in', last_ms_ago: 300000 } }), null, 'an old refusal may have cleared');
  for (const last_ms_ago of [undefined, null, -1, '1000']) {
    assert.equal(ask({ can_answer: false, cannot_answer: { reason: 'sign_in', last_ms_ago } }), null);
  }
  for (const reason of ['credential_store', 'bundle', 'not_running']) {
    assert.equal(ask({ can_answer: false, cannot_answer: { reason } }), false, reason);
  }
  assert.equal(ask({ can_answer: null, cannot_answer: null }), null);
  assert.equal(ask({}), true, 'an older release has no answerability field');
  assert.equal(ask({ daemon_running: false, can_answer: null }), false, 'a stopped daemon cannot answer');
  assert.equal(ask({ ready: false, can_answer: true }), false, 'a broken bundle cannot answer');
});

test("a Mac that can't find out says so: too slow, failed, or a daemon too busy to answer", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-busy-'));
  fs.mkdirSync(path.join(home, 'AgentBundles', 'ferry.ouro'), { recursive: true });
  const logs = t.mock.method(console, 'error', () => {});
  const said = (r) => agentReport('Ferry', { home, run: () => r });
  const status = (data) => ({ status: 0, stdout: JSON.stringify({ data: { agent: 'ferry', ...data } }) });
  const failed = (code) => Object.assign(new Error(code), { code });
  const unknown = { agent: 'ferry', ready: null };
  assert.deepEqual(said({ status: null, error: failed('ETIMEDOUT'), stdout: '' }), unknown);
  assert.match(logs.mock.calls[0].arguments[0], /Couldn't find out whether ferry can answer: its status took over 10 seconds/);
  assert.deepEqual(said({ status: 1, stdout: '' }), unknown);
  assert.deepEqual(said(status({ daemon_running: true, ready: false, status: 'not_answering' })), unknown);
  assert.deepEqual(said(status({ daemon_running: false, ready: false, status: 'starting' })), unknown);
  assert.deepEqual(said(status({ daemon_running: false, ready: true, status: 'ready' })), { agent: 'ferry', ready: false });
  assert.equal(said({ status: null, error: failed('ENOENT') }), null, 'no Ouroboros here at all');
});

test("a missing ouro-v2 means the agent can't answer only where it answered before", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-gone-')), file = path.join(home, 'answered.json');
  for (const f of ['ferry.ouro', 'gull.ouro']) fs.mkdirSync(path.join(home, 'AgentBundles', f), { recursive: true });
  t.mock.method(console, 'error', () => {});
  const up = (_, args) => ({ status: 0, stdout: JSON.stringify({ data: { agent: args[2], ready: true, daemon_running: true } }) });
  const gone = () => ({ status: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) });
  const ask = (run, name = 'Ferry') => agentReport(name, { home, run, file })?.ready;
  assert.equal(ask(gone), undefined, 'it never answered here');
  assert.equal(ask(up), true);
  assert.equal(ask(gone), false);
  assert.equal(ask(gone, 'Gull'), undefined, 'the note is about Ferry');
  fs.rmSync(path.join(home, 'AgentBundles', 'ferry.ouro'), { recursive: true });
  assert.equal(ask(gone), undefined, 'the agent was taken off this Mac');
  assert.equal(agentReport('Gull', { home, run: up, file: path.join(file, 'no-such-folder') }).ready, true, 'a note that cannot be saved stops nothing');
});

test("the notices the Worker didn't send are saved, and a disk with no room stops nothing", (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-held-')), 'held.json');
  keepHeld(file, [{ at: 0, agent: 'a', kind: 'unavailable' }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), [{ at: '1970-01-01T00:00:00.000Z', agent: 'a', kind: 'unavailable' }]);
  const logs = t.mock.method(console, 'error', () => {});
  keepHeld(path.join(file, 'no-such-folder'), [{ at: 0, agent: 'a', kind: 'available' }]);
  assert.match(logs.mock.calls[0].arguments[0], /Couldn't save/);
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

test('the copy this Mac reported before is retired until the Worker confirms it, and one it reports again is left alone', async (t) => {
  t.mock.method(console, 'error', () => {});
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-watching-')), 'house-agent.json');
  const keys = ['one.a.b', 'two.c.d', 'three.e.f', 'old'], none = () => assert.fail('nothing to retire');
  let gone = [];
  const answers = (codes) => async (url, opts) => { assert.equal(JSON.parse(opts.body).gone, true); const id = url.split('/').at(-1); gone.push(id); return { status: codes[id] ?? 200 }; };
  assert.equal(await watching(file, null, keys, { fetchFn: none }), true, 'a Mac that never reported one');
  assert.equal(await watching(file, 'Ferry', keys, { fetchFn: none }), true);
  assert.equal(await watching(file, 'ferry ', keys, { fetchFn: none }), true, 'the same agent');
  assert.equal(await watching(file, 'Gull', keys, { fetchFn: answers({ two: 404, three: 503 }) }), false);
  assert.deepEqual(gone.splice(0), ['one', 'two', 'three']);
  assert.equal(await watching(file, 'Gull', keys, { fetchFn: answers({ three: 503 }) }), false);
  assert.deepEqual(gone.splice(0), ['three'], 'only what the Worker did not confirm');
  assert.equal(await watching(file, null, ['one.a.b'], { fetchFn: answers({}) }), true);
  assert.deepEqual(gone.splice(0), ['three', 'one'], 'both agents are done with');
  await watching(file, 'Ferry', keys, { fetchFn: none });
  assert.equal(await watching(file, null, keys, { fetchFn: answers({ one: 503 }) }), false);
  assert.equal(await watching(file, 'Ferry', keys, { fetchFn: none }), true, 'it is reported again');
});

test('only a personal Mac that is not managed and never sleeps speaks for the house', () => {
  const mac = (enrolled, batt = '') => (bin, args) => ({ stdout: bin.endsWith('profiles') ? enrolled : args[1] === 'batt' ? batt : '' });
  const no = 'Enrolled via DEP: No\nMDM enrollment: No\n';
  assert.equal(notForHouse({ kind: 'personal' }, mac(no)), null);
  for (const [fleet, run] of [[{}, mac(no)], [{ kind: 'work' }, mac(no)], [{ kind: 'personal' }, mac('MDM enrollment: Yes (User Approved)')], [{ kind: 'personal' }, mac(undefined)], [{ kind: 'personal' }, mac(no, 'InternalBattery-0')]]) assert.ok(notForHouse(fleet, run));
  assert.equal(notForHouse({ kind: 'personal' }, mac(undefined)), UNSAID, 'one unanswered question is not a managed Mac');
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

test('a Mac whose agent hears of it says which agent that is', () => {
  assert.equal(record({ fleet: { tell: 'ada' }, freeGb: 100 }).agent, 'ada');
  assert.equal(record({ fleet: { tell: 'ada', agent: 'Ada' }, freeGb: 100 }).agent, 'Ada');
});
