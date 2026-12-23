// The KVM's keys in the agent vault, so a Mac that has none, or lost them, can administer the KVM without another Mac.
//
// The keys are the root key, the watch key, the pinned host key, the admin password and how to reach the KVM. `doctor` and
// `revive` call restore() first: it puts back only what this Mac lacks, never over anything here. It looks for
// ops/housesitter/<mac>-kvm in three places, in order: the logins a person shares with this Mac's agent (a Bitwarden
// organization, which the agent only reads: the admin password is the login's, the rest is JSON in its notes), then the
// agent's own vault, where `housesitter controller backup <mac>` keeps them, then the copy `ouro vault share` made of that one,
// <agent>/ops/housesitter/<mac>-kvm. The copy is last because it is as old as the last share.
//
// Housesitter has no vault client of its own: the installed Ouro CLI's reader opens both with the unlock that agent already
// has on this Mac. It runs in a child process, and values cross only its stdin and stdout pipes: never argv, a log or a
// message.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hereName, publicHalf, receive } from './controller.mjs';
import { knownHostsPath, kvmHost, sshKeyPath } from './sitter.mjs';

export const itemName = (mac) => `ops/housesitter/${mac}-kvm`;
export const watchKeyPath = (mac, home = os.homedir()) => path.join(home, '.ssh', `housesitter-${mac}-watch-ecdsa`);
const passwordRef = (name, mac) => mac?.kvm?.admin_password || `keychain:housesitter/${name}-kvm-admin`;
// Only what reaches the KVM: no notification address, no person's details, and references to secrets, never their values.
const reach = ({ kvm = {}, outbox, location, controllers } = {}) => {
  const { ssh_key: _path, ...k } = Object.fromEntries(Object.entries(kvm).filter(([f]) => !f.startsWith('_')));
  if (!isRef(k.admin_password)) delete k.admin_password;
  const o = outbox && { ...outbox };
  if (o && !isRef(o.token)) delete o.token;
  return { kvm: k, ...(o ? { outbox: o } : {}), ...(location ? { location } : {}), ...(controllers ? { controllers } : {}) };
};
const isRef = (v) => String(v).startsWith('keychain:');
const fail = (code, message) => Object.assign(new Error(message), { code });

// ---------- the vault ----------

const READER = '.ouro-cli/CurrentVersion/node_modules/@ouro.bot/cli/dist/repertoire/credential-access.js';
const CHILD = `
const [reader, agent, item, how] = process.argv.slice(1);
const done = (o) => process.stdout.write(JSON.stringify(o), () => process.exit(0));
(async () => {
  if (how === 'shared') {
    const file = reader.replace('credential-access.js', 'shared-logins.js');
    if (!require('node:fs').existsSync(file)) return done({ missing: true }); // an Ouro CLI from before shared logins
    const { login } = await require(file).findSharedLogin(agent, item).catch((e) => { if (e.name === 'SharedLoginsNotSetUpError') return {}; throw e; });
    return done(login ? { value: JSON.stringify(login) } : { missing: true });
  }
  const store = require(reader).getCredentialStore(agent);
  if (how === 'write') await store.store(item, { password: require('node:fs').readFileSync(0, 'utf8') });
  else if (!(await store.get(item))) return done({ missing: true });
  done({ value: await store.getRawSecret(item, 'password') });
})().catch((e) => done({ error: String(e && e.message || e).split('\\n')[0].slice(0, 300) }));`;

// The vaults this Mac can open: the agents whose bundle here names one.
// Each item is read once per run, and a read that takes longer than `ms` is given up: status and doctor wait for it.
const child = (args, { input, ms }) => new Promise((res) => {
  const c = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'ignore'] });
  let stdout = '';
  const timer = setTimeout(() => c.kill('SIGKILL'), ms);
  c.stdout.on('data', (d) => { stdout += d; });
  c.on('error', () => { clearTimeout(timer); res({ status: 1, stdout }); });
  c.on('close', (status, signal) => { clearTimeout(timer); res({ status, signal, stdout }); });
  c.stdin.on('error', () => {});
  c.stdin.end(input);
});

export function realVault({ home = os.homedir(), run = child, only = null, ms = 20000 } = {}) {
  const reads = new Map();
  const once = (agent, item, how) => { const k = `${agent}|${item}|${how}`; if (!reads.has(k)) reads.set(k, call(agent, item, how)); return reads.get(k); };
  const reader = path.join(home, READER);
  const bundles = path.join(home, 'AgentBundles');
  const vaultOf = (a) => { try { return JSON.parse(fs.readFileSync(path.join(bundles, `${a}.ouro`, 'agent.json'), 'utf8')).vault?.email; } catch { return null; } };
  const call = async (agent, item, how, value) => {
    const r = await run(['-e', CHILD, reader, agent, item, how], { input: value ?? '', ms: how === 'write' ? 120000 : ms });
    let got = null;
    try { got = JSON.parse(r.stdout); } catch { /* no answer: said below, never with what the child printed */ }
    if (!got) throw new Error(`${agent}'s vault gave no answer (${r.signal ? 'it took too long' : `exit ${r.status}`})`);
    if (got.error) throw new Error(`${agent}'s ${how === 'shared' ? 'shared logins' : 'vault'}: ${got.error}`);
    return got.missing ? null : got.value;
  };
  return {
    agents() {
      if (!fs.existsSync(reader) || !fs.existsSync(bundles)) return [];
      return fs.readdirSync(bundles).filter((f) => f.endsWith('.ouro')).map((f) => f.slice(0, -5)).filter((a) => (!only || a === only) && vaultOf(a)).sort();
    },
    read: (agent, item) => once(agent, item, 'read'),
    shared: async (agent, item) => fromLogin(await once(agent, item, 'shared')),
    write: (agent, item, value) => call(agent, item, 'write', value),
  };
}

const parse = (raw) => { try { return JSON.parse(raw); } catch { return null; } };
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const usable = (p) => Boolean(p?.secretFields?.root_key && p.secretFields.admin_password && p.publicFields?.root_pub && p.publicFields?.known_hosts?.trim());

// The shared login and back: a person sees the KVM's address, user and password, and the keys in the notes.
export function toLogin(value) {
  const { secretFields: { admin_password: password, ...keys }, publicFields, ...rest } = JSON.parse(value);
  const { kvm = {} } = parse(publicFields.entry) || {};
  return { username: kvm.user || 'admin', password, uri: kvm.endpoints?.[0]?.url, notes: JSON.stringify({ ...rest, publicFields, secretFields: keys }) };
}
function fromLogin(raw) {
  const login = parse(raw);
  // `ouro vault share` puts the whole item where the password goes.
  if (parse(login?.password)?.secretFields) return login.password;
  const item = parse(login?.notes);
  return item?.secretFields && login.password ? JSON.stringify({ ...item, secretFields: { ...item.secretFields, admin_password: login.password } }) : null;
}

// ---------- backup ----------

// `kvm(cmd)` is root SSH with this Mac's key, and `login(password)` asks the KVM (null, or why not): a key or a password that
// does not get in is never stored over one that might. A watch key
// this Mac lacks is kept from the item already there.
export async function backup({ name, entry = {}, vault, store, kvm, login, home = os.homedir(), dryRun = false, now = () => new Date() }) {
  const agents = vault.agents();
  if (agents.length !== 1) throw fail('action-unavailable', agents.length ? `this Mac has more than one agent with a vault (${agents.join(', ')}). Name one: housesitter controller backup ${name} --agent <agent>` : 'no agent on this Mac has a vault it can open (~/AgentBundles/<agent>.ouro and the Ouro CLI)');
  const [agent] = agents;
  const key = sshKeyPath(name, home);
  const watch = watchKeyPath(name, home);
  const secretFields = { root_key: readText(key), admin_password: store.get(passwordRef(name, entry)) };
  const publicFields = { root_pub: fs.existsSync(key) ? `${publicHalf(key)}\n` : null, known_hosts: readText(knownHostsPath(name, home)), entry: JSON.stringify(reach(entry)) };
  const lacks = [!secretFields.root_key && key, !publicFields.known_hosts?.trim() && knownHostsPath(name, home), !secretFields.admin_password && passwordRef(name, entry), !kvmHost(entry) && 'the KVM\'s address in the config', !entry.kvm?.tls_sha256 && 'the KVM\'s certificate pin (kvm.tls_sha256) in the config'].filter(Boolean);
  if (lacks.length) throw fail('action-unavailable', `this Mac lacks ${lacks.join(', ')}. Run housesitter controller add ${name} <this Mac> on a Mac that administers the KVM, then try again`);
  const r = await kvm('true');
  if (r.status !== 0) throw fail('action-failed', `this Mac's root key did not get into ${name}'s KVM (${String(r.stderr).trim().slice(0, 160) || `exit ${r.status}`}), so it was not stored`);
  const refused = await login(secretFields.admin_password);
  if (refused) throw fail('action-failed', `the admin password on this Mac did not log in to ${name}'s KVM (${String(refused).slice(0, 160)}), so nothing was stored`);

  const item = itemName(name);
  const had = parse(await vault.read(agent, item));
  const watchKey = readText(watch) || had?.secretFields?.watch_key;
  if (watchKey) { secretFields.watch_key = watchKey; publicFields.watch_pub = readText(`${watch}.pub`) || had?.publicFields?.watch_pub || ''; }
  const kept = ['root key', 'pinned host key', 'admin password', 'config entry', ...(watchKey ? ['watch key'] : [])];
  if (dryRun) return { ok: true, dry_run: true, agent, item, replaces: Boolean(had), kept };
  const value = JSON.stringify({ schemaVersion: 1, updatedAt: now().toISOString(), publicFields, secretFields });
  if ((await vault.write(agent, item, value)) !== value) throw fail('action-failed', `${agent}'s vault did not give back what was stored in ${item}. Run it again before relying on it`);
  // The shared login is read before this copy, and only a person's Bitwarden can change it: say when it holds other keys.
  let shared = null;
  try { shared = parse(await vault.shared(agent, item)); } catch { /* it could not be read, so nothing is known of it */ }
  const differs = usable(shared) && (shared.secretFields.root_key.trim() !== secretFields.root_key.trim() || shared.secretFields.admin_password !== secretFields.admin_password);
  return { ok: true, agent, item, replaced: Boolean(had), kept, ...(differs ? { shared_differs: true } : {}) };
}

// ---------- restore ----------

// The first usable copy of the keys: { keys, from }, or { why, failed }. `failed`: a place could not be read, so there may be one.
export async function findKeys(name, vault) {
  const agents = vault.agents();
  if (!agents.length) return { why: 'no agent on this Mac has a vault it can open' };
  const why = [];
  let failed = false;
  const item = itemName(name);
  for (const [agent, how, at, from] of agents.flatMap((a) => [[a, 'shared', item, `the logins shared with ${a}`], [a, 'read', item, `${a}'s vault`], [a, 'shared', `${a}/${item}`, `the logins shared with ${a}`]])) {
    try {
      const keys = parse(await vault[how](agent, at));
      if (usable(keys)) return { keys, from };
      why.push(`no ${keys ? 'usable ' : ''}${at} in ${from}`);
    } catch (e) { failed = true; why.push(e.message); }
  }
  return { why: [...new Set(why)].join('; '), failed };
}

// Puts back what this Mac lacks to administer `name`'s KVM. Returns { restored: [...], from } or { restored: [], why };
// `why` is null when nothing was missing. A Mac set to watch only (kvm.ssh_key, and not a controller) stays that way.
export const watchOnly = (entry, here) => Boolean(entry.kvm?.ssh_key) && !(entry.controllers || []).some((c) => String(c).toLowerCase() === here.toLowerCase());
export async function restore({ name, cfg, save, store, vault, home = os.homedir(), here = hereName() }) {
  const entry = cfg.macs?.[name] || {};
  const missing = !fs.existsSync(sshKeyPath(name, home)) || !readText(knownHostsPath(name, home))?.trim() || !kvmHost(entry) || store.look(passwordRef(name, entry)) === false;
  if (!missing) return { restored: [], why: null };
  if (watchOnly(entry, here) && !fs.existsSync(sshKeyPath(name, home))) return { restored: [], why: null };
  const found = await findKeys(name, vault);
  if (!found.keys) return { restored: [], why: found.why };
  const { from, keys: { publicFields: pub, secretFields: sec } } = found;
  const put = (file, key, pubText) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, key, { mode: 0o600, flag: 'wx' });
    if (fs.existsSync(`${file}.pub`) && readText(`${file}.pub`) !== pubText) fs.renameSync(`${file}.pub`, `${file}.pub.old-${Date.now()}`); // of a key that is gone
    if (pubText) fs.writeFileSync(`${file}.pub`, pubText, { mode: 0o644 });
  };
  const kept = parse(pub.entry) || {};
  // This Mac now holds the key and the password, so it is one of the controllers.
  const r = receive({ name, entry: kept, knownHosts: pub.known_hosts, controllers: [...(kept.controllers || []), here], cfg, save, home, here, keygen: (file) => put(file, sec.root_key, pub.root_pub) });
  const ref = passwordRef(name, { kvm: { admin_password: entry.kvm?.admin_password || (isRef(kept.kvm?.admin_password) ? kept.kvm.admin_password : null) } });
  // Over SSH macOS can refuse a Keychain write. The keys are back by then and get in by themselves, so say both.
  let password = store.look(ref) === false;
  let refused = null;
  if (password) try { store.set(ref, sec.admin_password); save((m) => { m.kvm = m.kvm || {}; m.kvm.admin_password ||= ref; }); } catch (e) { password = false; refused = `the admin password needs the desktop session: this one could not write to the Keychain (${e.message}). The keys are restored`; }
  const watch = Boolean(sec.watch_key) && !fs.existsSync(watchKeyPath(name, home));
  if (watch) put(watchKeyPath(name, home), sec.watch_key, pub.watch_pub);
  return { from, item: itemName(name), why: refused, restored: [r.key === 'made' && 'root key', r.known_hosts && 'pinned host key', password && 'admin password', r.filled.length && 'config entry', watch && 'watch key'].filter(Boolean) };
}
