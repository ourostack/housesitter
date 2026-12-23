// A Mac puts itself on the fleet page: which KVMs it tells, what it says, and that one silent KVM never keeps the rest.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkIn, kvmsOf, maySleep, record } from '../src/check-in.mjs';
import { installPage } from '../src/adopt.mjs';

test('the KVMs are the tailnet\'s online devices with the KVM tag, and nothing else', () => {
  const Peer = {
    a: { DNSName: 'kvm-b.example.ts.net.', Tags: ['tag:kvm'], Online: true },
    b: { DNSName: 'kvm-a.example.ts.net.', Tags: ['tag:kvm'], Online: true },
    c: { DNSName: 'kvm-off.example.ts.net.', Tags: ['tag:kvm'], Online: false },
    d: { DNSName: 'server.example.ts.net.', Tags: ['tag:server'], Online: true },
    e: { DNSName: 'phone.example.ts.net.', Online: true },
  };
  assert.deepEqual(kvmsOf({ Peer }), ['kvm-a.example.ts.net', 'kvm-b.example.ts.net']);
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

test('every KVM is told, and one that fails says why', async () => {
  const seen = [];
  const fetchFn = async (url, o) => {
    seen.push([url, JSON.parse(o.body).name]);
    if (url.includes('down')) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return url.includes('old') ? { ok: false, status: 400, json: async () => ({ error: 'kind: personal or work' }) } : { ok: true };
  };
  assert.deepEqual(await checkIn({ name: 'Studio' }, ['up', 'down', 'old'], { fetchFn }), [{ kvm: 'up', ok: true }, { kvm: 'down', ok: false, why: 'ECONNREFUSED' }, { kvm: 'old', ok: false, why: 'kind: personal or work' }]);
  assert.deepEqual(seen[0], ['https://up:8443/api/check-in', 'Studio']);
});

test('installing the page puts its server and every file it serves on the KVM', async () => {
  const put = [];
  const r = await installPage({ ssh: async (cmd, input) => { put.push(cmd.match(/cat > \S+housesitter\/(\S+)\.new/)[1]); assert.ok(input); return { status: 0 }; }, readDevice: () => 'x' });
  assert.ok(r.ok);
  assert.deepEqual(put.filter((f) => !f.includes('ouro/')), ['page.py', 'page/brand.css', 'page/favicon.svg', 'page/index.html', 'page/page.js']);
  assert.equal(put.filter((f) => f.includes('ouro/')).length, 4);
  assert.equal((await installPage({ ssh: async () => ({ status: 1, stderr: 'No space left' }), readDevice: () => 'x' })).ok, false);
});
