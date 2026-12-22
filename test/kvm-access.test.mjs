// Who can get into the KVM: each way is tried, and only getting in counts.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { connect } from '../src/kvmd.mjs';
import { here, kvmAccess, there, tryLogin } from '../src/kvm-access.mjs';

const MAC = { controllers: ['laptop', 'mini'], kvm: { endpoints: [{ url: 'https://10.0.0.2' }], user: 'admin', tls_sha256: 'AB' } };
const FACTS = { here: 'laptop', password: true, rootKey: true };
const OK = { status: 0, stderr: '' };
const DENIED = { status: 255, stderr: 'root@10.0.0.2: Permission denied (publickey).' };
const DOWN = { status: 255, stderr: 'ssh: connect to host 10.0.0.2 port 22: Operation timed out' };
const KEYS = { keys: { publicFields: { known_hosts: '10.0.0.2 ecdsa AAAA\n', entry: JSON.stringify({ kvm: { endpoints: [{ url: 'https://10.8.0.9' }] } }) }, secretFields: { root_key: 'THE PRIVATE KEY\n', admin_password: 'Pw_1' } }, from: 'x' };
const answer = (o) => ({ status: 0, stdout: `noise\n${JSON.stringify(o)}\n`, stderr: '' });

test('this Mac: a refusal is ✗, no file is none, and a KVM that does not answer is unknown', () => {
  const at = (o) => { const { rootKey, password } = here({ facts: FACTS, shell: OK, ...o }); return [rootKey, password]; };
  assert.deepEqual(at({}), ['yes', 'yes']);
  assert.deepEqual(at({ shell: DENIED, kvmError: 'no KVM endpoint answered: LAN: HTTP 403' }), ['no', 'no']);
  assert.deepEqual(at({ shell: DOWN, kvmError: 'no KVM endpoint answered: LAN: connect ETIMEDOUT' }), ['unknown', 'unknown']);
  assert.deepEqual(at({ facts: { ...FACTS, rootKey: null, password: false } }), ['none', 'none']);
  assert.deepEqual(at({ facts: { ...FACTS, password: null } }), ['yes', 'unknown'], 'a Keychain this session cannot open is not a missing password');
  assert.match(here({ facts: { ...FACTS, password: null }, shell: OK }).why, /needs the desktop session/);
});

test('another controller answers for itself only; one that is down or too old is unknown, with why', async () => {
  const asked = [];
  const run = (r) => async (file, args) => { asked.push(args.at(-1)); return r; };
  assert.deepEqual(await there('mini', 'studio', { run: run(answer({ access: [{ where: 'studio.local', rootKey: 'yes', password: 'no', why: 'HTTP 403' }] })) }), { where: 'studio', self: 'studio.local', rootKey: 'yes', password: 'no', why: 'HTTP 403' });
  assert.match(asked[0], /'doctor' 'mini' '--json' '--local'/, '--local: it asks no one else, so two controllers never ask each other in circles');
  const down = await there('mini', 'studio', { run: run(DOWN) });
  assert.deepEqual([down.rootKey, down.password], ['unknown', 'unknown']);
  assert.match(down.why, /did not answer over SSH.*timed out/);
  assert.match((await there('mini', 'studio', { run: run({ status: 2, stdout: '', stderr: 'housesitter doctor: there is no --local' }) })).why, /could not answer/);
});

test('the vault\'s key is tried as stored, from a private file that is gone afterwards; this Mac is first and asked once', async () => {
  let file;
  const deps = {
    run: async () => answer({ access: [{ where: 'mini', rootKey: 'yes', password: 'yes' }] }),
    find: () => KEYS,
    ssh: async (address, key, _hosts, alias) => { file = key; assert.equal(alias, '10.8.0.9', 'the host key is looked up under the address it was stored with'); assert.equal(address, '10.0.0.2'); assert.equal(fs.readFileSync(key, 'utf8'), 'THE PRIVATE KEY\n'); assert.equal(fs.statSync(key).mode & 0o777, 0o600); return DENIED; },
    login: async (k) => { assert.equal(k.password, 'Pw_1'); return null; },
  };
  const mine = here({ facts: FACTS, shell: OK });
  const got = await kvmAccess({ name: 'mini', mac: MAC, mine, deps });
  assert.deepEqual(got.map((h) => [h.where, h.rootKey, h.password]), [['laptop', 'yes', 'yes'], ['mini', 'yes', 'yes'], ['vault', 'no', 'yes']]);
  assert.ok(!fs.existsSync(file));
  assert.doesNotMatch(JSON.stringify(got), /Pw_1|PRIVATE/);
  assert.deepEqual(await kvmAccess({ name: 'mini', mac: MAC, mine, local: true, deps: { run: () => { throw new Error('asked'); }, find: () => { throw new Error('opened'); } } }), [mine]);
  const locked = await kvmAccess({ name: 'mini', mac: MAC, mine, deps: { ...deps, find: () => { throw new Error('vault is locked'); } } });
  assert.deepEqual([locked[2].rootKey, locked[2].why], ['unknown', 'vault is locked']);
  assert.equal((await kvmAccess({ name: 'mini', mac: MAC, mine, deps: { ...deps, find: () => ({ why: 'no item' }) } }))[2].rootKey, 'none');
});

test('a vault that could not be read is unknown; one Mac under two names counts once; no pin, no password sent', async () => {
  const mine = here({ facts: FACTS, shell: OK });
  const deps = { run: async () => answer({ access: [{ where: 'Laptop.local', rootKey: 'yes', password: 'yes' }] }), find: async () => ({ why: 'sync timed out', failed: true }) };
  const got = await kvmAccess({ name: 'mini', mac: { ...MAC, controllers: ['alias'] }, mine, deps });
  assert.deepEqual(got.map((h) => [h.where, h.rootKey]), [['laptop', 'yes'], ['vault', 'unknown']]);
  const bare = { kvm: { endpoints: MAC.kvm.endpoints } };
  const v = (await kvmAccess({ name: 'mini', mac: bare, mine, deps: { find: async () => KEYS, ssh: async () => OK, login: () => { throw new Error('sent'); } } }))[1];
  assert.deepEqual([v.rootKey, v.password], ['yes', 'unknown']);
  assert.match(v.why, /no certificate pin/);
});

test('a password is tried itself, never answered by a login this process already has', async () => {
  const sent = [];
  const request = async ({ url, headers, body }) => {
    const pw = headers['X-KVMD-Passwd'] || new URLSearchParams(body || '').get('passwd');
    if (pw) sent.push(pw);
    if (url.endsWith('/login')) return { status: pw === 'right' ? 200 : 403, headers: pw === 'right' ? { 'set-cookie': ['auth_token=t'] } : {}, body: Buffer.from('{}') };
    return { status: headers.Cookie || pw === 'right' ? 200 : 403, headers: {}, body: Buffer.from('{"result":{}}') };
  };
  const at = { endpoints: MAC.kvm.endpoints, tls_sha256: 'AB', user: 'admin' };
  await connect({ endpoints: at.endpoints, pin: 'AB', user: 'admin', password: () => 'right', request });
  assert.match(await tryLogin({ ...at, password: 'wrong' }, { request }), /403/);
  assert.ok(sent.includes('wrong'));
  assert.equal(await tryLogin({ ...at, password: 'right' }, { request }), null);
});
