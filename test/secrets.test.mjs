// `housesitter secret <mac> <name> [--kvm]`: named secrets, from this Mac's Keychain to the KVM over SSH stdin, once.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeSecretDeps, sealOnKvm, secretTarget } from '../src/secrets.mjs';
import { pinnedSsh, sitterClient } from '../src/sitter.mjs';

const BIN = fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url));
const scratchRoot = process.env.TMPDIR; // the sandbox setup.mjs removes
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'secrets-'));
const cli = (args, input) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', input, env: { ...process.env, HOUSESITTER_CONFIG: path.join(scratch, 'config.json') } });
const onSitter = (a) => `python3 /etc/kvmd/user/housesitter/sitter.py ${a}`;

const primary = 'kvm.example.ts.net';
const lan = { url: 'https://192.168.1.50', fallback: true };
const timeout = { status: 255, stderr: `ssh: connect to host ${primary} port 22: Operation timed out\n` };
const value = 'dummy-input-for-stdin';
const paired = { status: 0, stdout: '{"ok":true,"result":{"name":"studio"}}' };
const stored = { status: 0, stdout: '{"stored":"mac","bound_to":"hardware"}' };

test('without an outbox the watch key reads recovery status over the marked LAN route, never replays actions', async () => {
  const key = path.join(scratch, 'watch');
  fs.writeFileSync(key, 'dummy');
  const mac = { name: 'studio', kvm: { endpoints: [{ url: `https://${primary}` }, lan], ssh_key: key } };
  const calls = [];
  const status = { name: mac.name, state: 'awaited', tailscaled: { state: 'stopped', last_start: { at: 5000, result: 'start failed' } } };
  let primaryReply = timeout;
  const run = (file, args) => {
    if (file === '/usr/bin/ssh-keygen') return { status: 0 };
    assert.ok(args.includes(key));
    calls.push(args);
    if (args.at(-2) === `root@${primary}`) return primaryReply;
    assert.equal(args.at(-2), 'root@192.168.1.50');
    assert.ok(args.includes(`HostKeyAlias=${primary}`));
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    return { status: 0, stdout: JSON.stringify({ ok: true, result: status }) };
  };
  const client = sitterClient(mac, { deps: { run, secrets: {} } });
  const reply = await client.status();
  assert.deepEqual(reply.status, status);
  assert.match(reply.via, /192\.168\.1\.50.*fallback/);
  assert.deepEqual(calls.map((args) => args.at(-1)), [onSitter('do status'), onSitter('do status')]);
  assert.equal((await client.op('revive')).ok, false);
  assert.equal(calls.length, 3);
  status.name = 'other';
  assert.equal((await client.status()).status, null, 'a status for another Mac proves nothing');
  primaryReply = { status: 255, stderr: 'Permission denied (publickey).' };
  calls.length = 0;
  const gh = { get: async () => ({ body: { files: { 'studio.sitter.json': { content: '{"name":"studio","state":"awaited"}' } } } }) };
  const outbox = sitterClient({ ...mac, outbox: { gist: 'fake' } }, { deps: { run, gh, secrets: {} } });
  assert.equal((await outbox.status()).via, 'outbox (GitHub)');
  assert.equal(calls.length, 1, 'an SSH refusal never selects the LAN');
  primaryReply = timeout;
  const away = sitterClient({ ...mac, location: 'away' }, { deps: { run, secrets: {} } });
  assert.equal((await away.status()).status, null);
  assert.equal(calls.length, 2, 'away has no LAN route');
});

function sealRoute({ probe, fallback = paired, answer = stored, endpoint = lan, location, pin = primary, which = 'mac-password' }) {
  const calls = [];
  const mac = { name: 'studio', location, kvm: { endpoints: [{ url: `https://${primary}` }, endpoint] } };
  const run = (file, args, options) => {
    if (file === '/usr/bin/ssh-keygen') return { status: args.includes(pin) ? 0 : 1, stdout: '', stderr: '' };
    assert.equal(file, '/usr/bin/ssh');
    assert.doesNotMatch(JSON.stringify(args), new RegExp(value));
    calls.push({ args, host: args.at(-2), cmd: args.at(-1), input: options.input });
    if (args.at(-1) === onSitter('do status')) return args.at(-2) === `root@${primary}` ? probe : fallback;
    return answer;
  };
  const ssh = pinnedSsh(mac, { home: '/fixture', run });
  return { calls, result: sealOnKvm({ name: mac.name, which, target: secretTarget(mac.name, which),
    store: { get: () => value }, ssh, onSitter }) };
}

test('a definite connection timeout selects only the marked LAN route with the same pinned SSH identity', async () => {
  const account = sealRoute({ which: 'apple-account', probe: timeout, answer: { status: 0, stdout: '{"stored":"apple-account","bound_to":"hardware"}' } });
  assert.equal((await account.result).stored, 'apple-account');
  assert.deepEqual(account.calls.map(({ input }) => input), ['', '', value]);
  assert.equal(account.calls.at(-1).cmd, onSitter('store-secret apple-account'));
  assert.equal(account.calls.at(-1).host, 'root@192.168.1.50');
  for (const pin of [primary, '192.168.1.50']) {
    const { result, calls } = sealRoute({ probe: timeout, pin });
    const receipt = await result;
    assert.equal(receipt.stored, 'mac');
    assert.doesNotMatch(JSON.stringify(receipt), new RegExp(value));
    assert.deepEqual(calls.map(({ host, input }) => [host, input]), [[`root@${primary}`, ''], ['root@192.168.1.50', ''], ['root@192.168.1.50', value]]);
    assert.equal(calls[2].cmd, onSitter("store-secret mac --for-mac 'studio'"));
    for (const { args } of calls) {
      for (const item of [`HostKeyAlias=${pin}`, 'StrictHostKeyChecking=yes', 'IdentitiesOnly=yes', 'IdentityAgent=none', 'ControlPath=none',
        'UserKnownHostsFile=/fixture/.ssh/housesitter-studio-known_hosts', '/fixture/.ssh/housesitter-studio-ecdsa']) assert.ok(args.includes(item), item);
    }
  }
});

test('primary success and any outcome after sending input never select a second route', async () => {
  for (const answer of [stored, timeout, { status: null, stderr: 'timed out' }, { status: 0, stdout: 'no receipt' },
    { status: 0, stdout: '{"stored":"some-other-name","bound_to":"hardware"}' }, { status: 1, stderr: value }]) {
    const { result, calls } = sealRoute({ probe: paired, answer });
    if (answer === stored) assert.equal((await result).stored, 'mac');
    else await assert.rejects(result, (e) => e.code === 'action-failed' && !e.message.includes(value));
    assert.deepEqual(calls.map(({ host }) => host), [`root@${primary}`, `root@${primary}`]);
    assert.equal(calls.filter((c) => c.input === value).length, 1);
  }
});

test('authentication, identity, ambiguous timeouts and unsafe endpoints never trigger fallback', async () => {
  const missing = sealRoute({ probe: timeout, pin: null });
  await assert.rejects(missing.result, { code: 'action-unavailable' });
  assert.deepEqual(missing.calls, []);
  for (const fallback of [{ status: 255, stderr: 'Host key verification failed.' }, { status: 0, stdout: 'not status' },
    { status: 0, stdout: '{"ok":true,"result":{"name":"other"}}' }, { status: 0, stdout: '{"ok":"false","result":{"name":"studio"}}' },
    { status: 0, stdout: '{"ok":false}' }]) {
    const { result, calls } = sealRoute({ probe: timeout, fallback });
    await assert.rejects(result, { code: 'action-failed' });
    assert.deepEqual(calls.map((c) => c.input), ['', '']);
  }
  for (const probe of [{ status: 255, stderr: 'Host key verification failed.' }, { status: 255, stderr: 'Permission denied (publickey).' },
    { status: 255, stderr: 'Connection timed out during banner exchange' }, { ...timeout, status: null }, { ...timeout, stdout: 'partial' },
    { ...timeout, stderr: `unexpected\n${timeout.stderr}` }, { ...timeout, stderr: timeout.stderr.replace(primary, 'elsewhere') }]) {
    const { result, calls } = sealRoute({ probe });
    await assert.rejects(result, { code: 'action-failed' });
    assert.deepEqual(calls.map((c) => c.input), ['']);
  }
  for (const opts of [{ location: 'away' }, { endpoint: { url: lan.url } }, { endpoint: { ...lan, fallback: 'true' } },
    ...['https://example.org', 'https://user@192.168.1.50', 'http://192.168.1.50', 'not a URL'].map((url) => ({ endpoint: { ...lan, url } }))]) {
    const { result, calls } = sealRoute({ ...opts, probe: timeout, answer: timeout });
    await assert.rejects(result, { code: 'action-failed' });
    assert.deepEqual(calls.map((c) => c.host), [`root@${primary}`]);
  }
});

test('names: the known kinds keep their Keychain items, any other well-formed name gets its own, the sitter\'s own names are refused', () => {
  assert.deepEqual(secretTarget('mini', 'kvm-admin'), { ref: 'keychain:housesitter/mini-kvm-admin', kvmName: 'kvmd', kind: 'kvm-admin' });
  assert.equal(secretTarget('mini', 'mac-password', { mac_password: 'keychain:x/y' }).ref, 'keychain:x/y');
  assert.deepEqual(secretTarget('mini', 'setup-password'), { ref: 'keychain:housesitter/mini-setup-password', kvmName: 'setup-password', kind: 'named' });
  for (const bad of ['Setup', 'setup_password', '1password', 'a'.repeat(33), '../mac', '']) assert.throws(() => secretTarget('mini', bad), (e) => e.code === 'input-invalid', bad);
  assert.throws(() => secretTarget('mini', 'mac'), /housesitter secret mini mac-password/);
  assert.throws(() => secretTarget('mini', 'plug'), /housesitter plug mini adopt/);
});

test('--kvm: the Keychain\'s copy goes on SSH stdin, never in the command line; a missing item fails with the exact fix', async () => {
  const value = 'synthetic-setup-value';
  const f = fakeSecretDeps({ 'keychain:housesitter/mini-setup-password': value });
  const cmds = [];
  const ssh = async (cmd, input) => { cmds.push(cmd); return f.ssh(cmd, input); };
  const r = await sealOnKvm({ name: 'mini', which: 'setup-password', target: secretTarget('mini', 'setup-password'), store: f.store, ssh, onSitter });
  assert.deepEqual(r, { stored: 'setup-password', bound_to: 'hardware' });
  assert.equal(f.sealed['setup-password'], value);
  assert.deepEqual(cmds, ['python3 /etc/kvmd/user/housesitter/sitter.py store-secret setup-password']);
  await assert.rejects(sealOnKvm({ name: 'mini', which: 'apple-account', target: secretTarget('mini', 'apple-account'), store: f.store, ssh, onSitter }),
    (e) => e.code === 'action-unavailable' && /no apple-account for mini in this Mac's Keychain \(keychain:housesitter\/.*\)\. Fix: housesitter secret mini apple-account --kvm/.test(e.message));
  await assert.rejects(sealOnKvm({ name: 'mini', which: 'setup-password', target: secretTarget('mini', 'setup-password'), store: f.store, ssh: async () => ({ status: 2, stdout: '', stderr: 'store-secret: refusing: empty, too long, or more than one line' }), onSitter }),
    (e) => e.code === 'action-failed' && /did not seal setup-password: store-secret: refusing/.test(e.message));
});

test('CLI rehearsal (--fake): stored and sealed with the value nowhere in the output; nothing in the Keychain is a refusal with the fix', () => {
  const ok = cli(['secret', 'mini', 'setup-password', '--kvm', '--fake'], 'synthetic-setup-value\n');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /REHEARSAL/);
  assert.match(ok.stdout, /stored at keychain:housesitter\/mini-setup-password/);
  assert.match(ok.stdout, /sealed on mini's KVM as setup-password/);
  assert.doesNotMatch(ok.stdout + ok.stderr, /synthetic-setup-value/);
  const missing = cli(['secret', 'mini', 'setup-password', '--kvm', '--fake'], '');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stdout + missing.stderr, /no setup-password for mini in this Mac's Keychain .*Fix: housesitter secret mini setup-password --kvm/);
  const bad = cli(['secret', 'mini', 'Setup_Password', '--fake'], 'x\n');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout + bad.stderr, /not a secret's name/);
});

test('another person\'s password has no place in this Mac\'s Keychain', () => {
  assert.deepEqual(secretTarget('mini', 'second-login'), { ref: null, kvmName: 'second-login', kind: 'kvm-only' });
});
