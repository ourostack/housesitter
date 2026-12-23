// The KVM's keys in the agent vault: a controller Mac backs them up, and a Mac with none restores them, against a pretend
// vault, Keychain and KVM in a temporary home.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup, findKeys, itemName, realVault, restore, toLogin, watchKeyPath } from '../src/kvm-vault.mjs';
import { knownHostsPath, sshKeyPath } from '../src/sitter.mjs';

const PW = 'Kvm-admin-pw_9';
const REF = 'keychain:housesitter/mini-kvm-admin';
const ENTRY = { kvm: { endpoints: [{ label: 'LAN', url: 'https://10.0.0.2' }], tls_sha256: 'AB:CD', user: 'admin', admin_password: REF, ssh_key: '~/.ssh/x', _why: 'a note' }, notify: { email: 'someone@example.com' }, user_names: ['A Person'], outbox: { gist: 'g', inbox: 'i', token: 'keychain:housesitter/mini-outbox-token' }, controllers: ['mini'] };
const FILES = { root: 'ROOT PRIVATE\n', rootPub: 'ecdsa-sha2-nistp256 AAAAroot\n', watch: 'WATCH PRIVATE\n', watchPub: 'ecdsa-sha2-nistp256 AAAAwatch\n', hosts: '10.0.0.2 ecdsa-sha2-nistp256 AAAApinned\n' };

const mode = (f) => fs.statSync(f).mode & 0o777;
const keychain = (items = {}) => ({ items, get: (r) => items[r] ?? null, has: (r) => items[r] != null, look: (r) => items[r] != null, set: (r, v) => { items[r] = v; } });
const fakeVault = (vaults) => ({ vaults, agents: () => Object.keys(vaults), shared: () => null, read: (a, i) => vaults[a][i] ?? null, write: (a, i, v) => { vaults[a][i] = v; return v; } });
function mac({ keys = true, watch = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-kv-'));
  fs.mkdirSync(path.join(home, '.ssh'));
  const put = (f, t) => fs.writeFileSync(f, t, { mode: 0o600 });
  if (keys) { put(sshKeyPath('mini', home), FILES.root); put(`${sshKeyPath('mini', home)}.pub`, FILES.rootPub); put(knownHostsPath('mini', home), FILES.hosts); }
  if (keys && watch) { put(watchKeyPath('mini', home), FILES.watch); put(`${watchKeyPath('mini', home)}.pub`, FILES.watchPub); }
  return home;
}
const gets = async () => ({ status: 0, stdout: '', stderr: '' });
const stored = async (vault = fakeVault({ slugger: {} })) => { await backup({ name: 'mini', entry: ENTRY, vault, store: keychain({ [REF]: PW }), kvm: gets, login: async () => null, home: mac() }); return vault; };
const bare = (home, vault, over = {}) => {
  const cfg = over.cfg || { macs: {} };
  const store = over.store || keychain();
  return { cfg, store, run: () => restore({ name: 'mini', cfg, save: (fn) => fn(cfg.macs.mini ??= {}), store, vault, home, here: 'laptop' }) };
};

test('a Mac with no keys gets them all from the vault, usable by ssh, and is one of the controllers', async () => {
  const vault = await stored();
  const home = mac({ keys: false });
  const b = bare(home, vault);
  const r = await b.run();
  assert.deepEqual(r.restored, ['root key', 'pinned host key', 'admin password', 'config entry', 'watch key']);
  assert.equal(fs.readFileSync(sshKeyPath('mini', home), 'utf8'), FILES.root);
  assert.equal(mode(sshKeyPath('mini', home)), 0o600);
  assert.equal(mode(watchKeyPath('mini', home)), 0o600);
  assert.equal(fs.readFileSync(knownHostsPath('mini', home), 'utf8'), FILES.hosts);
  assert.equal(b.store.items[REF], PW);
  assert.equal(b.cfg.macs.mini.kvm.endpoints[0].url, 'https://10.0.0.2');
  assert.deepEqual(b.cfg.macs.mini.controllers, ['mini', 'laptop']);
  assert.ok(!JSON.stringify(r).includes(PW) && !JSON.stringify(r).includes('PRIVATE'), 'what it says never holds a value');
  assert.deepEqual(await b.run(), { restored: [], why: null }, 'a second run finds nothing missing');
});

test('restore puts back only what is missing, and never replaces a key, password or address that is here', async () => {
  const vault = await stored();
  const home = mac({ watch: false });
  fs.writeFileSync(sshKeyPath('mini', home), 'MY OWN KEY\n');
  const b = bare(home, vault, { cfg: { macs: { mini: { kvm: { endpoints: [{ url: 'https://10.9.9.9' }] } } } } });
  const r = await b.run();
  assert.ok(r.restored.includes('admin password') && !r.restored.includes('root key') && !r.restored.includes('pinned host key'));
  assert.equal(fs.readFileSync(sshKeyPath('mini', home), 'utf8'), 'MY OWN KEY\n');
  assert.equal(b.cfg.macs.mini.kvm.endpoints[0].url, 'https://10.9.9.9');
});

test('the shared login comes before the agent\'s own vault, which is used when the shared one cannot be read', async () => {
  const vault = await stored();
  const own = vault.vaults.slugger[itemName('mini')];
  const shared = JSON.parse(own); shared.secretFields.root_key = 'SHARED PRIVATE\n';
  const first = mac({ keys: false });
  assert.equal((await bare(first, { ...vault, shared: () => JSON.stringify(shared) }).run()).from, 'the logins shared with slugger');
  assert.equal(fs.readFileSync(sshKeyPath('mini', first), 'utf8'), 'SHARED PRIVATE\n');
  assert.equal((await bare(mac({ keys: false }), { ...vault, shared: () => { throw new Error('not set up'); } }).run()).from, "slugger's vault");
  // `ouro vault share` puts the agent's name in front of its copy, which can be older than the vault: it is read last.
  const copy = { shared: (a, i) => (i === `${a}/${itemName('mini')}` ? own.replace('ROOT PRIVATE', 'OLDER PRIVATE') : null) };
  assert.equal((await bare(mac({ keys: false }), { ...vault, ...copy }).run()).from, "slugger's vault");
  assert.equal((await bare(mac({ keys: false }), { ...fakeVault({ slugger: {} }), ...copy }).run()).from, 'the logins shared with slugger');
});

test('a Keychain that refuses the password still leaves the keys restored, and says so without the password', async () => {
  const home = mac({ keys: false });
  const b = bare(home, await stored(), { store: { ...keychain(), set: () => { throw new Error('keychain: returned -25308'); } } });
  const r = await b.run();
  assert.deepEqual(r.restored, ['root key', 'pinned host key', 'config entry', 'watch key']);
  assert.match(r.why, /admin password needs the desktop session.*-25308.*The keys are restored/);
  assert.ok(!r.why.includes(PW));
});

test('a Mac that lacks nothing, or is set to watch only, never opens the vault', async () => {
  const vault = { agents: () => { throw new Error('opened'); } };
  const none = { restored: [], why: null };
  assert.deepEqual(await bare(mac(), vault, { cfg: { macs: { mini: ENTRY } }, store: keychain({ [REF]: PW }) }).run(), none);
  assert.deepEqual(await bare(mac({ keys: false }), vault, { cfg: { macs: { mini: ENTRY } } }).run(), none);
});

test('a vault that cannot be opened, or has no usable item, changes nothing and says why; the next vault is tried', async () => {
  const home = mac({ keys: false });
  const vault = fakeVault({ broken: {}, half: { [itemName('mini')]: JSON.stringify({ secretFields: { root_key: 'x' } }) } });
  const read = vault.read;
  vault.read = (a, i) => { if (a === 'broken') throw new Error("broken's vault: locked"); return read(a, i); };
  const b = bare(home, vault);
  const r = await b.run();
  assert.deepEqual(r.restored, []);
  assert.match(r.why, /locked.*no usable ops\/housesitter\/mini-kvm in half's vault/);
  assert.ok(!fs.existsSync(sshKeyPath('mini', home)));
  assert.deepEqual(b.cfg, { macs: {} });
  vault.vaults.slugger = (await stored()).vaults.slugger;
  assert.equal((await b.run()).from, "slugger's vault");
});

test('a leftover .pub of a lost key is set aside, not overwritten', async () => {
  const home = mac({ keys: false });
  const pub = `${sshKeyPath('mini', home)}.pub`;
  fs.writeFileSync(pub, 'OLD PUB\n');
  await bare(home, await stored()).run();
  assert.equal(fs.readFileSync(pub, 'utf8'), FILES.rootPub);
  const old = fs.readdirSync(path.join(home, '.ssh')).find((f) => f.includes('.pub.old-'));
  assert.equal(fs.readFileSync(path.join(home, '.ssh', old), 'utf8'), 'OLD PUB\n');
});

test('the item holds what reaches the KVM and no person\'s details', async () => {
  const vault = await stored();
  const item = JSON.parse(vault.vaults.slugger[itemName('mini')]);
  assert.deepEqual(Object.keys(vault.vaults.slugger), ['ops/housesitter/mini-kvm']);
  assert.deepEqual(Object.keys(item.secretFields).sort(), ['admin_password', 'root_key', 'watch_key']);
  const entry = JSON.parse(item.publicFields.entry);
  assert.deepEqual(Object.keys(entry).sort(), ['controllers', 'kvm', 'outbox']);
  assert.deepEqual(Object.keys(entry.kvm).sort(), ['admin_password', 'endpoints', 'tls_sha256', 'user']);
});

test('a password or token written into the config itself is never copied into the entry', async () => {
  const vault = fakeVault({ slugger: {} });
  const entry = { ...ENTRY, kvm: { ...ENTRY.kvm, admin_password: 'env:KVM_PW' }, outbox: { gist: 'g', token: 'ghp_literal' } };
  await backup({ name: 'mini', entry, vault, store: keychain({ 'env:KVM_PW': PW }), kvm: gets, login: async () => null, home: mac() });
  const text = JSON.parse(vault.vaults.slugger[itemName('mini')]).publicFields.entry;
  assert.doesNotMatch(text, /ghp_literal|KVM_PW/);
});

test('backup refuses a root key that does not get in, a Mac that lacks something, and a choice between vaults', async () => {
  const vault = fakeVault({ slugger: {} });
  const base = { name: 'mini', entry: ENTRY, vault, store: keychain({ [REF]: PW }), kvm: gets, login: async () => null, home: mac() };
  await assert.rejects(backup({ ...base, kvm: async () => ({ status: 255, stderr: 'Permission denied (publickey)' }) }), /did not get into.*not stored/);
  await assert.rejects(backup({ ...base, login: async () => 'login refused (HTTP 403)' }), /password on this Mac did not log in.*nothing was stored/);
  await assert.rejects(backup({ ...base, store: keychain() }), /lacks keychain:housesitter\/mini-kvm-admin/);
  await assert.rejects(backup({ ...base, entry: { ...ENTRY, kvm: { ...ENTRY.kvm, tls_sha256: undefined } }, login: () => { throw new Error('sent'); } }), /lacks the KVM's certificate pin/);
  await assert.rejects(backup({ ...base, vault: fakeVault({ a: {}, b: {} }) }), /more than one agent.*--agent/);
  assert.equal((await backup({ ...base, dryRun: true })).replaces, false);
  assert.deepEqual(vault.vaults, { slugger: {} }, 'nothing was stored');
});

test('backup keeps a stored watch key this Mac lacks, and fails when the vault does not give the item back', async () => {
  const vault = await stored();
  const args = { name: 'mini', entry: ENTRY, vault, store: keychain({ [REF]: PW }), kvm: gets, login: async () => null, home: mac({ watch: false }) };
  assert.ok((await backup(args)).kept.includes('watch key'));
  assert.equal(JSON.parse(vault.vaults.slugger[itemName('mini')]).secretFields.watch_key, FILES.watch);
  await assert.rejects(backup({ ...args, vault: { ...vault, write: () => 'something else' } }), /did not give back/);
});

test('a controller that also has a watch key gets a lost root key back, and a default password reference is written down', async () => {
  const entry = { ...ENTRY, kvm: { ...ENTRY.kvm, admin_password: undefined }, controllers: ['mini', 'Laptop'] };
  const vault = await stored();
  const item = JSON.parse(vault.vaults.slugger[itemName('mini')]);
  const kept = JSON.parse(item.publicFields.entry); delete kept.kvm.admin_password; item.publicFields.entry = JSON.stringify(kept);
  vault.vaults.slugger[itemName('mini')] = JSON.stringify(item);
  const b = bare(mac({ keys: false }), vault, { cfg: { macs: { mini: entry } } });
  assert.ok((await b.run()).restored.includes('root key'));
  assert.equal(b.cfg.macs.mini.kvm.admin_password, REF);
});

test('backup says when the shared login, which is read first, holds other keys', async () => {
  const vault = await stored();
  const old = vault.vaults.slugger[itemName('mini')];
  const args = { name: 'mini', entry: ENTRY, store: keychain({ [REF]: PW }), kvm: gets, login: async () => null, home: mac() };
  assert.equal((await backup({ ...args, vault: { ...vault, shared: () => old } })).shared_differs, undefined);
  assert.equal((await backup({ ...args, vault: { ...vault, shared: () => old.replace('ROOT PRIVATE', 'OLD PRIVATE') } })).shared_differs, true);
});

test('the vault reader: only agents with a vault count, values travel on stdin, and an error never shows what the child printed', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-kvr-'));
  const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true }); fs.writeFileSync(path.join(home, f), t); };
  put('AgentBundles/slugger.ouro/agent.json', JSON.stringify({ vault: { email: 's@ouro.bot' } }));
  put('AgentBundles/empty.ouro/agent.json', '{}');
  assert.deepEqual(realVault({ home }).agents(), [], 'no Ouro CLI, no vault');
  // A pretend Ouro CLI whose store is a file, run through the real child process.
  put('.ouro-cli/CurrentVersion/node_modules/@ouro.bot/cli/dist/repertoire/credential-access.js', `
    const fs = require('fs'), f = ${JSON.stringify(path.join(home, 'store.json'))};
    const all = () => { try { return JSON.parse(fs.readFileSync(f)); } catch { return {}; } };
    exports.getCredentialStore = () => ({ store: async (i, d) => fs.writeFileSync(f, JSON.stringify({ ...all(), [i]: d.password })), get: async (i) => all()[i] ? {} : null, getRawSecret: async (i) => all()[i] });`);
  let v = realVault({ home });
  assert.deepEqual(v.agents(), ['slugger']);
  assert.equal(await v.read('slugger', 'ops/x'), null);
  v = realVault({ home });
  assert.equal(await v.write('slugger', 'ops/x', 'the value'), 'the value');
  assert.equal(await v.read('slugger', 'ops/x'), 'the value');
  assert.equal(await v.shared('slugger', 'ops/x'), null, 'an Ouro CLI with no shared logins has none');
  v = realVault({ home });
  // The shared login: the password is the login's own, the keys are in its notes, and an agent with none set up just has none.
  const shared = path.join(home, '.ouro-cli/CurrentVersion/node_modules/@ouro.bot/cli/dist/repertoire/shared-logins.js');
  const item = JSON.stringify({ schemaVersion: 1, publicFields: { entry: JSON.stringify(ENTRY) }, secretFields: { root_key: FILES.root, admin_password: PW } });
  const login = toLogin(item);
  assert.deepEqual([login.username, login.password, login.uri], ['admin', PW, 'https://10.0.0.2']);
  assert.ok(!login.notes.includes(PW));
  fs.writeFileSync(shared, `exports.findSharedLogin = async (a, q) => q === 'ops/x' ? { login: ${JSON.stringify({ name: 'ops/x', ...login })} } : { candidates: [] };`);
  assert.deepEqual(JSON.parse(await v.shared('slugger', 'ops/x')), JSON.parse(item));
  assert.equal(await v.shared('slugger', 'ops/other'), null);
  fs.writeFileSync(shared, `exports.findSharedLogin = async () => ({ login: ${JSON.stringify({ name: 'slugger/ops/x', password: item })} });`);
  assert.deepEqual(JSON.parse(await realVault({ home }).shared('slugger', 'slugger/ops/x')), JSON.parse(item), 'a copy made by ouro vault share is all in the password');
  fs.writeFileSync(shared, "exports.findSharedLogin = async () => { throw new Error('sync timed out'); };");
  v = realVault({ home });
  await assert.rejects(v.shared('slugger', 'ops/x'), /slugger's shared logins: sync timed out/);
  const found = await findKeys('mini', v);
  assert.equal(found.failed, true, 'a place that could not be read may hold them');
  fs.writeFileSync(shared, "exports.findSharedLogin = async () => { throw Object.assign(new Error('no'), { name: 'SharedLoginsNotSetUpError' }); };");
  assert.equal((await findKeys('mini', realVault({ home }))).failed, false);
  fs.writeFileSync(shared, 'exports.findSharedLogin = () => new Promise(() => { setTimeout(() => {}, 60000); });');
  await assert.rejects(realVault({ home, ms: 300 }).shared('slugger', 'ops/x'), /took too long/);
  const seen = [];
  const loud = realVault({ home, run: async (a, o) => { seen.push(a.join(' ')); return { status: 1, stdout: `noise ${o.input}` }; } });
  await assert.rejects(loud.write('slugger', 'ops/x', 'the value'), (e) => /gave no answer \(exit 1\)/.test(e.message) && !e.message.includes('the value'));
  assert.ok(!seen[0].includes('the value'));
});
