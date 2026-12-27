// `controller add` against a pretend second Mac and KVM: the second Mac ends up able to administer the KVM with its own
// key, and the admin password only ever travels on stdin.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adopt, pushPeerTrust } from '../src/adopt.mjs';
import { loadKey } from '../src/peer-sign.mjs';
import { onHost, receive, steps } from '../src/controller.mjs';
import { adminFacts } from '../src/doctor.mjs';
import { knownHostsPath, sshKeyPath } from '../src/sitter.mjs';

const PW = 'Kvm-admin-pw_9';
const REF = 'keychain:housesitter/mini-kvm-admin';
const PIN = 'kvm.tail.ts.net ecdsa-sha2-nistp256 AAAApinned';
const ENTRY = { kvm: { endpoints: [{ label: 'tailnet', url: 'https://kvm.tail.ts.net' }], tls_sha256: 'AB:CD', user: 'admin', admin_password: REF, ssh_key: '~/.ssh/mini-only' }, mac_password: 'keychain:housesitter/mini-mac-password', controllers: ['mini'] };

// The other Mac ("laptop") runs housesitter for real in-process (receive, secret, doctor's admin facts) in its own home.
function world({ hostEntry, reachable = true, peer = async () => ({ ok: true, kid: 'mac-laptop', keys: ['mac-laptop', 'mac-mini'] }) } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ctl-'));
  const host = { cfg: { macs: hostEntry ? { mini: structuredClone(hostEntry) } : {} }, vault: {}, home, calls: [] };
  const kvm = { keys: new Set(['ecdsa-sha2-nistp256 AAAAmini housesitter mini']), calls: [] };
  const here = { entry: structuredClone(ENTRY), vault: { [REF]: PW } };
  const args = (cmd) => [...cmd.slice(cmd.indexOf('housesitter ') + 12).matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) => m[1].replace(/'\\''/g, "'"));
  const hostSsh = async (cmd, input = '') => {
    host.calls.push({ cmd, input });
    if (!reachable) return { status: 255, stdout: '', stderr: 'ssh: connect to host laptop port 22: Operation timed out' };
    const a = args(cmd);
    if (a[0] === 'controller') {
      const r = receive({ name: a[2], ...JSON.parse(input || '{}'), dryRun: a.includes('--dry-run'), cfg: host.cfg, save: (fn) => fn(host.cfg.macs[a[2]] ??= {}), home, here: 'laptop', keygen: (k, n) => { fs.writeFileSync(k, 'PRIVATE KEY laptop'); fs.writeFileSync(`${k}.pub`, `ecdsa-sha2-nistp256 AAAAlaptop housesitter ${n} on laptop\n`); } });
      // The bin's half: the other Mac seals its own signing key over its own root SSH.
      if (JSON.parse(input || '{}').peerKey && peer) r.peer = await peer(home);
      return { status: 0, stdout: `${JSON.stringify(r)}\n`, stderr: '' };
    }
    if (a[0] === 'secret') { const ref = host.cfg.macs[a[1]].kvm.admin_password; host.vault[ref] = input; return { status: 0, stdout: `stored at ${ref}\n`, stderr: '' }; }
    if (a[0] === 'doctor') {
      const key = sshKeyPath(a[1], home);
      const admin = adminFacts({ name: a[1], mac: host.cfg.macs[a[1]], shell: fs.existsSync(key) && kvm.keys.has(fs.readFileSync(`${key}.pub`, 'utf8').trim()), has: (r) => host.vault[r] != null, exists: (f) => fs.existsSync(f), here: 'laptop', keyPath: key });
      return { status: 0, stdout: `${JSON.stringify({ name: a[1], admin })}\n`, stderr: '' };
    }
    return { status: 2, stdout: '', stderr: `housesitter: unknown command ${a[0]}` };
  };
  const kvmSsh = async (cmd, input = '') => {
    kvm.calls.push({ cmd, input });
    if (cmd !== 'true') kvm.keys.add(input.trim());
    return { status: 0, stdout: '', stderr: '' };
  };
  const lines = [];
  const run = (dryRun = false) => adopt({
    name: 'mini', host: 'laptop', mac: { name: 'mini', ...here.entry }, entry: here.entry, dryRun, say: (t) => lines.push(t),
    deps: { store: { get: (r) => here.vault[r] ?? null }, here: 'mini', knownHosts: `${PIN}\n`, saveMac: (fn) => fn(here.entry), kvm: kvmSsh, host: hostSsh },
  }, steps());
  return { host, kvm, here, run, lines, home };
}

test('controller add: the other Mac gets the entry, the pinned host key, the password and its own root key, and both list each other', async () => {
  const w = world();
  const results = await w.run();
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
  assert.deepEqual(results.map((r) => r.id), ['here', 'receive', 'password', 'root-key', 'check', 'peer-key', 'controllers']);
  assert.equal(w.host.vault[REF], PW, 'the password is in the other Mac\'s Keychain');
  assert.deepEqual(w.host.cfg.macs.mini.kvm.endpoints, ENTRY.kvm.endpoints);
  assert.equal(w.host.cfg.macs.mini.kvm.tls_sha256, 'AB:CD');
  assert.equal(w.host.cfg.macs.mini.kvm.ssh_key, undefined, 'a key path on the first Mac means nothing on the other');
  assert.equal(fs.readFileSync(knownHostsPath('mini', w.home), 'utf8'), `${PIN}\n`);
  assert.ok(w.kvm.keys.has('ecdsa-sha2-nistp256 AAAAlaptop housesitter mini on laptop'), 'the other Mac\'s own public key is on the KVM');
  assert.match(results.find((r) => r.id === 'peer-key').detail, /key mac-laptop sealed; the KVM now trusts mac-laptop, mac-mini/);
  assert.deepEqual(w.here.entry.controllers, ['mini', 'laptop']);
  assert.deepEqual(w.host.cfg.macs.mini.controllers, ['mini', 'laptop']);
  assert.match(results.at(-1).detail, /mini, laptop; laptop's root key and admin password were checked above/);
  // The password goes only on the secret command's stdin; no private key ever leaves either Mac.
  for (const c of [...w.host.calls, ...w.kvm.calls]) {
    assert.ok(!c.cmd.includes(PW), `password in a command line: ${c.cmd}`);
    assert.ok(!c.input.includes('PRIVATE'), 'a private key was sent');
    if (c.input.includes(PW)) assert.deepEqual(c.cmd, onHost(['secret', 'mini', 'kvm-admin']));
  }
  assert.ok(!w.lines.join('\n').includes(PW), 'the password is never printed');
  // Again: nothing new to fill, the key is kept, the lists stay as they are.
  const again = await w.run();
  assert.ok(again.every((r) => r.ok));
  assert.match(again.find((r) => r.id === 'receive').detail, /entry already complete; pinned host key already there; its own root key already there/);
  assert.deepEqual(w.host.cfg.macs.mini.controllers, ['mini', 'laptop']);
});

test('controller add --dry-run reaches the other Mac and changes nothing, and sends no password', async () => {
  const w = world();
  const results = await w.run(true);
  assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  assert.match(results.find((r) => r.id === 'receive').detail, /laptop: entry would fill in \(mac_password, kvm\.endpoints, kvm\.tls_sha256, kvm\.user, kvm\.admin_password\); would add 1 pinned host key line; would make its own root key/);
  assert.deepEqual(w.host.cfg.macs, {});
  assert.deepEqual(w.host.vault, {});
  assert.ok(!fs.existsSync(sshKeyPath('mini', w.home)));
  assert.equal(w.kvm.keys.size, 1);
  assert.ok(!w.host.calls.some((c) => c.input.includes(PW)));
  assert.deepEqual(w.here.entry.controllers, ['mini']);
});

test('controller add keeps what the other Mac already has, and says clearly when it cannot be reached', async () => {
  const w = world({ hostEntry: { outbox: { gist: 'g1' }, kvm: { endpoints: [{ url: 'https://own' }] } } });
  const results = await w.run();
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
  assert.deepEqual(w.host.cfg.macs.mini.kvm.endpoints, [{ url: 'https://own' }], 'never overwritten');
  assert.equal(w.host.cfg.macs.mini.outbox.gist, 'g1');
  assert.equal(w.host.cfg.macs.mini.kvm.tls_sha256, 'AB:CD', 'what it lacked is filled in');

  const off = world({ reachable: false });
  const r = await off.run();
  assert.deepEqual(r.map((s) => s.id), ['here', 'receive']);
  assert.match(r[1].detail, /could not reach laptop over SSH \(ssh: connect to host laptop port 22: Operation timed out\)/);
  assert.equal(off.kvm.keys.size, 1);

  const none = world();
  delete none.here.vault[REF];
  const n = await none.run();
  assert.equal(n.length, 1);
  assert.match(n[0].detail, /this Mac has no admin password for mini's KVM/);
  assert.equal(none.host.calls.length, 0);
});

test('controller add: what the other Mac says on failure is its message, with the next step', async () => {
  const w = world();
  const run = (fail) => adopt({ name: 'mini', host: 'laptop', mac: { name: 'mini', ...w.here.entry }, entry: w.here.entry, say: () => {},
    deps: { store: { get: () => PW }, here: 'mini', knownHosts: PIN, saveMac: () => {}, kvm: async () => ({ status: 0, stdout: '', stderr: '' }), host: async () => fail } }, steps());
  const old = await run({ status: 2, stdout: '{"ok":false,"code":"unknown-command","message":"housesitter: unknown command controller"}\n', stderr: '' });
  assert.match(old[1].detail, /failed: housesitter: unknown command controller\. laptop's housesitter is older than this one: update it there \(housesitter deploy housesitter\)/);
  const gone = await run({ status: 127, stdout: '', stderr: 'zsh: command not found: housesitter' });
  assert.match(gone[1].detail, /housesitter is not installed on laptop/);
  const file = receive({ name: 'mini', entry: { kvm: { admin_password: 'file:/x', endpoints: [{ url: 'https://k' }] } }, dryRun: true, cfg: { macs: {} }, home: w.home, here: 'laptop', keygen: () => {} });
  assert.deepEqual(file.filled, ['kvm.endpoints'], 'a non-Keychain password reference is not copied: secret stores into the Keychain');
});

test('controller add --receive, run as the other Mac runs it: stdin in, JSON out, its own key made there', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-recv-'));
  const bin = new URL('../bin/housesitter.mjs', import.meta.url).pathname;
  const env = { ...process.env, HOME: home, HOUSESITTER_CONFIG: path.join(home, 'config.json') };
  const r = spawnSync(process.execPath, [bin, 'controller', 'add', 'mini', 'laptop', '--receive', '--json'], { encoding: 'utf8', env, input: JSON.stringify({ entry: ENTRY, knownHosts: PIN, home: '/elsewhere' }) });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(out.key, 'made');
  assert.match(out.pub, /^ecdsa-sha2-nistp256 /);
  assert.ok(fs.existsSync(path.join(home, '.ssh', 'housesitter-mini-ecdsa')), 'a stray "home" on stdin is ignored');
  assert.equal(JSON.parse(fs.readFileSync(env.HOUSESITTER_CONFIG, 'utf8')).macs.mini.kvm.tls_sha256, 'AB:CD');
});

test('controller add: the second Mac seals its own signing key, and leaves what the owner authorized alone (#1343)', async () => {
  const sent = [];
  const peer = async (home) => {
    const configFile = path.join(home, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify({ peer: { standing_auth: { by: 'Owner', ops: ['signin'] } } }));
    return pushPeerTrust({ configFile, deps: { ssh: async (cmd, input) => { sent.push({ cmd, ...JSON.parse(input) }); return { status: 0, stdout: `${JSON.stringify({ kid: 'mac-laptop', keys: ['mac-laptop', 'mac-mini'] })}\n`, stderr: '' }; } } }, { keyOnly: true });
  };
  const w = world({ peer });
  const results = await w.run();
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.filter((r) => !r.ok)));
  const { key } = loadKey(w.home);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].key, key);
  assert.ok(!('standing_auth' in sent[0]), 'only the key: the KVM keeps the authorization it has');
  assert.ok(!sent[0].cmd.includes(key), 'on stdin, never in a command line');
  assert.ok(!JSON.stringify([w.host.calls, w.kvm.calls, w.lines, results]).includes(key), 'the first Mac never sees it');
});

test('controller add says when the second Mac sealed no signing key, and still lists both Macs', async () => {
  for (const [peer, why] of [[null, /laptop's housesitter is older than this one and sealed no signing key: update it there/], [async () => ({ ok: false, detail: 'peer-trust failed: no such file' }), /laptop could not seal its signing key: peer-trust failed: no such file/]]) {
    const w = world({ peer });
    const results = await w.run();
    const step = results.find((r) => r.id === 'peer-key');
    assert.equal(step.ok, false);
    assert.match(step.detail, why);
    assert.deepEqual(w.here.entry.controllers, ['mini', 'laptop']);
  }
});

// The command itself, with only /usr/bin/ssh replaced: it must aim at the KVM's address from the config (#1343).
test('the commands that seal a signing key reach the KVM the config names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-seal-'));
  const config = path.join(dir, 'config.json'), log = path.join(dir, 'ssh.jsonl'), fake = path.join(dir, 'fake-ssh.mjs');
  const standing = { by: 'Owner', on: '2026-11-20', ops: ['signin'], quote: 'synthetic' };
  fs.writeFileSync(config, JSON.stringify({ peer: { standing_auth: standing }, macs: { mini: { kvm: { endpoints: [{ label: 'lan', url: 'https://192.0.2.7' }] } } } }));
  fs.writeFileSync(fake, `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawnSync;
cp.spawnSync = (cmd, args, o) => {
  if (cmd !== '/usr/bin/ssh') return real(cmd, args, o);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input: o.input }) + '\\n');
  return { status: 0, stdout: JSON.stringify({ kid: 'mac-laptop', keys: ['mac-laptop', 'mac-mini'] }) + '\\n', stderr: '' };
};
syncBuiltinESMExports();
`);
  const bin = new URL('../bin/housesitter.mjs', import.meta.url).pathname;
  const run = (args, input) => spawnSync(process.execPath, ['--import', fake, bin, ...args], { encoding: 'utf8', input, env: { ...process.env, HOME: dir, HOUSESITTER_CONFIG: config } });
  const added = run(['controller', 'add', 'mini', 'laptop', '--receive', '--json'], JSON.stringify({ peerKey: true }));
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(JSON.parse(added.stdout.trim().split('\n').at(-1)).peer, { ok: true, kid: 'mac-laptop', ops: [], keys: ['mac-laptop', 'mac-mini'] });
  const authorized = run(['peer', 'authorize', 'mini', '--by', 'Owner', '--ops', 'signin', '--why', 'a synthetic test', '--json']);
  assert.equal(authorized.status, 0, authorized.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.args.at(-2), 'root@192.0.2.7');
    assert.match(c.args.at(-1), /sitter\.py peer-trust add$/);
  }
  const [first, second] = calls.map((c) => JSON.parse(c.input));
  assert.equal(first.key, loadKey(dir).key);
  assert.ok(!('standing_auth' in first), 'adding a controller never changes what the owner authorized');
  assert.deepEqual(second.standing_auth.ops, ['signin']);
});
