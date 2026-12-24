import './setup.mjs';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import worker from '../push/worker.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const env = { SEAL: 'some long random text', APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_KEY_P8: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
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
