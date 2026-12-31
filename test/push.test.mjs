import './setup.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import worker, { House } from '../push/worker.mjs';
import { agentReport, stillHere } from '../src/check-in.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const env = { AGENT_NOTICES: 'on', SEAL: 'some long random text', APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_KEY_P8: privateKey.export({ type: 'pkcs8', format: 'pem' }), HOUSES: { idFromName: String, get: () => ({ fetch: async () => {} }) } };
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
      let gate = Promise.resolve();
      o.house = new House({ blockConcurrencyWhile: (fn) => (gate = gate.then(fn)), storage: {
        get: async (k) => structuredClone(Array.isArray(k) ? new Map(k.filter((f) => kept.has(f)).map((f) => [f, kept.get(f)])) : kept.get(k)),
        put: async (k, v) => { for (const [f, w] of typeof k === 'string' ? [[k, v]] : Object.entries(k)) kept.set(f, w); }, setAlarm: async (at) => { o.at = at; }, deleteAll: async () => { kept.clear(); o.at = null; },
      } }, env);
      all.set(id, o);
    }
    return { fetch: (url, options) => all.get(id).house.fetch(new Request(url, options)) };
  } };
  t.after(() => { env.HOUSES = before; });
  const due = async () => { for (const o of all.values()) for (let i = 0; o.at !== null && o.at <= Date.now() && i < 9; i++) { o.at = null; await o.house.alarm(); } };
  return { all, pass: async (minutes) => { for (let i = 0; i < minutes; i++) { t.mock.timers.tick(60000); await due(); } }, due, jump: async (minutes) => { t.mock.timers.tick(minutes * 60000); await due(); } };
}
const kinds = (calls) => calls.map((c) => c.headers['apns-collapse-id'].split('-')[1]);
const here = (address) => address.replace('example/', 'example/here/');
const macs = (address) => `https://push.example/here/${createHash('sha256').update(new URL(address).pathname.slice(1)).digest('hex')}`;
const json = { 'content-type': 'application/json' };
function report(address, id, ready, agent = 'a') {
  const copy = id.repeat(32);
  const proof = createHmac('sha256', new URL(address).pathname.slice(1)).update(`agent:${copy}`).digest('hex');
  return post(macs(address), { agent: agent.repeat(32), copy, proof, ready }, json);
}

test("Macs that say nothing are not Macs whose agent can't answer", async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response());
  const address = await register();
  const minutes = async (n, ...said) => { for (let i = 0; i < n; i++) { await post(here(address)); for (const ready of said) await report(address, '1', ready); await due(); await pass(1); } };
  await minutes(1, true);
  await report(address, '2', true);
  await minutes(60);
  await minutes(1, false);
  await minutes(20);
  await minutes(1, false);
  await minutes(1, true);
  assert.deepEqual(kinds(calls), [], 'one failure on each side of a silence is not a quarter of an hour of them');
  await minutes(12, false);
  await minutes(20);
  assert.deepEqual(kinds(calls), [], 'it went silent before the 15 minutes were up');
  await minutes(3, false);
  assert.deepEqual(kinds(calls), []);
  await minutes(2, false);
  assert.deepEqual(kinds(calls), ['unavailable'], 'the 12 minutes before the silence still count');
  await minutes(20);
  assert.deepEqual(kinds(calls), ['unavailable'], 'silence is no recovery');
  await minutes(1, true);
  assert.deepEqual(kinds(calls), ['unavailable', 'available']);
});

test('a Mac that is mostly silent does not put off the notice for one that keeps saying no', async (t) => {
  const { pass } = houses(t), calls = apple(t, () => new Response());
  const address = await register();
  await post(here(address));
  for (let i = 0; i < 18; i++) { await report(address, '1', false); if (i % 7 === 0) await report(address, '2', false); await pass(1); }
  assert.deepEqual(kinds(calls), ['unavailable']);
});

test('failures from before another Mac was ready count for nothing', async (t) => {
  const { pass } = houses(t), calls = apple(t, () => new Response());
  const address = await register();
  const minutes = async (n, id, ready) => { for (let i = 0; i < n; i++) { await post(here(address)); if (id) await report(address, id, ready); await pass(1); } };
  await minutes(12, '1', false);
  await minutes(8);
  await minutes(2, '2', true);
  await minutes(18);
  await minutes(14, '1', false);
  assert.deepEqual(kinds(calls), []);
  await minutes(1, '1', false);
  assert.deepEqual(kinds(calls), ['unavailable']);
});

test('a failure kept by the Worker before this one does not make the next failure a notice', async (t) => {
  const { all, pass } = houses(t), calls = apple(t, () => new Response());
  const address = await register(), start = Date.now();
  await post(here(address));
  await report(address, '1', false);
  await pass(1);
  const { kept } = [...all.values()][0], agents = kept.get('agents');
  agents['a'.repeat(32)].copies['1'.repeat(32)] = { at: start, ready: false };
  for (let i = 0; i < 60; i++) { await post(here(address)); await pass(1); }
  for (let i = 0; i < 15; i++) { assert.deepEqual(kinds(calls), []); await report(address, '1', false); await pass(1); }
  assert.deepEqual(kinds(calls), ['unavailable']);
});

test('both Macs check in but neither agent answers: 15 minutes from the last copy going down', async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response(null, { status: 200 }));
  const address = await register();
  await post(here(address));
  await report(address, '1', true);
  await report(address, '2', true);
  await pass(1);
  for (let i = 0; i < 22; i++) {
    await report(address, '1', false);
    await report(address, '2', false);
    await due();
    assert.deepEqual(kinds(calls), i < 15 ? [] : ['unavailable']);
    await pass(1);
  }
  await report(address, '1', true);
  await report(address, '2', false);
  await due();
  assert.deepEqual(kinds(calls), ['unavailable', 'available']);
  const notices = calls.map((c) => JSON.parse(c.body));
  assert.match(notices[0].aps.alert.title, /can't answer/);
  assert.match(notices[1].aps.alert.title, /can answer again/);
  for (const { aps, kind } of notices) assert.deepEqual([aps['mutable-content'], kind], [undefined, 'mac']);
});

for (const lost of [13, 14, 15]) {
  test(`one lost check-in, at minute ${lost}, does not put off the alert`, async (t) => {
    const { pass } = houses(t), calls = apple(t, () => new Response());
    const address = await register();
    await post(here(address));
    await report(address, '1', true);
    await report(address, '1', false);
    for (let i = 1; i <= 17; i++) {
      await pass(1);
      assert.equal(calls.length, i < 15 ? 0 : 1, `minute ${i}`);
      if (i !== lost) { await post(here(address)); await report(address, '1', false); }
    }
  });
}

test('rolling the Worker back and forward again is a gap, not an outage', async (t) => {
  const { all, pass, due } = houses(t), calls = apple(t, () => new Response());
  const address = await register();
  await post(here(address));
  await report(address, '1', true);
  // The Worker from before this check keeps `seen` and its alarm, and hears no agent.
  for (let i = 0; i < 30; i++) { const o = [...all.values()][0]; o.at = null; await pass(1); o.kept.set('seen', Date.now()); }
  await post(here(address));
  await due();
  await pass(1);
  await report(address, '1', true);
  await due();
  assert.deepEqual(kinds(calls), []);
});

test("when Apple's answer is lost, the phone ends up told what is true", async (t) => {
  const { pass, due } = houses(t);
  let lost = true;
  const calls = apple(t, () => { if (lost) throw new Error('cut off'); return new Response(); });
  const address = await register();
  const minutes = async (n, ready) => { for (let i = 0; i < n; i++) { await post(here(address)); await report(address, '1', ready); await due(); await pass(1); } };
  await minutes(15, false);
  assert.deepEqual(kinds(calls), ['unavailable']);
  lost = false;
  await minutes(3, true);
  assert.deepEqual(kinds(calls), ['unavailable', 'available'], 'it may have shown the first, so it hears the second');
  await minutes(15, false);
  lost = true;
  await report(address, '1', true);
  await due();
  lost = false;
  assert.deepEqual(kinds(calls).slice(2), ['unavailable', 'available']);
  await minutes(20, false);
  assert.deepEqual(kinds(calls).slice(4), ['unavailable'], 'the return it may have shown is over, so it hears that, once');
});

test('two agents get a notice each, a KVM can send neither, and 16 is the most a phone keeps', async (t) => {
  const { all, pass } = houses(t), calls = apple(t, () => new Response());
  const address = await register();
  for (const kind of ['unavailable', 'available', 'quiet', 'back']) await post(address, undefined, { Topic: kind });
  assert.deepEqual(new Set(kinds(calls.splice(0))), new Set(['answer']));
  await post(here(address));
  for (const agent of '0123456789abcdef') assert.equal((await report(address, '1', agent > '1', agent)).status, 200);
  const copy = '1'.repeat(32), proof = createHmac('sha256', new URL(address).pathname.slice(1)).update(`agent:${copy}`).digest('hex');
  assert.equal((await post(macs(address), { agent: '01'.repeat(16), copy, proof, ready: true }, json)).status, 429);
  assert.equal(Object.keys([...all.values()][0].kept.get('agents')).length, 16);
  for (let i = 0; i < 15; i++) { await post(here(address)); for (const agent of '0123456789abcdef') await report(address, '1', agent > '1', agent); await pass(1); }
  assert.equal(new Set(calls.map((c) => c.headers['apns-collapse-id'])).size, 2);
  assert.ok(calls.every((c) => c.headers['apns-collapse-id'].length <= 64), "Apple's limit");
});

test('retiring a copy does not say that the house is there', async (t) => {
  const { pass } = houses(t), calls = apple(t, () => new Response());
  const address = await register(), copy = '1'.repeat(32);
  await post(here(address));
  await report(address, '1', true);
  await pass(10);
  const proof = createHmac('sha256', new URL(address).pathname.slice(1)).update(`agent:${copy}`).digest('hex');
  assert.equal((await post(macs(address), { agent: 'a'.repeat(32), copy, proof, gone: true }, json)).status, 200);
  await pass(5);
  assert.deepEqual(kinds(calls), ['quiet']);
});

test('a short whole-house interruption does not turn into an agent outage as the KVM reconnects first', async (t) => {
  const { jump, due } = houses(t), calls = apple(t, () => new Response(null, { status: 200 }));
  const address = await register();
  await post(here(address));
  await report(address, '1', true);
  await jump(14.5);
  await post(here(address));
  await jump(0.5);
  await jump(0.4);
  await report(address, '1', true);
  await due();
  assert.deepEqual(kinds(calls), []);
});

test('from the KVM through a Mac to Apple: private readiness, scoped permission and intentional retirement', async (t) => {
  const { all, pass, due } = houses(t), calls = apple(t, () => new Response(null, { status: 200 }));
  const log = t.mock.method(console, 'log', () => {});
  const address = await register();
  await post(here(address));
  const key = execFileSync('python3', ['-B', '-c', `
import sys
from device import page
page.load = lambda *_: ["https://" + page.APP + "/" + sys.argv[1]]
print(page.houses("192.0.2.1")[0])
`, new URL(address).pathname.slice(1)], { encoding: 'utf8' }).trim();
  const [id, copy, proof] = key.split('.');
  assert.equal(macs(address), `https://push.example/here/${id}`);
  const body = { agent: 'a'.repeat(32), copy, ready: false };
  assert.equal((await post(macs(address), body, json)).status, 400, 'the check-in hash is not permission to enroll a copy');
  assert.equal((await post(macs(address), { ...body, proof, copy: 'f'.repeat(32) }, json)).status, 403);
  assert.equal((await post(macs(address), { ...body, proof, ready: 'true' }, json)).status, 400);
  const fetchFn = async (url, opts) => {
    assert.equal(new URL(url).pathname, `/here/${id}`);
    const r = await worker.fetch(new Request(macs(address), opts), env);
    assert.equal(r.status, 200);
    return r;
  };
  const check = async (ready) => {
    const data = { agent: 'ferry', ready: true, paused: false, daemon_running: ready, message: 'private' };
    const run = () => ({ status: 0, stdout: JSON.stringify({ data }) });
    assert.equal((await stillHere([key], { fetchFn, report: agentReport('Ferry', { run }) })).watched, true);
  };
  await check(true);
  await pass(1);
  for (let i = 0; i < 15; i++) { await check(false); await pass(1); }
  assert.deepEqual(kinds(calls), ['unavailable']);
  await check(true);
  await due();
  assert.match(log.mock.calls[0].arguments[0], /^agent [0-9a-f]{8} copy [0-9a-f]{8} ready=true$/);
  assert.doesNotMatch(JSON.stringify([log.mock.calls.map((c) => c.arguments), [...all.values()][0].kept.get('agents'), calls.map((c) => c.body)]), /ferry|private|192\.0\.2\.1/i);
  await stillHere([key], { fetchFn, report: { agent: 'ferry', gone: true } });
  for (let i = 0; i < 18; i++) { await post(here(address)); await pass(1); }
  assert.deepEqual(kinds(calls), ['unavailable', 'available']);
});

test('only a recent sign-in refusal starts an agent notice, and a fallback clears it', async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response(null, { status: 200 }));
  const address = await register(), secret = new URL(address).pathname.slice(1), copy = '1'.repeat(32);
  const key = `${createHash('sha256').update(secret).digest('hex')}.${copy}.${createHmac('sha256', secret).update(`agent:${copy}`).digest('hex')}`;
  const fetchFn = (_, opts) => worker.fetch(new Request(macs(address), opts), env);
  const check = async (can_answer, cannot_answer) => {
    const data = { agent: 'ferry', ready: true, daemon_running: true, can_answer, cannot_answer };
    const run = () => ({ status: 0, stdout: JSON.stringify({ data }) });
    await stillHere([key], { fetchFn, report: agentReport('Ferry', { run }) });
  };
  await post(here(address));
  await check(true, null);
  for (let i = 0; i < 20; i++) {
    await check(false, { reason: 'sign_in', last_ms_ago: 300000 });
    await post(here(address));
    await pass(1);
  }
  assert.deepEqual(kinds(calls), []);
  for (let i = 0; i < 16; i++) {
    await check(false, { reason: 'sign_in', last_ms_ago: 1000 });
    await post(here(address));
    await pass(1);
  }
  assert.deepEqual(kinds(calls), ['unavailable']);
  await check(true, null);
  await due();
  assert.deepEqual(kinds(calls), ['unavailable', 'available']);
});

test('agent alerts retry, see recovery during delivery, and stop on a removed phone', async (t) => {
  const { all, pass, due } = houses(t);
  const address = await register();
  let status = 503;
  const calls = apple(t, async () => {
    if (status === 200) { status = 410; await report(address, '2', true); return new Response(); }
    return Response.json({}, { status });
  });

  await post(here(address));
  for (let i = 0; i < 15; i++) { await report(address, '1', false); await pass(1); }
  assert.deepEqual(kinds(calls), ['unavailable']);
  status = 200;
  await report(address, '1', false);
  await due();
  assert.equal(calls.length, 1);
  await pass(1);
  assert.deepEqual(kinds(calls), ['unavailable', 'unavailable', 'available']);
  assert.equal([...all.values()][0].kept.size, 0);
});

test('retiring the last answering copy starts the 15 minutes, not an immediate alert', async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response());
  const address = await register();
  await post(here(address));
  await report(address, '1', false);
  for (let i = 0; i < 20; i++) { await report(address, '2', true); await pass(1); }
  const copy = '2'.repeat(32);
  const proof = createHmac('sha256', new URL(address).pathname.slice(1)).update(`agent:${copy}`).digest('hex');
  await post(macs(address), { agent: 'a'.repeat(32), copy, proof, gone: true }, json);
  await due();
  for (let i = 0; i < 15; i++) {
    assert.equal(calls.length, 0);
    await report(address, '1', false);
    await pass(1);
  }
  assert.deepEqual(kinds(calls), ['unavailable']);
});

test('one answering copy suffices, including through a short update; another agent is independent', async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response(null, { status: 200 }));
  const address = await register();
  await post(here(address));
  await report(address, '1', true);
  for (let i = 0; i < 16; i++) {
    if (i >= 8) await report(address, '1', false);
    await report(address, '2', true);
    await pass(1);
  }
  for (let i = 0; i < 14; i++) {
    await report(address, '1', false);
    await report(address, '2', false);
    await pass(1);
  }
  await report(address, '2', true);
  await due();
  assert.deepEqual(kinds(calls), []);
  await report(address, '3', true, 'b');
  for (let i = 0; i < 20; i++) { await report(address, '2', true); await report(address, '3', false, 'b'); await pass(1); }
  assert.deepEqual(kinds(calls), ['unavailable'], 'a one-Mac agent went down');
  await report(address, '3', true, 'b');
  await due();
  assert.deepEqual(kinds(calls), ['unavailable', 'available']);
});

test("a Mac too busy to find out whether its agent can answer is no reason to tell the phone it can't", async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response());
  const address = await register();
  const minutes = async (n, one, two) => { for (let i = 0; i < n; i++) { await post(here(address)); await report(address, '1', one); await report(address, '2', two); await due(); await pass(1); } };
  await minutes(1, true, true);
  await minutes(60, null, null);
  await minutes(1, true, true);
  await minutes(20, null, false);
  assert.deepEqual(kinds(calls), [], 'one is down, the other cannot say');
  await minutes(3, false, false);
  await minutes(20, null, null);
  assert.deepEqual(kinds(calls), [], 'a few minutes down, then nobody can say');
  await minutes(1, true, true);
  await minutes(16, false, false);
  assert.deepEqual(kinds(calls), ['unavailable']);
  await minutes(5, null, null);
  assert.deepEqual(kinds(calls), ['unavailable'], 'nor does it say the agent is back');
  await minutes(3, true, null);
  assert.deepEqual(kinds(calls), ['unavailable', 'available']);
  await minutes(5, null, true);
  await pass(1);
  for (let i = 0; i < 20; i++) { await post(here(address)); await pass(1); }
  assert.deepEqual(kinds(calls).slice(2), [], 'nor do Macs that then stop checking in');
});

test('a Mac that has never found the agent does not enroll it by asking in vain', async (t) => {
  const { all, pass } = houses(t), calls = apple(t, () => new Response());
  const address = await register();
  await post(here(address));
  assert.equal((await (await report(address, '1', null)).json()).watched, false);
  assert.equal([...all.values()][0].kept.get('agents'), undefined);
  for (let i = 0; i < 20; i++) { await post(here(address)); await pass(1); }
  assert.deepEqual(kinds(calls), []);
});

test('during the trial a notice about an agent is written down for the Macs, and the house notices still go', async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response());
  t.mock.method(console, 'log', () => {});
  env.AGENT_NOTICES = 'off';
  t.after(() => { env.AGENT_NOTICES = 'on'; });
  const address = await register(), start = Date.now();
  await post(here(address));
  for (let i = 0; i < 20; i++) { await post(here(address)); await report(address, '1', false); await pass(1); }
  await report(address, '1', true);
  await due();
  const { held } = await (await report(address, '1', true)).json();
  assert.deepEqual(held.map((h) => [h.kind, (h.at - start) / 60000]), [['unavailable', 15], ['available', 20]]);
  assert.deepEqual(kinds(calls), [], 'a return is not sent for an outage the phone never heard of, either');
  await pass(16);
  assert.deepEqual(kinds(calls), ['quiet']);
});

test('turning agent notices on during an outage tells the phone of it, and off still tells it of the return', async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response());
  t.mock.method(console, 'log', () => {});
  t.after(() => { env.AGENT_NOTICES = 'on'; });
  const address = await register();
  const down = async (n) => { for (let i = 0; i < n; i++) { await post(here(address)); await report(address, '1', false); await due(); await pass(1); } };
  env.AGENT_NOTICES = 'off';
  await down(20);
  assert.deepEqual(kinds(calls), []);
  env.AGENT_NOTICES = 'on';
  await down(5);
  assert.deepEqual(kinds(calls), ['unavailable']);
  env.AGENT_NOTICES = 'off';
  await report(address, '1', true);
  await due();
  assert.deepEqual(kinds(calls), ['unavailable', 'available']);
});

test("minutes in which nobody could tell don't count as the agent being down", async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response());
  const address = await register();
  const minutes = async (n, one, two) => { for (let i = 0; i < n; i++) { await post(here(address)); await report(address, '1', one); if (two !== undefined) await report(address, '2', two); await due(); await pass(1); } };
  await minutes(1, true);
  await minutes(1, false);
  await minutes(20, null);
  await minutes(1, false);
  await minutes(1, true);
  assert.deepEqual(kinds(calls), [], 'two failed checks');
  await minutes(30, false, null);
  assert.deepEqual(kinds(calls), [], 'a second Mac that has only ever said it cannot tell');
  await minutes(1, true, true);
  for (let i = 0; i < 16; i++) { await minutes(1, false, false); await minutes(1, null, null); }
  await minutes(1, false, false);
  assert.deepEqual(kinds(calls), ['unavailable'], 'down, though every other check cannot tell');
});

test('whole-house loss sends only the house notice, even when its KVM returns before the Macs', async (t) => {
  const { pass, due } = houses(t), calls = apple(t, () => new Response(null, { status: 200 }));
  const address = await register();
  await post(here(address));
  await report(address, '1', true);
  await report(address, '2', true);
  await pass(14);
  assert.deepEqual(kinds(calls), []);
  await pass(20);
  assert.deepEqual(kinds(calls), ['quiet']);
  await post(here(address));
  await due();
  await pass(1);
  await report(address, '1', true);
  await due();
  assert.deepEqual(kinds(calls), ['quiet', 'back']);
});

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
