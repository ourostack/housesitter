// A Mac puts itself on the fleet page: which KVMs it tells, what it says, and that one silent KVM never keeps the rest.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkIn, heardFrom, kvmsOf, maySleep, record, tellOfSilence } from '../src/check-in.mjs';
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

test('installing the page puts its server and every file it serves on the KVM', async () => {
  const put = [];
  const r = await installPage({ ssh: async (cmd, input) => { put.push(cmd.match(/cat > \S+housesitter\/(\S+)\.new/)[1]); assert.ok(input); return { status: 0 }; }, readDevice: () => 'x' });
  assert.ok(r.ok);
  assert.deepEqual(put.filter((f) => !f.includes('ouro/')), ['page.py', 'page/app.webmanifest', 'page/brand.css', 'page/favicon.svg', 'page/icon-180.png', 'page/icon-512.png', 'page/index.html', 'page/live.js', 'page/page.js', 'page/sw.js']);
  assert.equal(put.filter((f) => f.includes('ouro/')).length, 4);
  assert.equal((await installPage({ ssh: async () => ({ status: 1, stderr: 'No space left' }), readDevice: () => 'x' })).ok, false);
  assert.equal(realDeps('mini', {}).readDevice('page/icon-180.png')[0], 0x89, 'a picture goes over as it is, never as text');
});
