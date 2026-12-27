// `housesitter controller add <mac> <host>`: make <host> a second Mac that can administer <mac>'s KVM, in one command,
// from a Mac that already can. On 2026-12-21 the mini froze with its KVM up, and the admin password, the root key and
// the pinned host key lived only on the mini, so no other Mac could administer the KVM.
//
// Over a plain `ssh <host>`: <host> gets the Mac's config entry (what its own lacks) and the pinned KVM host key, and
// makes its OWN root key (the private half never leaves it); the admin password goes into `housesitter secret <mac>
// kvm-admin` there on stdin, never argv, a log or a file; this Mac puts <host>'s public key on the KVM with its root
// key; <host> then proves root SSH to the KVM and seals its own signing key there, so what it sends on the peer link is
// trusted while the first Mac is down; and both Macs list each other under "controllers".
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { authorizeKey, defaultRefs, KEYGEN } from './adopt.mjs';
import { knownHostsPath, sshKeyPath } from './sitter.mjs';

export const hereName = () => os.hostname().replace(/\.local$/, '');
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const lastJson = (out) => { try { return JSON.parse(String(out).trim().split('\n').at(-1)); } catch { return null; } };
const PUB = /^(ecdsa-sha2-nistp256|ssh-ed25519|ssh-rsa) [A-Za-z0-9+/]+=* ?[^\n'"]*$/;
const blank = (v) => v == null || (Array.isArray(v) && !v.length);
const union = (...lists) => lists.flat().filter(Boolean).filter((c, i, a) => a.findIndex((d) => d.toLowerCase() === c.toLowerCase()) === i);

// Over a plain `ssh <host>` PATH lacks ~/.local/bin (housesitter deploy's shim) and Homebrew.
export const onHost = (args) => `PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" housesitter ${args.map(quote).join(' ')}`;

// The receiving side, on <host> (`controller add <mac> <host> --receive`, its input on stdin): fill what its entry for
// <mac> lacks (never overwriting), add the pinned host key's missing lines, add `controllers`, and make this Mac's own
// root key if it has none. Returns the key's public half and this Mac's name.
export function receive({ name, entry = {}, knownHosts = '', controllers = [], dryRun = false, cfg, save, home = os.homedir(), keygen, here = hereName() }) {
  const have = cfg.macs?.[name] || {};
  // Not this Mac's to take: the controllers merge below; a key path on the other Mac; a non-Keychain password reference
  // (housesitter secret stores into the Keychain only, at the default reference when the entry names none).
  const { controllers: _drop, ...given } = entry;
  if (given.kvm) { const { ssh_key: _k, ...kvm } = given.kvm; given.kvm = kvm; if (!String(kvm.admin_password).startsWith('keychain:')) delete kvm.admin_password; }
  const filled = [
    ...Object.keys(given).filter((k) => k !== 'kvm' && blank(have[k])),
    ...Object.keys(given.kvm || {}).filter((k) => blank(have.kvm?.[k])).map((k) => `kvm.${k}`),
  ];
  const kh = knownHostsPath(name, home);
  const had = fs.existsSync(kh) ? fs.readFileSync(kh, 'utf8').split('\n') : [];
  const lines = knownHosts.split('\n').filter((l) => l.trim() && !had.includes(l));
  const key = sshKeyPath(name, home);
  const made = !fs.existsSync(key);
  const ctl = union(have.controllers || [], controllers);
  if (!dryRun) {
    save((m) => {
      for (const k of filled) if (k.startsWith('kvm.')) { m.kvm = m.kvm || {}; m.kvm[k.slice(4)] = given.kvm[k.slice(4)]; } else m[k] = given[k];
      if (ctl.length) m.controllers = ctl;
    });
    if (lines.length) { fs.mkdirSync(path.dirname(kh), { recursive: true, mode: 0o700 }); fs.appendFileSync(kh, `${had.length && had.at(-1) !== '' ? '\n' : ''}${lines.join('\n')}\n`, { mode: 0o600 }); }
    if (made) { fs.mkdirSync(path.dirname(key), { recursive: true, mode: 0o700 }); keygen(key, name); }
  }
  return { here, filled, known_hosts: lines.length, key: made ? 'made' : 'kept', pub: made && dryRun ? null : publicHalf(key), controllers: ctl };
}

// A key whose .pub is gone still has one inside it.
export function publicHalf(key) {
  if (fs.existsSync(`${key}.pub`)) return fs.readFileSync(`${key}.pub`, 'utf8').trim();
  const r = spawnSync('/usr/bin/ssh-keygen', ['-y', '-P', '', '-f', key], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${key} has no .pub, and ssh-keygen could not read it: ${String(r.stderr).trim().slice(0, 160)}`);
  return r.stdout.trim();
}

export const keygen = (run) => (key, name) => {
  const r = run('/usr/bin/ssh-keygen', [...KEYGEN, '-q', '-C', `housesitter ${name} on ${hereName()}`, '-f', key], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ssh-keygen could not make ${key}: ${String(r.stderr || r.error?.message || `exit ${r.status}`).trim()}`);
};

// What went wrong talking to <host>, in words that say what to fix.
function hostWhy(host, r, what) {
  // With --json the other Mac says a failure as {ok: false, message} on stdout.
  const said = String(lastJson(r.stdout)?.message || r.stderr || r.stdout).trim().split('\n').pop().slice(0, 200);
  if (r.status === 255) return `could not reach ${host} over SSH (${said || 'no answer'}). Check that ${host} is on and that \`ssh ${host}\` works from this Mac without a password`;
  if (r.status === 127) return `housesitter is not installed on ${host} (not in ~/.local/bin, /opt/homebrew/bin, /usr/local/bin or PATH). Install it there, then run this again`;
  return `${what} on ${host} failed: ${said || `exit ${r.status}`}${/unknown (command|flag|option)|there is no --/i.test(said) ? `. ${host}'s housesitter is older than this one: update it there (housesitter deploy housesitter), then run this again` : /User interaction is not allowed|keychain/i.test(said) ? `. ${host}'s Keychain is locked: sign in on ${host} (or run security unlock-keychain there), then run this again` : ''}`;
}

// The steps, run by adopt.mjs's runner. x: { name, host, mac, entry (as saved), dryRun, deps: { store, host(cmd, input), kvm(cmd, input),
// saveMac(fn), here, knownHosts } }.
export function steps() {
  let got, facts;
  return [
    {
      id: 'here', title: "This Mac administers the KVM: its admin password, the pinned host key and a root key that gets in",
      async run(x) {
        x.ref = x.mac.kvm?.admin_password || defaultRefs(x.name).admin;
        if (!x.deps.store.get(x.ref)) return { ok: false, stop: true, detail: `this Mac has no admin password for ${x.name}'s KVM (${x.ref}). Run controller add on a Mac that administers it (housesitter doctor ${x.name} says which can)` };
        if (!x.deps.knownHosts.trim()) return { ok: false, stop: true, detail: `this Mac has no pinned host key for ${x.name}'s KVM (${knownHostsPath(x.name)}). Run housesitter adopt ${x.name} here first` };
        const r = await x.deps.kvm('true');
        if (r.status !== 0) return { ok: false, stop: true, detail: `this Mac's root key did not get into ${x.name}'s KVM (${String(r.stderr).trim().slice(0, 160) || `exit ${r.status}`}). Check housesitter doctor ${x.name}` };
        return { ok: true, detail: `${x.ref}, ${knownHostsPath(x.name)} and root SSH to the KVM` };
      },
    },
    {
      id: 'receive', title: "The Mac's config entry and the pinned KVM host key onto the other Mac, and its own root key made there",
      async run(x) {
        const r = await x.deps.host(onHost(['controller', 'add', x.name, x.host, '--receive', '--json', ...(x.dryRun ? ['--dry-run'] : [])]), JSON.stringify({ entry: x.entry, knownHosts: x.deps.knownHosts }));
        got = lastJson(r.stdout);
        if (r.status !== 0 || !got?.here) return { ok: false, stop: true, detail: hostWhy(x.host, r, 'controller add --receive') };
        if (got.here.toLowerCase() === x.deps.here.toLowerCase()) return { ok: false, stop: true, detail: `${x.host} is this Mac (${x.deps.here}). Name another Mac` };
        if (!x.dryRun && !PUB.test(got.pub || '')) return { ok: false, stop: true, detail: `${x.host} gave no usable public key (${String(got.pub).slice(0, 60)})` };
        const [fill, add, make] = x.dryRun ? ['would fill in', 'would add', 'would make'] : ['filled in', 'added', 'made'];
        return { ok: true, detail: `${got.here}: entry ${got.filled.length ? `${fill} (${got.filled.join(', ')})` : 'already complete'}; ${got.known_hosts ? `${add} ${got.known_hosts} pinned host key line${got.known_hosts === 1 ? '' : 's'}` : 'pinned host key already there'}; ${got.key === 'made' ? `${make} its own root key` : 'its own root key already there'} (${sshKeyPath(x.name, '~')})` };
      },
    },
    {
      id: 'password', title: "The KVM's admin password into the other Mac's Keychain, on SSH stdin",
      async run(x) {
        if (x.dryRun) return { ok: true, detail: `would run housesitter secret ${x.name} kvm-admin on ${got.here}, the password on its stdin` };
        const value = x.deps.store.get(x.ref);
        const r = await x.deps.host(onHost(['secret', x.name, 'kvm-admin']), value);
        // Anything the other Mac said goes on screen, so never the value itself.
        if (r.status !== 0) return { ok: false, stop: true, detail: hostWhy(x.host, { ...r, stderr: String(r.stderr).split(value).join('…'), stdout: String(r.stdout).split(value).join('…') }, 'housesitter secret') };
        return { ok: true, detail: `stored in ${got.here}'s Keychain; never in argv, a log or a file` };
      },
    },
    {
      id: 'root-key', title: "The other Mac's own root key onto the KVM (its private half never leaves it)",
      async run(x) {
        if (x.dryRun) return { ok: true, detail: `would add ${got.here}'s public key to root's authorized_keys on the KVM, over this Mac's root SSH` };
        const r = await x.deps.kvm(authorizeKey(got.pub), `${got.pub}\n`);
        if (r.status !== 0) return { ok: false, stop: true, detail: `could not add ${got.here}'s key on the KVM: ${String(r.stderr).trim().slice(0, 160) || `exit ${r.status}`}` };
        return { ok: true, detail: `added ${got.pub.split(' ')[0]} …${got.pub.split(' ')[1].slice(-12)}` };
      },
    },
    {
      id: 'check', title: 'From the other Mac, root SSH to the KVM works and it holds the admin password',
      async run(x) {
        if (x.dryRun) return { ok: true, detail: `would run housesitter doctor ${x.name} --json on ${got.here}` };
        const r = await x.deps.host(onHost(['doctor', x.name, '--json', '--local']));
        facts = lastJson(r.stdout)?.admin;
        if (!facts) return { ok: false, stop: true, detail: hostWhy(x.host, r, 'housesitter doctor') };
        if (!facts.password || facts.rootKey !== true) return { ok: false, stop: true, detail: `${got.here} ${!facts.password ? `does not read the admin password (${facts.passwordRef})` : `has a root key that did not get in (${facts.keyPath})`}. Run housesitter doctor ${x.name} on ${got.here}` };
        return { ok: true, detail: `${got.here} holds ${facts.passwordRef}, and its root key gets in` };
      },
    },
    {
      // Over <host>'s own root SSH, so the key goes from it to the KVM and never through this Mac.
      id: 'peer-key', title: "The other Mac's own signing key onto the KVM, so what it sends on the peer link is trusted",
      async run(x) {
        if (x.dryRun) return { ok: true, detail: `would have ${got.here} seal its signing key on the KVM, over its own root SSH` };
        const r = await x.deps.host(onHost(['controller', 'add', x.name, x.host, '--receive', '--json']), JSON.stringify({ peerKey: true }));
        if (r.status !== 0) return { ok: false, detail: hostWhy(x.host, r, 'sealing its signing key') };
        const peer = lastJson(r.stdout)?.peer;
        if (!peer) return { ok: false, detail: `${got.here}'s housesitter is older than this one and sealed no signing key: update it there (housesitter deploy housesitter), then run this again` };
        if (!peer.ok) return { ok: false, detail: `${got.here} could not seal its signing key: ${peer.detail}. Everything before this is done; run this again` };
        return { ok: true, detail: `key ${peer.kid} sealed; the KVM now trusts ${peer.keys.join(', ')}` };
      },
    },
    {
      id: 'controllers', title: 'Both Macs listed under "controllers", on both Macs',
      async run(x) {
        const ctl = union(x.mac.controllers || [], [x.deps.here, got.here]);
        if (x.dryRun) return { ok: true, detail: `would list ${ctl.join(', ')}` };
        const r = await x.deps.host(onHost(['controller', 'add', x.name, x.host, '--receive', '--json']), JSON.stringify({ controllers: ctl }));
        if (r.status !== 0) return { ok: false, stop: true, detail: hostWhy(x.host, r, 'controller add --receive') };
        const all = union(ctl, lastJson(r.stdout)?.controllers || []);
        x.deps.saveMac((m) => { m.controllers = union(m.controllers || [], all); });
        return { ok: all.length >= 2, detail: `${all.join(', ')}; ${got.here}'s root key and admin password were checked above` };
      },
    },
  ];
}
