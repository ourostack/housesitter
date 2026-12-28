// Who can get into a Mac's KVM right now: this Mac, each Mac under "controllers", and the copy in the vault. Each root key
// has to open a shell on the KVM and each admin password has to log in: a file that is there proves nothing.
// `housesitter status` and `doctor` print it every time. A Mac or a KVM that does not answer is "unknown", never "no".
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect } from './kvmd.mjs';
import { onHost } from './controller.mjs';
import { findKeys } from './kvm-vault.mjs';
import { checkArgs, kvmHost } from './sitter.mjs';

// A changed host key stops ssh before the key is tried, so that is unknown too.
const shellState = (r) => (r.status === 0 ? 'yes' : /Permission denied/i.test(r.stderr || '') ? 'no' : 'unknown');
const loginState = (e) => (!e ? 'yes' : /\b40[13]\b/.test(e) ? 'no' : 'unknown');
const clip = (t) => String(t || '').trim().split('\n').at(-1).slice(0, 140);

// This Mac, from what status and doctor already asked: `facts` (adminFacts), the root key's `ssh … true`, the KVM login.
export function here({ facts, shell, kvmError }) {
  return {
    where: facts.here,
    ...(facts.signer === undefined ? {} : { signer: facts.signer }),
    rootKey: facts.rootKey === null ? 'none' : shellState(shell),
    password: facts.password === null ? 'unknown' : !facts.password ? 'none' : loginState(kvmError),
    ...(facts.password === null ? { why: 'its Keychain is shut to this session: the admin password needs the desktop session' } : shell.status !== 0 && facts.rootKey !== null ? { why: clip(shell.stderr) } : kvmError && facts.password ? { why: clip(kvmError) } : {}),
  };
}

// Another controller answers for itself, over SSH. `--local` keeps it to itself: it asks no other Mac and restores nothing.
export async function there(name, host, { run }) {
  const r = await run('/usr/bin/ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, onHost(['doctor', name, '--json', '--local'])]);
  let got = null;
  try { got = JSON.parse(String(r.stdout).trim().split('\n').at(-1)).access?.[0]; } catch { /* said below */ }
  if (got?.rootKey && got.password) return { ...got, where: host, self: typeof got.where === 'string' && got.where ? got.where : null };
  return { where: host, self: null, rootKey: 'unknown', password: 'unknown', why: r.status === 255 ? `did not answer over SSH (${clip(r.stderr)})` : 'its housesitter could not answer (older than 0.6.119?)' };
}

// The vault's copy, tried as it is stored. ssh reads a key only from a file, so the key is in a private temporary folder
// for that one call.
export async function vault(name, mac, { find, ssh, login }) {
  const got = await find(name);
  if (!got.keys) { const s = got.failed ? 'unknown' : 'none'; return { where: 'vault', rootKey: s, password: s, why: got.why }; }
  const { publicFields: pub, secretFields: sec } = got.keys;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'housesitter-key-'));
  const gone = () => fs.rmSync(dir, { recursive: true, force: true });
  // Ctrl-C, or a closed terminal, ends Node without running `finally`.
  const stopped = (sig) => { gone(); process.exit({ SIGHUP: 129, SIGINT: 130 }[sig] || 143); };
  for (const s of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.once(s, stopped);
  try {
    const key = path.join(dir, 'k');
    fs.writeFileSync(key, sec.root_key, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'h'), pub.known_hosts);
    const entry = JSON.parse(pub.entry || '{}');
    // The stored pin, unless this Mac has its own: a password never goes to a certificate nobody pinned.
    const kvm = { ...(kvmHost(mac) ? mac.kvm : entry.kvm) };
    kvm.tls_sha256 ||= entry.kvm?.tls_sha256;
    // The stored host key is pinned under the address of the Mac that stored it, which may not be the one this Mac uses.
    const [shell, error] = await Promise.all([ssh(kvmHost({ kvm }), key, path.join(dir, 'h'), kvmHost(entry)), kvm.tls_sha256 ? login({ ...kvm, password: sec.admin_password }) : 'no certificate pin is known, so its password was not sent']);
    return { where: 'vault', rootKey: shellState(shell), password: loginState(error), ...(shell.status !== 0 ? { why: clip(shell.stderr) } : error ? { why: clip(error) } : {}) };
  } finally { gone(); for (const s of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.off(s, stopped); }
}

const runAsync = (file, args) => new Promise((res) => {
  const c = execFile(file, args, { encoding: 'utf8', timeout: 45000, maxBuffer: 1 << 24 }, (e, stdout, stderr) => res({ status: e ? (typeof e.code === 'number' ? e.code : 255) : 0, stdout, stderr: stderr || (e?.killed ? 'no answer in 45 s' : '') }));
  c.stdin?.end();
});

// Logs in with this password and nothing else: a login cookie this process already has would answer for another one.
export const tryLogin = ({ endpoints, tls_sha256: pin, user, password }, { request } = {}) => connect({ endpoints, pin, user: user || 'admin', password: () => password, fresh: true, ...(request ? { request } : {}) }).then(() => null, (e) => e.message);

// `mine` is here()'s answer, always first. A Mac listed under two names (an SSH alias and its own) counts once.
export async function kvmAccess({ name, mac, mine, local = false, vaultOf, deps = {} }) {
  if (local) return [mine];
  const others = (mac.controllers || []).filter((c) => c && c.toLowerCase() !== mine.where.toLowerCase()).map((c) => there(name, c, { run: deps.run || runAsync }));
  const kept = vault(name, mac, {
    find: deps.find || ((n) => findKeys(n, vaultOf)),
    ssh: deps.ssh || ((address, key, knownHosts, alias) => runAsync('/usr/bin/ssh', [...checkArgs(key, knownHosts, alias), `root@${address}`, 'true'])),
    login: deps.login || tryLogin,
  }).catch((e) => ({ where: 'vault', rootKey: 'unknown', password: 'unknown', why: clip(e.message) }));
  const localId = mine.where.toLowerCase();
  const seen = new Set([localId]);
  const homes = [{ ...mine }];
  for (const h of await Promise.all([...others, kept])) {
    const id = (h.self || h.where).replace(/\.local$/i, '').toLowerCase();
    // If this Mac is listed by an SSH alias, keep that identification even though it gets only one row.
    if (h.self && id === localId) homes[0].self = h.self;
    if (seen.has(id)) continue;
    seen.add(id);
    homes.push(h);
  }
  return homes;
}
