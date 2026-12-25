import './setup.mjs';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import worker, { House } from '../push/worker.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const env = { SEAL: 'some long random text', APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_KEY_P8: privateKey.export({ type: 'pkcs8', format: 'pem' }), HOUSES: { idFromName: String, get: () => ({ fetch: async () => {} }) } };
const token = 'ab'.repeat(32);
const post = (url, body, headers) => worker.fetch(new Request(url, { method: 'POST', body: body && JSON.stringify(body), headers }), env);
const register = async () => (await (await post('https://push.example/phones', { token })).json()).address;

function apple(t, answer) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => { calls.push({ url, ...options }); return answer(); });
  return calls;
}

test('a phone trades its token for an address that wakes it, and says only which kind of notice', async (t) => {
  const calls = apple(t, () => new Response(null, { status: 200 }));
  const address = await register();
  assert.ok(!address.includes(token) && new URL(address).pathname.length > 80, 'the token is sealed');
  assert.equal(await register(), address, 'asked again, the same address');
  assert.equal((await post(address, undefined, { Topic: 'leave' })).status, 201);
  assert.deepEqual(calls.map((c) => c.url), [`https://api.push.apple.com/3/device/${token}`]);
  assert.equal(JSON.parse(calls[0].body).aps.alert.title, 'Housesitter needs your OK');
  assert.equal((await post(address, undefined, { Topic: 'answer', 'X-Turn': 'a'.repeat(32) })).status, 201);
  await post(address, undefined, { Topic: 'answer', 'X-Turn': 'anything else' });
  assert.deepEqual(calls.map((c) => [c.headers['apns-collapse-id'], JSON.parse(c.body).turn]), [['housesitter-leave', undefined], [`housesitter-${'a'.repeat(32)}`, 'a'.repeat(32)], ['housesitter-answer', undefined]]);
  const [head, claims, proof] = calls[0].headers.authorization.slice('bearer '.length).split('.');
  assert.ok(verify('sha256', `${head}.${claims}`, { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(proof, 'base64url')), 'signed with the key Apple knows');
});

test('an address nobody was given wakes no phone, and what is not a token gets none', async (t) => {
  const calls = apple(t, () => new Response(null, { status: 200 }));
  const address = await register();
  for (const bad of ['https://push.example/', 'https://push.example/nonsense', address.slice(0, -4) + 'AAAA']) assert.equal((await post(bad)).status, 404, bad);
  for (const body of [undefined, {}, { token: 'x' }, { token: '../../evil' }]) assert.equal((await post('https://push.example/phones', body)).status, 400);
  assert.equal(calls.length, 0);
});

test('a phone that took the app off is forgotten, and a fault is not', async (t) => {
  let status = 410;
  apple(t, () => Response.json({ reason: status === 410 ? 'Unregistered' : 'InternalServerError' }, { status }));
  const address = await register();
  assert.equal((await post(address)).status, 410);
  status = 500;
  assert.equal((await post(address)).status, 502);
});

// Cloudflare's side of `House`: each object's storage and its one alarm, on a clock the test moves.
function houses(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const all = new Map(), before = env.HOUSES;
  env.HOUSES = { idFromName: (id) => id, get: (id) => {
    if (!all.has(id)) {
      const kept = new Map(), o = { kept, at: null };
      o.house = new House({ storage: {
        get: async (k) => Array.isArray(k) ? new Map(k.filter((f) => kept.has(f)).map((f) => [f, kept.get(f)])) : kept.get(k),
        put: async (k, v) => { kept.set(k, v); }, setAlarm: async (at) => { o.at = at; }, deleteAll: async () => { kept.clear(); o.at = null; },
      } }, env);
      all.set(id, o);
    }
    return { fetch: (url, options) => all.get(id).house.fetch(new Request(url, options)) };
  } };
  t.after(() => { env.HOUSES = before; });
  const due = async () => { for (const o of all.values()) for (let i = 0; o.at !== null && o.at <= Date.now() && i < 9; i++) { o.at = null; await o.house.alarm(); } };
  return { all, pass: async (minutes) => { for (let i = 0; i < minutes; i++) { t.mock.timers.tick(60000); await due(); } }, due, jump: async (minutes) => { t.mock.timers.tick(minutes * 60000); await due(); } };
}
const kinds = (calls) => calls.map((c) => c.headers['apns-collapse-id'].slice('housesitter-'.length));
const here = (address) => address.replace('example/', 'example/here/');
const macs = (address) => `https://push.example/here/${createHash('sha256').update(new URL(address).pathname.slice(1)).digest('hex')}`;

test('the phone hears once when the whole house goes quiet, and once when it is back', async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response(null, { status: 200 }));
  const address = await register();
  for (let i = 0; i < 6; i++) { assert.equal((await post(here(address))).status, 200); await post(macs(address)); await pass(5); }
  for (let i = 0; i < 6; i++) { assert.equal((await post(macs(address))).status, 200); await pass(5); }
  assert.deepEqual(kinds(calls), [], 'the KVMs are quiet, and a Mac still checks in');
  await pass(9);
  assert.deepEqual(kinds(calls), []);
  await pass(300);
  assert.deepEqual(kinds(calls), ['quiet'], 'once, however long it lasts');
  const { aps, kind } = JSON.parse(calls[0].body);
  assert.deepEqual([aps['mutable-content'], kind], [undefined, 'mac'], 'the app shows it as it is, and a tap opens the list of Macs');
  await Promise.all([post(here(address)), post(here(address)), post(macs(address))]);
  await due();
  await post(here(address));
  await pass(10);
  assert.deepEqual(kinds(calls), ['quiet', 'back']);
  await pass(20);
  assert.deepEqual(kinds(calls), ['quiet', 'back', 'quiet'], 'and the next time too');
});

test('an address no KVM has named sends nothing, and is not kept', async (t) => {
  const { all, pass } = houses(t), calls = apple(t, () => new Response(null, { status: 200 }));
  const address = await register();
  assert.equal((await post(macs(address))).status, 404);
  assert.equal((await post('https://push.example/here/nonsense')).status, 404);
  await pass(60);
  assert.deepEqual([calls.length, [...all.values()].map((o) => o.kept.size)], [0, [0]]);
});

test('a notice Apple could not take is tried again, and a phone that took the app off is forgotten', async (t) => {
  const { all, pass } = houses(t);
  let status = 503;
  const calls = apple(t, () => { if (!status) throw new Error('no route'); return Response.json({}, { status }); });
  const address = await register();
  await post(here(address));
  await pass(17);
  status = 0;
  await pass(2);
  status = 200;
  await pass(60);
  assert.deepEqual(kinds(calls), Array(6).fill('quiet'), 'five that failed, then one that arrived');
  status = 410;
  await post(here(address));
  await pass(60);
  const kept = () => [...all.values()][0].kept.size;
  assert.deepEqual([kinds(calls).slice(6), kept()], [['back'], 0]);
  await post(here(address));
  assert.ok(kept());
  assert.equal((await post(address, undefined, { Topic: 'mac' })).status, 410);
  assert.equal(kept(), 0, "a KVM's own notification says so too, so a Mac's check-ins can't keep the phone here");
  await post(here(address));
  env.SEAL = 'another';
  await pass(16);
  env.SEAL = 'some long random text';
  assert.deepEqual([kinds(calls).slice(6), kept()], [['back', 'mac'], 0], 'and an address nobody can open any more');
});

test('a check-in that arrives while Apple answers is not lost', async (t) => {
  const { pass, due } = houses(t);
  const address = await register();
  let during = () => post(here(address));
  const calls = apple(t, async () => { const now = during; during = null; await now?.(); return new Response(null, { status: 200 }); });
  await post(here(address));
  await pass(15);
  await due();
  assert.deepEqual(kinds(calls), ['quiet', 'back']);
});

test('an alarm that comes late after a Cloudflare outage gives the house its 15 minutes again', async (t) => {
  const { pass, jump } = houses(t), calls = apple(t, () => new Response(null, { status: 200 }));
  const address = await register();
  await post(here(address));
  await jump(90);
  await pass(14);
  assert.deepEqual(kinds(calls), []);
  await pass(1);
  assert.deepEqual(kinds(calls), ['quiet']);
});
