// `housesitter adopt <mac>`: arrival day. You plug in three cables; this does the rest, step by step, and stops at
// the first thing that needs a person or a decision. It runs once from a computer on the KVM's network (the one LAN
// step); after it, you and your agents reach the KVM over the tailnet or the outbox.
//
//   housesitter adopt <mac> [--address <kvm ip>] [--notify ntfy|<url>] [--watched-by <url>] [--dry-run] [--outbox] [--fake [--api-open]] [--json]
//
// Secrets, each copied once to the KVM over SSH stdin (never argv, logs or git), where the sitter seals it root-only
// to the KVM's own hardware ids: the KVM's admin password (generated here if the KVM is new), the Mac's password (so
// the sitter unlocks FileVault by itself), and, with --outbox, a gist-only GitHub token. A Tailscale auth key, if
// configured, is used once by `tailscale up` from a root-only file that is emptied right after.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasPicture, httpsRequest, makeClient, withWarm } from './kvmd.mjs';
import { classifyScreen } from './screen.mjs';
import { adoptionPin, DIR, knownHostsPath, kvmHost, pinArgs, pinHost, sshKeyPath, sshRunner } from './sitter.mjs';
import { fakeWorld } from './fake.mjs';
import { PLUGIN_COMMAND, updateKvmPlugin } from './kvm-plugin.mjs';
import * as O from './outbox.mjs';
import { ownerOf, PAGE_PORT, TAG, tailnet } from './check-in.mjs';
import * as PS from './peer-sign.mjs';
import os from 'node:os';

const TAILNET_KEY = 'keychain:housesitter/tailnet-kvm'; // one key for every KVM; docs/tailscale.md

export const DEVICE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'device');
const GL_OUIS = ['94:83:c4', 'e4:95:6e'];
// ECDSA P-256, not ed25519: a GL-RM1PE on firmware V1.7.1 runs dropbear 2019.78, which refuses an ed25519 key it
// has in authorized_keys (seen on a real unit, 2026-11-08).
export const KEYGEN = ['-t', 'ecdsa', '-b', '256', '-N', ''];
const SYSTEMD = 'test -d /run/systemd/system';
const CONFIG = `${DIR}/config.json`;
const MAC_CRED = `${DIR}/mac.cred`;
const MISSING = 44;
// Only a missing file permits provisioning. A broken link or an unreadable file is still present.
const statFile = (file) => `from pathlib import Path
p = Path("${file}")
try: p.lstat()
except FileNotFoundError: raise SystemExit(${MISSING})`;
const READ_CONFIG = `python3 -c '${statFile(CONFIG)}\nprint(p.read_text())'`;
const CHECK_MAC_CRED = `python3 -c '${statFile(MAC_CRED)}'`;
const WRITE_CONFIG = `umask 077; cat > ${CONFIG}.new && chmod 600 ${CONFIG}.new && mv ${CONFIG}.new ${CONFIG}`;
// What an update replaces is kept beside it, so going back needs no network: the sitter and the settings it ran with. Running
// adopt again with the same sitter keeps the older copy.
export const RELEASE = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../package.json'), 'utf8')).version;
// Which release is on the KVM, for update-kvm (device/kvm-update.py). Written first, so a Mac on an older release never puts its own files back.
export const STAMP_RELEASE = `mkdir -p ${DIR} && chmod 700 ${DIR} && python3 -c 'import fcntl, os, sys; p = sys.argv[1]; data = sys.stdin.buffer.read(); lock = open(p + "/state.lock", "a"); fcntl.flock(lock, fcntl.LOCK_EX); tmp = p + "/release.json.new"; open(tmp, "wb").write(data); os.replace(tmp, p + "/release.json")' ${DIR}`;
export const INSTALL_SITTER = `mkdir -p ${DIR} && chmod 700 ${DIR} && cd ${DIR} && cat > sitter.py.new && if [ -f sitter.py ] && ! cmp -s sitter.py sitter.py.new; then cp -p sitter.py sitter.py.previous && { [ ! -f config.json ] || cp -p config.json config.json.previous; }; fi && mv sitter.py.new sitter.py`;
export const RESTART = `if ${SYSTEMD}; then systemctl restart housesitter; else HOUSESITTER_START_SOURCE=adopt /etc/init.d/S99housesitter restart; fi`;
// GL.iNet's V1.5.1 ships without the two programs the sitter reads the picture with; V1.7.1 has them (2026-12-23). They go
// over as base64, because ssh's output is read as text here, and only files the KVM lacks are put in place. A KVM on systemd
// (PiKVM) needs neither: its own kvmd hands out JPEGs.
const DECODER = ['bin/ffmpeg', 'bin/ustreamer-dump', 'lib/libavdevice.so.58', 'lib/libavfilter.so.7', 'lib/libavformat.so.58', 'lib/libavcodec.so.58', 'lib/libswresample.so.3', 'lib/libavutil.so.56'].map((f) => `usr/${f}`).join(' ');
export const HAS_DECODER = `${SYSTEMD} || { command -v ustreamer-dump >/dev/null && ffmpeg -version >/dev/null 2>&1; }`;
export const READ_DECODER = `cd / && ls ${DECODER} >/dev/null && tar -chzf - ${DECODER} | python3 -c 'import base64, sys; sys.stdout.write(base64.b64encode(sys.stdin.buffer.read()).decode())'`;
export const WRITE_DECODER = `t=$(mktemp -d) && python3 -c 'import base64, sys; sys.stdout.buffer.write(base64.b64decode(sys.stdin.read()))' | tar -C "$t" -xzf - && for f in ${DECODER}; do [ -e "/$f" ] || cp -p "$t/$f" "/$f"; done; rm -rf "$t"`;
// GL.iNet's V1.5.1 ships Tailscale switched off: its init script does nothing until this file says so (2026-12-23). Its other
// settings are kept. Exits MISSING on a KVM without that script.
export const TAILSCALE_ON = `[ -x /etc/init.d/S99tailscale ] || exit ${MISSING}; python3 -c 'import json, os, shutil
p = os.path.realpath("/etc/kvmd/user/tailscale.json")
try: c = json.load(open(p))
except FileNotFoundError: c = {}
c["enable"] = True
os.makedirs(os.path.dirname(p), exist_ok=True)
with open(p + ".new", "w") as f: json.dump(c, f)
if os.path.exists(p): shutil.copymode(p, p + ".new")
os.replace(p + ".new", p)' && /etc/init.d/S99tailscale start </dev/null >/dev/null 2>&1`;
const CRON_TAG = '# housesitter-boot-heal';
const CRON_LINE = `* * * * * [ -x /etc/init.d/S99housesitter ] && { /etc/init.d/S99housesitter status >/dev/null 2>&1 || HOUSESITTER_START_SOURCE=cron /etc/init.d/S99housesitter start; } ${CRON_TAG}`;

export const defaultRefs = (name) => ({ admin: `keychain:housesitter/${name}-kvm-admin`, mac: `keychain:housesitter/${name}-mac-password`, outbox: `keychain:housesitter/${name}-outbox-token`, ntfy: `keychain:housesitter/${name}-ntfy-token` });

// Where to run adopt again: on the KVM's own network, unless it was set up as away, where only the tailnet gets in.
export function kvmAddress({ kvm, location } = {}) {
  const all = kvm?.endpoints || [];
  const e = all.find((v) => Boolean(v.fallback) === (location !== 'away')) || all[0];
  return e ? bare(e.url) : null;
}
const bare = (url) => url.replace(/^https:\/\//, '');

const endpointHost = (url) => new URL(url).hostname.toLowerCase().replace(/\.$/, '');
const fingerprintKey = (pin) => pin?.toUpperCase().replace(/:/g, '');

export function pairingConflict(name, mac, macs, address, fingerprint = mac.kvm?.tls_sha256) {
  const hosts = new Set((mac.kvm?.endpoints || []).map(({ url }) => endpointHost(url)));
  if (address) hosts.add(endpointHost(`https://${address}`));
  const [admin, password] = [mac.kvm?.admin_password || defaultRefs(name).admin, mac.mac_password || defaultRefs(name).mac];
  const gists = [mac.outbox?.gist, mac.outbox?.inbox].filter(Boolean);
  for (const [other, entry] of Object.entries(macs || {})) {
    if (other === name) continue;
    if ((fingerprint && fingerprintKey(fingerprint) === fingerprintKey(entry.kvm?.tls_sha256))
        || entry.kvm?.endpoints?.some(({ url }) => hosts.has(endpointHost(url)))) return "KVM address or certificate already belongs to another Mac";
    if ([entry.kvm?.admin_password || defaultRefs(other).admin, entry.mac_password || defaultRefs(other).mac].some((ref) => ref === admin || ref === password)) {
      return "password reference already belongs to another Mac";
    }
    if (gists.some((id) => id === entry.outbox?.gist || id === entry.outbox?.inbox)) return "outbox or inbox already belongs to another Mac";
  }
  return null;
}

// Root's authorized_keys on the KVM gains a public key (sent on stdin) unless it has it. Adopt's own key, or another
// controller Mac's (controller add).
export const authorizeKey = (pub) => `mkdir -p /root/.ssh && chmod 700 /root/.ssh && touch /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys && (grep -qF "${pub.split(' ')[1]}" /root/.ssh/authorized_keys || cat >> /root/.ssh/authorized_keys)`;

export const ONE_ADDRESS = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/;

// What the sitter's config carries of notify: never the client's keychain reference.
const sitterNotify = (n) => (n?.url ? { kind: n.kind, url: n.url, ...(n.email ? { email: n.email } : {}), ...(n.email_per_day ? { email_per_day: n.email_per_day } : {}) } : null);

export function newPassword(rand = crypto.randomBytes) {
  // GLKVM wants 10-63 characters with at least two of upper/lower/digit/symbol; give it all four.
  const pick = (set, n) => Array.from(rand(n), (b) => set[b % set.length]);
  const chars = [...pick('ABCDEFGHJKLMNPQRSTUVWXYZ', 6), ...pick('abcdefghijkmnopqrstuvwxyz', 8), ...pick('23456789', 6), ...pick('_.+=', 4)];
  const r = rand(chars.length);
  for (let i = chars.length - 1; i > 0; i--) { const j = r[i] % (i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return pick('ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz', 1)[0] + chars.join('');
}

export function parseIfconfig(text) {
  const ips = [], macs = [];
  let ifc = null, ether = null;
  for (const line of String(text).split('\n')) {
    const h = line.match(/^(\w+):/);
    if (h) { ifc = h[1]; ether = null; continue; }
    const e = line.match(/^\s+ether\s+([0-9a-f:]{17})/);
    if (e) ether = e[1];
    const i = line.match(/^\s+inet\s+(\d+\.\d+\.\d+\.\d+)/);
    if (i && i[1] !== '127.0.0.1' && !/^lo|^utun|^bridge|^awdl|^llw/.test(ifc || '')) { ips.push(i[1]); if (ether) macs.push(ether); }
  }
  return { ips: [...new Set(ips)], macs: [...new Set(macs)] };
}

// The fleet page beside the sitter: page.py and the files it serves. The sitter starts it.
export async function installPage({ ssh, readDevice }, files = fs.readdirSync(path.join(DEVICE, 'page'), { recursive: true }).map((f) => `page/${f}`).filter((f) => path.extname(f))) {
  for (const f of ['page.py', ...files.sort()]) {
    const r = await ssh(`mkdir -p ${path.posix.dirname(`${DIR}/${f}`)} && cat > ${DIR}/${f}.new && mv ${DIR}/${f}.new ${DIR}/${f}`, readDevice(f));
    if (r.status !== 0) return { ok: false, detail: `could not put ${f} on the KVM: ${String(r.stderr).slice(0, 160)}` };
  }
  return { ok: true };
}

async function storeSecret(x, name, value) {
  if (!value) return { ok: false, detail: `nothing to store for ${name}` };
  const r = await x.deps.ssh(`python3 ${DIR}/sitter.py store-secret ${name}`, value);
  if (r.status !== 0) return { ok: false, detail: `store-secret ${name} failed: ${String(r.stderr).slice(0, 160)}` };
  try { return { ok: true, ...JSON.parse(String(r.stdout).trim().split('\n').at(-1)) }; } catch { return { ok: false, detail: 'store-secret gave no receipt' }; }
}

// Seal this Mac's peer-link key on the KVM, with the owner's standing authorization (config peer.standing_auth) beside it,
// so a signed request for a privileged op needs no one at a console. Used by the adopt step and `peer authorize`.
// `keyOnly` (a second controller, `controller add`) sends the key alone: what the owner authorized on the KVM stays as it is.
export const peerKid = (host = os.hostname()) => `mac-${host.replace(/\.local$/, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'controller'}`;
export async function pushPeerTrust(x, { keyOnly = false } = {}) {
  const dir = path.dirname(x.configFile);
  const k = PS.ensureKey(dir, peerKid());
  let sa = null;
  if (!keyOnly) try { sa = JSON.parse(fs.readFileSync(x.configFile, 'utf8')).peer?.standing_auth || null; } catch { /* none recorded */ }
  const r = await x.deps.ssh(`python3 ${DIR}/sitter.py peer-trust add`, JSON.stringify({ kid: k.kid, key: k.key, mac: os.hostname(), ...(sa ? { standing_auth: sa } : {}) }));
  if (r.status !== 0) return { ok: false, detail: `peer-trust failed: ${String(r.stderr).slice(0, 160)}` };
  let out = {};
  try { out = JSON.parse(String(r.stdout).trim().split('\n').at(-1)); } catch { return { ok: false, detail: 'peer-trust gave no receipt' }; }
  return { ok: true, kid: k.kid, ops: sa?.ops || [], ...out };
}

function validSettings(c) {
  const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const positive = (v) => v === undefined || (Number.isFinite(v) && v > 0);
  // The sitter overlays these numeric maps on its own defaults. Zero can deliberately disable an action.
  const numericMap = (m) => m === undefined || (object(m) && Object.values(m).every((v) => Number.isFinite(v) && v >= 0));
  if (!object(c) || (Object.hasOwn(c, 'unlock') && typeof c.unlock !== 'boolean')
      || ![undefined, true, false, 'on_request'].includes(c.unlock_lock_screen)
      || ![undefined, 'home', 'away'].includes(c.location)
      || (c.second_login != null && !(typeof c.second_login === 'string' && /^[A-Za-z0-9_][\w.-]{0,63}$/.test(c.second_login)))
      || ['health', 'power', 'notify', 'watched_by', 'heartbeat', 'outbox'].some((k) => c[k] != null && !object(c[k]))
      || ['mac_ips', 'mac_macs'].some((k) => c[k] != null && (!Array.isArray(c[k]) || c[k].some((v) => typeof v !== 'string')))
      || ![c.boot, c.rules, c.cycle_guard].every(numericMap)
      || (c.cycle_guard?.reads !== undefined && (!Number.isInteger(c.cycle_guard.reads) || c.cycle_guard.reads < 1))
      || ![c.interval_sec, c.boot?.tick_sec, c.outbox?.poll_sec, c.outbox?.beat_min].every(positive)) return false;
  const h = c.health;
  if (h == null) return true;
  if (h.kind === 'json_age') return typeof h.url === 'string' && h.url.length > 0 && positive(h.max_age_min);
  return typeof h.host === 'string' && h.host.length > 0 && Number.isInteger(h.port) && h.port > 0 && h.port <= 65535;
}

// Read with existing access before adding a key or saving a pin. Only a missing file permits first-install defaults.
async function currentConfig(x) {
  const read = x.sshReady ? await x.deps.ssh(READ_CONFIG) : await x.deps.sshPassword(x, READ_CONFIG);
  if (read.status === MISSING) return null;
  if (read.status !== 0) throw new Error(`could not read ${CONFIG} on the KVM. Check access, then run housesitter adopt ${x.name} again`);
  let previous;
  try { previous = JSON.parse(read.stdout); } catch { /* never print the file or parser error: probe URLs can be private */ }
  if (!validSettings(previous)) throw new Error(`invalid sitter settings in ${CONFIG} on the KVM. Repair the file, then run housesitter adopt ${x.name} again`);
  if (Object.hasOwn(previous, 'name') && previous.name !== x.name) {
    throw new Error(`${CONFIG} on the KVM names a different Mac. Check the name and address before running housesitter adopt ${x.name} again`);
  }
  return previous;
}

export function steps() {
  let previous, installed;
  return [
    {
      id: 'discover', title: 'Find the KVM on this network',
      async run(x) {
        if (!validSettings(x.mac)) return { ok: false, stop: true, detail: `invalid local sitter settings. Check unlock (true or false), the lock policy, probe and intervals in config.json, then run housesitter adopt ${x.name} again` };
        const conflict = (reason) => ({ ok: false, stop: true, detail: `${reason}. Check the per-Mac config and run housesitter adopt ${x.name} --address <its KVM address> again` });
        const existing = pairingConflict(x.name, x.mac, x.macs, x.address);
        if (existing) return conflict(existing);
        const pinned = x.mac.kvm?.tls_sha256;
        // The usual saved address first. Away from home only the tailnet name answers, and the pin says whether it is the KVM.
        const usual = kvmAddress(x.mac), saved = !usual ? [] : [...new Set([usual, ...(pinned ? x.mac.kvm.endpoints.map(({ url }) => bare(url)) : [])])];
        if (!x.address && !saved.length && Object.keys(x.macs || {}).some((name) => name !== x.name)) {
          return conflict('another Mac is already configured; automatic KVM discovery is disabled for this adoption');
        }
        const cands = x.address ? [x.address] : saved.length ? saved : await x.deps.candidates();
        const others = [];
        for (const a of cands) {
          let apiClosed = false, inited = null;
          try {
            const r = await x.deps.request({ url: `https://${a}/api/init/is_inited`, pin: null, timeoutMs: 4000 });
            if (r.status === 404) {
              const home = await x.deps.request({ url: `https://${a}/`, pin: null, timeoutMs: 4000 }).catch(() => null);
              if (!home || !/glkvm|gl\.inet|pikvm|kvm/i.test(home.body.toString('utf8'))) continue;
              apiClosed = true;
            } else if (r.status === 401 || r.status === 403) { inited = true; } // PiKVM: no first-run API, auth required
            else if (r.status !== 200) continue;
            if (!apiClosed && inited == null) inited = Boolean(JSON.parse(r.body.toString('utf8')).result?.is_inited);
            const duplicate = pairingConflict(x.name, x.mac, x.macs, a, r.fingerprint);
            if (duplicate) return conflict(duplicate);
            if (pinned != null && pinned !== r.fingerprint) { others.push(a); continue; }
            Object.assign(x, { address: a, fingerprint: r.fingerprint, ...(apiClosed ? { apiClosed } : { inited }) });
            const want = x.expectFingerprint && x.expectFingerprint.toUpperCase().replace(/[^0-9A-F]/g, '');
            if (x.expectFingerprint && want !== x.fingerprint.replace(/:/g, '')) return { ok: false, stop: true, detail: `the KVM at ${a} shows certificate ${x.fingerprint}, not the one you read on the KVM itself (--fingerprint). Stopping: something else may be answering` };
            return { ok: true, detail: `KVM at ${a} (${x.apiClosed ? 'its REST API is off, as GL.iNet ships it' : x.inited ? 'already set up' : 'new, not set up yet'}); certificate ${x.fingerprint}${want ? ', the one you read on the KVM itself' : pinned != null ? ', which matches the saved one' : ' (trusted on first use: adopt on a network you trust, or pass --fingerprint with the one the KVM shows itself; docs/security.md)'}` };
          } catch { /* next */ }
        }
        const tailnet = cands.find((a) => !others.includes(a) && /\.ts\.net\.?$/i.test(a));
        if (others.length) return { ok: false, stop: true, detail: `the device at ${others[0]} did not show its pinned certificate${tailnet ? `, and ${tailnet} did not answer. Away from home, check that Tailscale is on here. Otherwise check` : '. Check'} the address and certificate before running housesitter adopt ${x.name} again` };
        return { ok: false, stop: true, detail: `no KVM answered (${cands.length} candidate${cands.length === 1 ? '' : 's'}: ${cands.join(', ') || 'none'}). ${tailnet ? 'Away from home, check that Tailscale is on here. At home, check the KVM\'s' : 'Check its'} Ethernet and power lights, or pass --address <ip> from your router's client list.` };
      },
    },
    {
      id: 'credentials', title: "The KVM's admin password: generate it, keep it in your Keychain, set it",
      async run(x) {
        x.sshReady = false;
        if (!x.dryRun && x.deps.hasAdminKey()) {
          // Only a rejected public key can use password enrollment. Never retry a host or config check that failed.
          const probe = await x.deps.ssh('true');
          if (probe.status === 0) {
            x.sshReady = true;
            previous = await currentConfig(x);
          } else if (probe.status !== 255 || !/Permission denied \([^)]*\bpublickey\b[^)]*\)\.?\s*$/.test(probe.stderr)) {
            return { ok: false, stop: true, detail: `could not verify SSH access to the KVM. Check the host and key before running housesitter adopt ${x.name} again` };
          }
        }
        const have = x.deps.secrets.get(x.refs.admin);
        if (x.inited || x.sshReady || x.mac.kvm?.tls_sha256) {
          if (!have) return { ok: false, stop: true, detail: `the KVM is already set up and its admin password isn't stored (${x.refs.admin}). Store it with: housesitter secret ${x.name} kvm-admin` };
          return { ok: true, detail: `already set up; using ${x.refs.admin}` };
        }
        if (x.apiClosed) {
          if (have) {
            const probe = await x.deps.sshPassword(x, 'true');
            if (probe.status === 0) return { ok: true, detail: 'set up already; root SSH works with the stored password' };
            if (probe.status !== 255 || !/Permission denied \([^)]*\b(?:password|keyboard-interactive)\b[^)]*\)\.?\s*$/.test(probe.stderr)) {
              return { ok: false, stop: true, detail: `could not verify SSH access to the KVM. Check the host before running housesitter adopt ${x.name} again` };
            }
          }
          if (x.dryRun) return { ok: true, stop: true, detail: "dry run stops here: the KVM's first-run page has to set its password" };
          const pw = have || newPassword();
          if (!have) x.deps.secrets.set(x.refs.admin, pw);
          const done = await x.deps.firstRunPerson(x, pw);
          if (!done) return { ok: false, decision: true, stop: true, detail: `open https://${x.address}, paste the password from the clipboard into both fields and save, then run adopt again` };
          x.inited = true;
          return { ok: true, detail: 'first-run page done; root SSH works with the stored password' };
        }
        if (x.dryRun) return { ok: true, detail: 'would generate a password, store it, then call /api/init/init' };
        const pw = have || newPassword();
        if (!have) x.deps.secrets.set(x.refs.admin, pw);
        // GLKVM's first-run API takes the password in the query string (the vendor's design; TLS, on your LAN).
        const r = await x.deps.request({ url: `https://${x.address}/api/init/init?password=${encodeURIComponent(pw)}`, pin: x.fingerprint });
        if (r.status !== 200) return { ok: false, stop: true, detail: `/api/init/init -> HTTP ${r.status}` };
        x.inited = true;
        return { ok: true, detail: `admin password set (stored at ${x.refs.admin})` };
      },
    },
    {
      id: 'open-api', title: "Turn on the KVM's REST API (GL.iNet ships it off)",
      async run(x) {
        if (!x.dryRun && !x.sshReady) previous = await currentConfig(x);
        if (!x.apiClosed) return { ok: true, detail: 'already on' };
        if (x.dryRun) return { ok: true, stop: true, detail: 'would add our SSH key, uncomment the /api blocks in /etc/kvmd/nginx-kvmd.conf and restart nginx' };
        let keyNote = '';
        if (!x.sshReady) {
          const pub = x.deps.sshPublicKey(x.name);
          const key = await x.deps.sshPassword(x, authorizeKey(pub), `${pub}\n`);
          if (key.status !== 0) return { ok: false, stop: true, detail: `could not add our SSH key: ${String(key.stderr).slice(0, 160)}` };
          x.sshReady = true;
          keyNote = "; added this Mac's SSH key to the KVM, over SSH with the admin password";
        }
        const r = await x.deps.ssh(`${INSTALL_SITTER} && python3 ${DIR}/sitter.py enable-api && (for s in /etc/init.d/S*nginx*; do [ -x "$s" ] && "$s" restart; done; command -v systemctl >/dev/null && systemctl restart kvmd-nginx; true)`, x.deps.readDevice('sitter.py'));
        if (r.status !== 0) return { ok: false, stop: true, detail: `enable-api failed: ${String(r.stderr || r.stdout).slice(0, 200)}` };
        await x.deps.sleep(3000);
        const probe = await x.deps.request({ url: `https://${x.address}/api/info`, pin: x.fingerprint, timeoutMs: 5000 }).catch(() => null);
        if (!probe || probe.status === 404) return { ok: false, stop: true, detail: 'still 404 after enabling: the block may be named differently on this firmware (see /etc/kvmd/nginx-kvmd.conf; the original is kept as .orig-housesitter)' };
        x.apiClosed = false;
        return { ok: true, detail: `on; a firmware update can turn it off again (run adopt again after one). The sitter never needs it: it talks to kvmd's own socket${keyNote}` };
      },
    },
    {
      id: 'login', title: 'Log in, then record the endpoint and the pinned certificate',
      async run(x) {
        if (x.dryRun && !x.inited) return { ok: true, stop: true, detail: 'dry run stops here: the KVM is not set up yet' };
        x.client = makeClient({ base: `https://${x.address}`, pin: x.fingerprint, user: 'admin', password: () => x.deps.secrets.get(x.refs.admin) || '', request: x.deps.request, warm: x.deps.warm ?? null });
        try { x.info = await x.client.info(); } catch (e) { return { ok: false, stop: true, detail: `login failed: ${e.message}` }; }
        if (!x.dryRun) x.deps.saveMac((m) => {
          m.kvm = m.kvm || {};
          const e = { label: 'LAN', url: `https://${x.address}`, fallback: true };
          if (!m.kvm.endpoints?.some((v) => v.url === e.url)) m.kvm.endpoints = [...(m.kvm.endpoints || []), e];
          m.kvm.tls_sha256 = x.fingerprint; m.kvm.user = 'admin'; m.kvm.admin_password = x.refs.admin;
          if (!previous && x.mac.unlock !== false) m.mac_password = m.mac_password || x.refs.mac;
        });
        return { ok: true, detail: `${[x.info?.hw?.platform?.model, x.info?.system?.kvmd?.version].filter(Boolean).join(' ') || 'kvmd'}; ${x.dryRun ? 'would record' : 'recorded'} the LAN endpoint and certificate` };
      },
    },
    {
      id: 'keyboard', title: "The KVM's USB is the Mac's keyboard",
      async run(x) {
        const h = await x.client.hid();
        x.noKeyboard = !(h?.keyboard?.online ?? h?.online);
        return x.noKeyboard ? { ok: false, decision: true, detail: "waiting for a Mac: plug the KVM's USB into a port on the Mac itself, not a dock or hub (pre-boot only sees the Mac's own ports). Adopt carries on: the KVM can be made ready first" } : { ok: true, detail: 'keyboard online' };
      },
    },
    {
      id: 'video', title: 'An HDMI picture, at whatever the Mac sends',
      async run(x) {
        const src = await withWarm(x.client.warm, async () => {
          let last = {};
          for (let i = 0; i < 6; i++) {
            const s = await x.client.streamer();
            last = s?.streamer?.source || s?.source || {};
            if (hasPicture(last)) return last;
            await x.deps.sleep(1000);
          }
          return { ...last, online: false };
        });
        x.noPicture = !src.online;
        x.noMac = x.noPicture && x.noKeyboard;
        if (x.noMac) return { ok: false, decision: true, detail: "waiting for a Mac: plug the KVM's HDMI into the Mac itself (its HDMI port, or a USB-C-to-HDMI adapter), not a dock" };
        if (!src.online) return { ok: false, detail: "no HDMI picture (no frames). Plug the KVM's HDMI into the Mac itself (its HDMI port, or a USB-C-to-HDMI adapter), not a dock. Adopt carries on: the sitter and its secrets don't need the picture" };
        const w = src.resolution?.width || 0;
        const res = src.resolution ? `${src.resolution.width}x${src.resolution.height}` : '?';
        // Any mode is fine. Never change the KVM's EDID or the Mac's display settings to suit the KVM: an EDID change on
        // a live Mac mini hung it (2026-11-08). The sitter reads whatever arrives.
        return { ok: w > 0, detail: `signal ${res}; housesitter never changes it` };
      },
    },
    {
      id: 'virtual-media', title: 'Virtual media off (it can hide the keyboard at the FileVault screen)',
      async run(x) {
        const o = await x.client.otg().catch(() => null);
        if (!o) return { ok: true, detail: 'not readable on this firmware; check by hand' };
        if (!(o.start_cdrom || o.start_flash)) return { ok: true, detail: 'already off' };
        if (x.dryRun) return { ok: true, detail: 'would turn virtual media off' };
        await x.client.setOtg({ start_cdrom: 'false', start_flash: 'false' });
        return { ok: true, detail: 'turned off' };
      },
    },
    {
      id: 'eyes', title: "The KVM reads the Mac's screen",
      async run(x) {
        if (x.noMac) return { ok: true, skipped: true, detail: 'waiting for a Mac: there is no screen to read yet' };
        const text = await x.client.ocr().catch(() => null);
        const s = classifyScreen(text, { userNames: x.mac.user_names || [] });
        if (s.kind !== 'unknown') return { ok: true, detail: `with kvmd's OCR: the screen reads as ${s.kind} (${s.why})` };
        x.eyesWithoutOcr = true;
        return { ok: true, detail: "kvmd's OCR doesn't work here (a GL.iNet Comet at 2K hands back H.264), so the sitter decodes frames on the KVM itself and types only at a password prompt you teach it (learn-prompt); checked once the sitter is installed" };
      },
    },
    {
      id: 'outbox', title: 'The GitHub outbox (optional): two secret gists, status out and requests in',
      async run(x) {
        if (!x.outbox) return { ok: true, skipped: true, detail: 'skipped (add --outbox to reach the sitter from anywhere with only GitHub)' };
        if (x.mac.outbox?.gist && x.mac.outbox?.inbox) return { ok: true, detail: 'already there' };
        if (x.dryRun) return { ok: true, detail: 'would create two secret gists with your gh token and record them' };
        const ids = await x.deps.createGists(x.name);
        x.mac.outbox = { ...(x.mac.outbox || {}), ...ids, token: x.mac.outbox?.token || x.refs.outbox };
        x.deps.saveMac((m) => { m.outbox = x.mac.outbox; });
        return { ok: true, detail: `created (outbox ${ids.gist.slice(0, 7)}…, inbox ${ids.inbox.slice(0, 7)}…)` };
      },
    },
    {
      id: 'notify', title: 'Where it messages you when it needs you',
      async run(x) {
        if (x.notify) {
          const url = x.notify === 'ntfy' ? `https://ntfy.sh/housesitter-${x.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${crypto.randomBytes(9).toString('hex')}` : x.notify;
          if (!/^https:\/\/\S+$/.test(url)) return { ok: false, stop: true, detail: `--notify takes ntfy (a private ntfy.sh topic made for you) or an https URL (got ${x.notify})` };
          x.mac.notify = { ...(x.mac.notify?.url === url ? x.mac.notify : {}), kind: /^https:\/\/ntfy\./.test(url) ? 'ntfy' : 'webhook', url };
        }
        if (x.email) {
          if (!ONE_ADDRESS.test(x.email)) return { ok: false, stop: true, detail: `--email takes one address (ntfy forwards to one), got ${x.email}` };
          if (x.mac.notify?.kind !== 'ntfy') return { ok: false, stop: true, detail: '--email works through ntfy (it forwards each message as an email): add --notify ntfy' };
          x.mac.notify = { ...x.mac.notify, email: x.email };
        }
        const watcher = x.watchedBy || x.heartbeat; // --heartbeat is the 0.2 name
        if (watcher) {
          if (!/^https:\/\/\S+$/.test(watcher)) return { ok: false, stop: true, detail: `--watched-by takes an https URL to ping every minute (got ${watcher})` };
          x.mac.watched_by = { url: watcher };
        }
        const watched = x.mac.watched_by || x.mac.heartbeat;
        if ((x.notify || x.email || watcher) && !x.dryRun) x.deps.saveMac((m) => { if (x.mac.notify) m.notify = x.mac.notify; if (x.mac.watched_by) { m.watched_by = x.mac.watched_by; delete m.heartbeat; } });
        const dms = watched?.url ? `; it pings ${new URL(watched.url).host} every minute, which tells you if the KVM itself goes quiet` : '; for word when the KVM itself dies, add --watched-by <a dead man\'s switch URL, such as healthchecks.io>';
        const n = x.mac.notify;
        if (!Object.hasOwn(x.mac, 'notify') && previous?.notify?.url) return { ok: true, detail: "keeping the KVM's notification destination" };
        if (!n?.url) return { ok: false, decision: true, detail: `nowhere yet, so it can fix things but can't tell you when it can't. Run adopt again with --notify ntfy (a private ntfy.sh topic for your phone) or --notify <webhook URL>${dms}` };
        const mail = n.email ? `; and as an email to ${n.email} (at most ${n.email_per_day || 5} a day, from your ntfy.sh account)` : '';
        return { ok: true, detail: `${n.kind === 'ntfy' ? `ntfy: subscribe to ${n.url.replace(/^https:\/\//, '')} in the ntfy app (the topic's name is its only lock, so keep it to yourself)${mail}` : `webhook: ${new URL(n.url).host}`}${dms}` };
      },
    },
    {
      id: 'sitter', title: 'Install the sitter on the KVM',
      async run(x) {
        if (x.dryRun) return { ok: true, detail: 'would install sitter.py and its service (systemd, or BusyBox init with cron self-heal, whichever the KVM runs)' };
        let keyNote = '';
        if (!x.sshReady) {
          const key = await x.deps.addKey(x);
          if (!key.ok) return { ok: false, stop: true, detail: key.detail };
          if (key.added) keyNote = `added this Mac's SSH key to the KVM, ${key.added}; `;
        }
        const had = previous || {};
        const net = parseIfconfig(x.macIfconfig || '');
        // Adopt from another machine (no --this-mac) knows none of the Mac's addresses: keep the ones the sitter has.
        if (!net.ips.length) {
          net.ips = had.mac_ips || []; net.macs = had.mac_macs || []; net.kept = true;
        }
        if (x.location && !['home', 'away'].includes(x.location)) return { ok: false, stop: true, detail: `--location is home (the LAN may reach the KVM) or away (only the tailnet may); got ${x.location}` };
        if (x.location) x.deps.saveMac((m) => { m.location = x.location; });
        const { mac } = x;
        const config = {
          interval_sec: 60, user_names: [], unlock: true, unlock_lock_screen: false, location: 'home',
          power: null, notify: null, health: null, watched_by: null, outbox: null,
          ...had, name: x.name, kvmd_user: 'admin', mac_ips: net.ips, mac_macs: net.macs,
        };
        // A KVM made ready before its Mac arrives stays quiet until it first sees that Mac. A Mac it already watched is just off.
        delete config.awaiting_mac;
        if (x.noMac && (!previous || had.awaiting_mac)) config.awaiting_mac = true;
        if (Object.hasOwn(mac, 'user_names')) config.user_names = mac.user_names || [];
        if (Object.hasOwn(mac, 'unlock')) config.unlock = mac.unlock;
        if (Object.hasOwn(mac, 'unlock_lock_screen')) config.unlock_lock_screen = mac.unlock_lock_screen === true || mac.unlock_lock_screen === 'on_request' ? mac.unlock_lock_screen : false;
        if (Object.hasOwn(mac, 'second_login')) config.second_login = mac.second_login || null;
        if (x.location || mac.location) config.location = x.location || mac.location;
        if (mac.power && !String(mac.power.kind).startsWith('shelly')) config.power = mac.power; // a plug is the KVM's own to remember (housesitter plug <mac> adopt)
        if (Object.hasOwn(mac, 'health')) config.health = mac.health || null;
        if (Object.hasOwn(mac, 'notify')) config.notify = sitterNotify(mac.notify);
        if (Object.hasOwn(mac, 'watched_by') || Object.hasOwn(mac, 'heartbeat')) {
          config.watched_by = mac.watched_by || mac.heartbeat || null;
          delete config.heartbeat;
        }
        const owner = x.deps.owner?.(); // who may control it from a phone: whoever's tailnet this Mac is signed in to
        if (owner) config.owner = owner;
        if (Object.hasOwn(mac, 'about')) config.about = mac.about || null;
        // Its Mac checks in by the same name (`x.about`). One it already has, here or there, comes before a new one.
        const good = config.about?.name || had.about?.name || x.goodName?.();
        if (good && config.about?.name !== good) config.about = { ...had.about, ...mac.about, name: good };
        if (Object.hasOwn(mac, 'outbox')) config.outbox = mac.outbox?.gist ? { gist: mac.outbox.gist, inbox: mac.outbox.inbox, poll_sec: 2, beat_min: 10 } : null;
        const stamped = await x.deps.ssh(STAMP_RELEASE, JSON.stringify({ release: RELEASE }));
        if (stamped.status !== 0) return { ok: false, stop: true, detail: `could not record the KVM release; check SSH access and free space, then run housesitter adopt ${x.name} again` };
        let r = await x.deps.ssh(INSTALL_SITTER, x.deps.readDevice('sitter.py'));
        if (r.status !== 0) return { ok: false, stop: true, detail: `ssh to the KVM failed: ${String(r.stderr).slice(0, 200)}` };
        r = await x.deps.ssh(WRITE_CONFIG, JSON.stringify(config, null, 2));
        if (r.status !== 0) return { ok: false, stop: true, detail: `could not write ${CONFIG} on the KVM. Check free space and permissions, then run housesitter adopt ${x.name} again` };
        installed = config;
        x.about = config.about;
        const s = await storeSecret(x, 'kvmd', x.deps.secrets.get(x.refs.admin));
        if (!s.ok) return { ok: false, stop: true, detail: `admin password: ${s.detail}` };
        const init = String((await x.deps.ssh(`if ${SYSTEMD}; then echo systemd; else echo busybox; fi`)).stdout).trim();
        let cronNote = '';
        if (init === 'systemd') {
          await x.deps.ssh('cat > /etc/systemd/system/housesitter.service', x.deps.readDevice('housesitter.service'));
          r = await x.deps.ssh('systemctl daemon-reload && systemctl enable housesitter');
        } else {
          r = await x.deps.ssh('cat > /etc/init.d/S99housesitter && chmod 755 /etc/init.d/S99housesitter', x.deps.readDevice('S99housesitter'));
          if (r.status === 0) {
            const c = await x.deps.ssh(`python3 ${DIR}/sitter.py cron-heal install`);
            let cj = {};
            try { cj = JSON.parse(String(c.stdout).trim().split('\n').at(-1)); } catch { /* handled below */ }
            if (cj.installed) cronNote = ' and cron self-heal';
            else if (cj.available === false) cronNote = ' (no crontab on this KVM: cron self-heal skipped)';
            else cronNote = ` (cron self-heal NOT installed: ${cj.detail || String(c.stderr || c.stdout).trim().slice(0, 120) || 'unknown error'})`;
          }
        }
        if (r.status !== 0) return { ok: false, stop: true, detail: `service install failed: ${String(r.stderr || r.stdout).slice(0, 200)}` };
        // The clock reader for a KVM with an NPU (the Comet's RV1126B): the sitter uses it when /dev/rknpu is there.
        // Two models: the menu bar's clock, and the big time on the lock screen and FileVault.
        let npu = '';
        for (const f of ['npu/clock.rknn', 'npu/lock-clock.rknn']) {
          const model = x.deps.readDeviceB64?.(f);
          if (!model) continue;
          const m = await x.deps.ssh(`[ -e /dev/rknpu ] && [ -e /usr/lib/librknnrt.so ] && mkdir -p ${DIR}/npu && python3 -c "import sys,base64; open('${DIR}/${f}','wb').write(base64.b64decode(sys.stdin.read()))" && echo npu`, model);
          if (String(m.stdout).includes('npu')) npu = '; reads the Mac\'s clock on the KVM\'s NPU';
        }
        const page = await installPage(x.deps); // last: a page that can't be copied never keeps the sitter from being installed
        const keptKeys = ['health', 'unlock_lock_screen', 'second_login'].filter((k) => had[k] != null && !Object.hasOwn(mac, k));
        const kept = keptKeys.length ? `; kept ${keptKeys.join(' and ')} from the KVM` : '';
        return { ok: true, detail: `${keyNote}${init === 'systemd' ? 'systemd unit' : `BusyBox init script${cronNote}`}${npu}${kept}${page.ok ? '' : `; no fleet page: ${page.detail}`}; watching the screen${net.ips.length ? `, ${net.ips.join(', ')}${net.kept ? ' (kept from its config)' : ''}` : ''}${config.power ? ' and the plug' : ''}${net.ips.length ? '' : ' (run adopt on the Mac itself with --this-mac to watch its network too)'}${config.power ? '' : '; no smart plug, so a hang gets a message, not a power cycle'}` };
      },
    },
    {
      id: 'plugin', title: "Update the KVM agent's plugin if installed",
      run: updateKvmPlugin,
    },
    {
      id: 'mac-password', title: "The Mac's password onto the sitter, so it unlocks FileVault by itself",
      async run(x) {
        if (x.mac.unlock === false || (x.mac.unlock === undefined && previous?.unlock === false)) return { ok: true, skipped: true, detail: 'turned off ("unlock": false)' };
        if ((previous || x.mac.kvm?.tls_sha256) && x.mac.unlock !== true) {
          // A verified pin and local password reference can finish provisioning, never replace a sealed password.
          const keep = { ok: true, skipped: true, detail: 'no Mac password sent. To replace it, set "unlock": true in the Mac config and run adopt again' };
          if (x.dryRun || !x.mac.kvm?.tls_sha256 || !x.mac.mac_password) return keep;
          const check = await x.deps.ssh(CHECK_MAC_CRED);
          if (check.status === 0) return keep;
          if (check.status !== MISSING) return { ok: false, stop: true, detail: `could not check whether the sitter has the Mac password. No password sent. Check housesitter doctor ${x.name}` };
        }
        const ref = x.mac.mac_password || x.refs.mac;
        if (!x.deps.secrets.has(ref)) return { ok: false, decision: true, detail: `no Mac password stored at ${ref}. Store it with: housesitter secret ${x.name} mac-password, then run adopt again` };
        if (x.dryRun) return { ok: true, detail: `would copy ${ref} to the sitter over SSH stdin (sealed, root-only)` };
        const r = await storeSecret(x, 'mac', x.deps.secrets.get(ref));
        if (r.ok && r.unchanged) return { ok: true, detail: `the same password the sitter already holds, so it keeps what it has proven (${r.trust}); sealed to the KVM's ${r.bound_to} ids` };
        return r.ok ? { ok: true, detail: `stored, sealed to the KVM's ${r.bound_to} ids, root-only; never in argv or logs. Typing stays disarmed until one supervised trial works: housesitter unlock ${x.name} --trial --why "<who asked>"` } : { ok: false, detail: r.detail };
      },
    },
    {
      id: 'outbox-token', title: "The sitter's own gist-only GitHub token",
      async run(x) {
        if (!x.mac.outbox?.gist) return { ok: true, skipped: true, detail: installed?.outbox?.gist ? 'kept the existing outbox; no token sent' : 'skipped (no outbox)' };
        const ref = x.mac.outbox.token || x.refs.outbox;
        if (!x.deps.secrets.has(ref)) return { ok: false, decision: true, detail: `no token at ${ref}. Make a fine-grained or classic token with only the gist scope, store it with: housesitter secret ${x.name} outbox-token, then run adopt again` };
        if (x.dryRun) return { ok: true, detail: 'would copy the token to the sitter (sealed, root-only)' };
        const r = await storeSecret(x, 'outbox', x.deps.secrets.get(ref));
        return r.ok ? { ok: true, detail: `stored (sealed to the KVM's ${r.bound_to} ids)` } : { ok: false, detail: r.detail };
      },
    },
    {
      id: 'ntfy-token', title: 'Your ntfy.sh access token onto the sitter, so it can email you',
      async run(x) {
        if (!x.mac.notify?.email) return { ok: true, skipped: true, detail: 'skipped (no --email)' };
        const ref = x.mac.notify.token || x.refs.ntfy;
        if (!x.deps.secrets.has(ref)) return { ok: false, decision: true, detail: `ntfy.sh emails only for an account that has verified ${x.mac.notify.email}. Sign up at ntfy.sh, verify the address under Account, make an access token, store it with: housesitter secret ${x.name} ntfy-token, then run adopt again. Until then the sitter sends the push alone` };
        if (x.dryRun) return { ok: true, detail: 'would copy the token to the sitter (sealed, root-only)' };
        const r = await storeSecret(x, 'ntfy', x.deps.secrets.get(ref));
        return r.ok ? { ok: true, detail: `stored (sealed to the KVM's ${r.bound_to} ids)` } : { ok: false, detail: r.detail };
      },
    },
    {
      id: 'peer-key', title: "This Mac's signing key onto the sitter, so what it sends on the peer link is trusted as yours",
      async run(x) {
        if (!x.configFile) return { ok: true, skipped: true, detail: 'skipped (no config file to keep the key beside)' };
        if (x.dryRun) return { ok: true, detail: 'would seal a signing key for this Mac on the sitter, with your standing authorization (peer.standing_auth) beside it' };
        const r = await pushPeerTrust(x);
        if (!r.ok) return r;
        return { ok: true, detail: r.ops.length ? `key ${r.kid} sealed; signed requests for ${PS.formatOps(r.ops)} are authorized by your standing word, no console confirmation` : `key ${r.kid} sealed; no standing authorization recorded yet (housesitter peer authorize), so privileged asks still wait for you` };
      },
    },
    {
      id: 'decoder', title: "The KVM can decode the Mac's picture",
      async run(x) {
        if (x.dryRun) return { ok: true, detail: 'would check for ffmpeg and ustreamer-dump, and copy them from another KVM if they are missing' };
        const works = async () => (await x.deps.ssh(HAS_DECODER)).status === 0;
        if (await works()) return { ok: true, detail: 'it can' };
        for (const [other, entry] of Object.entries(x.macs || {})) {
          if (other === x.name || !entry.kvm?.endpoints?.length) continue;
          const got = await x.deps.sshOther(other, entry, READ_DECODER);
          if (got.status !== 0 || !got.stdout) continue;
          await x.deps.ssh(WRITE_DECODER, got.stdout);
          if (await works()) return { ok: true, detail: `this firmware has no ffmpeg or ustreamer-dump: copied them and their libraries from ${other}'s KVM; nothing that was there was replaced` };
        }
        return { ok: false, detail: `this firmware has no working ffmpeg or ustreamer-dump, so the sitter gets no picture, and no other KVM this Mac administers could lend them. Update the KVM's firmware (GL.iNet's V1.7.1 has both), then run housesitter adopt ${x.name} again` };
      },
    },
    {
      id: 'start', title: 'Start the sitter and take one look',
      async run(x) {
        if (x.dryRun) return { ok: true, detail: 'would start the sitter and run one look' };
        // The KVM reads its own certificate: a second look at the fingerprint, over SSH rather than TLS.
        const fp = await x.deps.ssh(`python3 ${DIR}/sitter.py fingerprint`);
        let own = {};
        try { own = JSON.parse(String(fp.stdout).trim()); } catch { /* reported below */ }
        if (own.sha256 && x.fingerprint && own.sha256 !== x.fingerprint) return { ok: false, stop: true, detail: `the KVM's own certificate (${own.sha256}) isn't the one pinned over HTTPS (${x.fingerprint}). Stopping: something sits between you and the KVM` };
        const r = await x.deps.ssh(`${RESTART} && sleep 2 && python3 ${DIR}/sitter.py secrets && python3 ${DIR}/sitter.py once`);
        if (r.status !== 0) return { ok: false, detail: `did not start: ${String(r.stderr || r.stdout).slice(0, 200)}` };
        const lines = String(r.stdout).trim().split('\n');
        let sec = {}, first = {};
        try { sec = JSON.parse(lines[0]); first = JSON.parse(lines.at(-1)); } catch { /* shown below */ }
        let eyes = '';
        if (x.eyesWithoutOcr) {
          const e = await x.deps.ssh(`python3 ${DIR}/sitter.py eyes`);
          let j = {};
          try { j = JSON.parse(String(e.stdout).trim().split('\n').at(-1)); } catch { /* reported below */ }
          if (!j.frame) return { ok: false, detail: `the sitter can't see the Mac: no OCR, and no frame decoded on the KVM (${j.frame_error || String(e.stderr).slice(0, 120) || '?'})` };
          eyes = `; eyes: frames decoded on the KVM (${(j.size || []).join('x')}, ${j.frame})`;
        }
        let hello = '';
        // Only a first adoption, or a new address, needs a person to check their phone. An update tells the agent.
        if (previous?.notify?.url && previous.notify.url === installed.notify?.url) await x.deps.tell?.(`I updated the sitter on ${x.name}'s KVM; it is running and sees the screen as ${first.state || 'unknown'}.`);
        else if (x.mac.notify?.url) {
          const h = await x.deps.ssh(`python3 ${DIR}/sitter.py hello`);
          hello = h.status === 0 ? '; sent you a hello, so check your phone' : `; the hello didn't arrive (${String(h.stdout || h.stderr).trim().slice(0, 120)}): check the --notify address`;
        }
        return { ok: Boolean(sec.kvmd) && (Boolean(sec.mac) || installed.unlock === false), detail: `secrets ${Object.entries(sec).map(([k, v]) => `${k} ${v ? '✓' : '✗'}`).join(', ')}; first look: ${first.state || '?'}; it can ${Object.entries(first.can || {}).filter(([, v]) => v).map(([k]) => k).join(', ') || '?'}${eyes}${hello}` };
      },
    },
    {
      id: 'tailnet', title: 'Join your tailnet, tagged, so it reaches nothing and you reach it from anywhere',
      async run(x) {
        const t = { tag: TAG, authkey: TAILNET_KEY, ...x.mac.tailscale };
        const noKey = { ok: true, skipped: true, detail: `skipped: store one Tailscale auth key tagged ${TAG} at ${TAILNET_KEY}, and this and every later KVM joins by itself (docs/tailscale.md)` };
        const hasKey = x.deps.secrets.has(t.authkey);
        if (!/^tag:[a-z0-9-]+$/.test(t.tag || '')) return { ok: false, detail: `tailscale.tag must look like tag:kvm (got ${t.tag})` };
        // The iPhone app finds KVMs by this one name, and by the numbers Tailscale adds once it is taken.
        const hostname = String(t.hostname || 'housesitter').toLowerCase().replace(/[^a-z0-9-]/g, '-');
        if (x.dryRun) return !x.mac.tailscale && !hasKey ? noKey : { ok: true, detail: `would join as ${hostname} with ${t.tag}, unless it has already joined with that tag; turns Tailscale on first if the firmware has it off` };
        const status = async () => { try { return JSON.parse((await x.deps.ssh('tailscale status --json --peers=false')).stdout); } catch { return {}; } };
        let j = await status();
        let turnedOn = '';
        if (!j.BackendState && (x.mac.tailscale || hasKey)) {
          const on = await x.deps.ssh(TAILSCALE_ON);
          if (on.status !== 0 && on.status !== MISSING) return { ok: false, detail: `Tailscale is off in the KVM's firmware and did not turn on (/etc/kvmd/user/tailscale.json, /etc/init.d/S99tailscale): ${String(on.stderr).trim().split('\n').at(-1).slice(0, 160) || `exit ${on.status}`}` };
          if (on.status === 0) turnedOn = "Tailscale was off on the KVM: turned it on; ";
          for (let i = 0; on.status === 0 && i < 10 && [undefined, 'NoState', 'Starting'].includes(j.BackendState); i++) { await x.deps.sleep(1000); j = await status(); }
        }
        // One that has joined with its tag stays as it is, under the name you know it by.
        if (j.BackendState !== 'Running' || !(j.Self?.Tags || []).includes(t.tag)) {
          if (!x.mac.tailscale && !hasKey) return noKey;
          if (!hasKey) return { ok: false, decision: true, detail: `no auth key at ${t.authkey} (make a tagged, pre-approved key in the Tailscale admin console)` };
          let r = await x.deps.ssh(`umask 077; cat > ${DIR}/ts.key`, x.deps.secrets.get(t.authkey));
          if (r.status !== 0) return { ok: false, detail: `could not stage the key: ${String(r.stderr).slice(0, 160)}` };
          r = await x.deps.ssh(`tailscale up --auth-key=file:${DIR}/ts.key --hostname=${hostname} --advertise-tags=${t.tag} --accept-dns=false --accept-routes=false; rc=$?; : > ${DIR}/ts.key; exit $rc`);
          if (r.status !== 0) return { ok: false, detail: `tailscale up failed: ${String(r.stderr || r.stdout).replace(/tskey-[\w-]+/g, 'tskey-…').slice(0, 200)}` };
          j = await status();
        }
        const dns = typeof j.Self?.DNSName === 'string' ? j.Self.DNSName.toLowerCase().replace(/\.$/, '') : '';
        if (!dns) return { ok: false, detail: `joined, but tailscale has no name yet (${j.BackendState || 'no status'})` };
        if (!(j.Self?.Tags || []).includes(t.tag)) return { ok: false, detail: `joined as ${dns} but without ${t.tag}: the auth key must be tagged` };
        if (!/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(dns) || !await x.deps.pinHost(dns)) {
          return { ok: false, stop: true, detail: `could not verify the KVM's pinned SSH host key at its tailnet address. Check the name, key and tailnet connection, then run housesitter adopt ${x.name} again` };
        }
        x.deps.saveMac((m) => { const e = { label: 'tailnet', url: `https://${dns}` }; m.kvm.endpoints = [e, ...(m.kvm.endpoints || []).filter((v) => v.url !== e.url)]; });
        return { ok: true, detail: `${turnedOn}${dns} (${(j.Self?.TailscaleIPs || []).join(', ')}), ${t.tag}; verified the SSH host key and recorded the first endpoint. Your Macs, on your phone: https://${dns}:${PAGE_PORT}` };
      },
    },
    {
      // After the tailnet step: away from home, the KVM may only be reached over the tailnet, so it must have joined it.
      id: 'harden', title: "Harden the KVM: GL.iNet's cloud off (read back), SSH, HTTP and HTTPS only from where they should come, and kvmd's streamer kept up",
      async run(x) {
        if (x.dryRun) return { ok: true, detail: `would turn GL.iNet's cloud binding off and check it, then ${(x.location || x.mac.location || 'home') === 'home' ? 'allow SSH, HTTP and HTTPS from private addresses and the tailnet only, as at home' : 'allow SSH, HTTP and HTTPS from the tailnet only'}` };
        const hd = await x.deps.ssh(`python3 ${DIR}/sitter.py harden`);
        if (hd.status !== 0) return { ok: false, stop: true, detail: `not hardened: ${String(hd.stderr || hd.stdout).trim().slice(0, 200)}` };
        let j = {};
        try { j = JSON.parse(String(hd.stdout).trim().split('\n').at(-1)); } catch { /* shown raw */ }
        return { ok: true, detail: j.gl_cloud ? `GL cloud ${j.gl_cloud}; ${j.ingress}${j.streamer ? `; kvmd's streamer ${j.streamer}` : ''}` : String(hd.stdout).trim().slice(0, 200) };
      },
    },
    {
      id: 'next', title: 'Prove it: restart the Mac and watch the sitter unlock it',
      async run(x) {
        const cables = [x.noPicture && 'HDMI', x.noKeyboard && 'USB'].filter(Boolean);
        if (cables.length) return { ok: false, decision: true, detail: `waiting for a Mac. Once its ${cables.join(' and ')} ${cables.length > 1 ? 'are' : 'is'} plugged into the KVM, run housesitter adopt ${x.name} again: it checks the cables and says what comes next` };
        const gate = x.dryRun ? {} : await x.deps.ssh(`python3 ${DIR}/sitter.py password`).then((r) => JSON.parse(r.stdout)).catch(() => ({}));
        if (gate.trust === 'verified') return { ok: true, detail: 'already proven: the sitter has unlocked this Mac with this password' };
        const armed = gate.trust === 'trial';
        const start = armed ? `one try is already armed or under way (housesitter doctor ${x.name} says which): don't arm it again. If the Mac hasn't restarted since,` : `on a new Mac still at its setup screens, first run housesitter set-up ${x.name} --full-name "<name>" --short-name "<name>" --why "<who asked>". Then arm one try with housesitter unlock ${x.name} --trial --why "<who asked>",`;
        return { ok: true, next: true, detail: `${start} start housesitter proof ${x.name} --record ./proof, and restart the Mac (Apple menu > Restart). At the FileVault screen, once housesitter look ${x.name} shows the password field, teach it: housesitter learn-prompt ${x.name} --i-see-the-field --filevault. It types its one try within seconds, and the proof records what the KVM sees until the Mac is back` };
      },
    },
  ];
}

// Runs steps in order, says each, and stops at the first that says stop. Controller add runs its own steps here too.
export async function adopt(x, list = steps()) {
  const results = [];
  for (const s of list) {
    let r;
    try {
      r = await s.run(x);
      if (s.id === 'discover' && r.ok) x.deps.bind?.(x);
    } catch (e) { r = { ok: false, stop: true, detail: e.message }; }
    results.push({ id: s.id, title: s.title, ...r });
    x.say(`${r.next ? '→' : r.skipped ? '○' : r.ok ? '✓' : r.decision ? '…' : '✗'} ${s.title}\n    ${r.detail}`);
    if (r.stop) break;
  }
  return results;
}

// ---------- the worlds ----------

// The rehearsal plays the KVM we have: a GL.iNet Comet as it ships (API off), driving 2560x1440, with no working OCR.
export function fakeDeps({ apiClosed = true, comet = true } = {}) {
  const w = fakeWorld({ apiClosed, inited: false, ...(comet ? { resolution: [2560, 1440], ocr: false } : {}) });
  const vault = { 'keychain:housesitter/studio-mac-password': 'correct horse' };
  const s = { ssh: [], files: {}, secretsOnKvm: {}, rootKeys: [], init: 'busybox', crontab: [], cronAvailable: true, saved: {}, firstRun: 0 };
  const readConfig = () => Object.hasOwn(s.files, CONFIG) ? { status: 0, stdout: s.files[CONFIG], stderr: '' } : { status: MISSING, stdout: '', stderr: '' };
  return {
    world: w, s,
    deps: {
      request: w.request,
      warm: false,
      pinHost: async () => true,
      candidates: async () => ['192.168.1.20', '192.168.1.50'].slice(1),
      secrets: { get: (r) => vault[r] ?? null, has: (r) => vault[r] != null, set: (r, v) => { vault[r] = v; } },
      sleep: async () => {},
      readDevice: (f) => `# ${f}\n`,
      readDeviceB64: (f) => Buffer.from(`model ${f}`).toString('base64'),
      hasAdminKey: () => s.rootKeys.length > 0,
      tell: async (t) => { (s.told ||= []).push(t); return { ok: true }; },
      sshPublicKey: () => 'ecdsa-sha2-nistp256 AAAAfake housesitter studio',
      async firstRunPerson(x, pw) {
        if (w.st.inited) return false;
        x.say(`    Next, its admin password. The KVM's first-run page would open now. You'd paste (Cmd+V) into both password fields and save: the password is on the clipboard and stored at ${x.refs.admin}. (Rehearsal: pasted for you.)`);
        s.firstRun++; w.st.adminPassword = pw; w.st.inited = true; return true;
      },
      async sshPassword(x, cmd, input) {
        if (!w.st.adminPassword || vault[x.refs.admin] !== w.st.adminPassword) return { status: 255, stdout: '', stderr: 'Permission denied (password)' };
        if (cmd === READ_CONFIG) return readConfig();
        if (input && cmd.includes('authorized_keys')) s.rootKeys.push(input.trim());
        return { status: 0, stdout: '', stderr: '' };
      },
      async sshOther(other) { (s.asked ||= []).push(other); return other === 'mini' ? { status: 0, stdout: 'decoder' } : { status: 255, stdout: '' }; },
      async addKey() { s.rootKeys.push('ecdsa-sha2-nistp256 AAAAfake'); return { ok: true, added: "through the KVM's API" }; },
      async ssh(cmd, input) {
        s.ssh.push(cmd.replace(/tskey-[\w-]+/g, 'tskey-…'));
        if (cmd === TAILSCALE_ON) { s.tailscaleOff = false; return { status: 0, stdout: '', stderr: '' }; }
        if (s.tailscaleOff && cmd.startsWith('tailscale ')) return { status: 1, stdout: '', stderr: "failed to connect to local tailscaled; it doesn't appear to be running" };
        if (cmd === HAS_DECODER) return { status: s.noDecoder ? 1 : 0 };
        if (cmd === WRITE_DECODER) { s.noDecoder = input !== 'decoder'; return { status: 0 }; }
        if (!s.rootKeys.length) return { status: 255, stdout: '', stderr: 'Permission denied (publickey)' };
        if (cmd.includes('enable-api')) { w.st.apiClosed = false; return { status: 0, stdout: '{"opened_blocks": 1}\n', stderr: '' }; }
        if (/sitter\.py peer-trust add$/.test(cmd)) { const a = JSON.parse(input || '{}'); return { status: 0, stdout: `${JSON.stringify({ kid: a.kid, keys: [a.kid], standing_auth: a.standing_auth || null })}\n`, stderr: '' }; }
        const m = cmd.match(/sitter\.py store-secret (\w+)$/);
        if (m) { s.secretsOnKvm[m[1]] = input; return { status: 0, stdout: `${JSON.stringify({ stored: m[1], bound_to: 'hardware' })}\n`, stderr: '' }; }
        if (cmd.startsWith('if test -d /run/systemd/system; then echo')) return { status: 0, stdout: `${s.init}\n`, stderr: '' };
        if (cmd === READ_CONFIG) return readConfig();
        if (cmd === WRITE_CONFIG) { s.files[CONFIG] = input; return { status: 0, stdout: '', stderr: '' }; }
        if (cmd === CHECK_MAC_CRED) return { status: Object.hasOwn(s.secretsOnKvm, 'mac') || Object.hasOwn(s.files, MAC_CRED) ? 0 : MISSING };
        if (cmd === STAMP_RELEASE) { s.files[`${DIR}/release.json`] = input; return { status: 0, stdout: '', stderr: '' }; }
        if (cmd === INSTALL_SITTER) { s.files[`${DIR}/sitter.py`] = input; return { status: 0, stdout: '', stderr: '' }; }
        if (cmd === PLUGIN_COMMAND) return { status: 0, stdout: '{"state":"missing"}', stderr: '' };
        const f = cmd.match(/cat > (\S+)/);
        if (f) { s.files[f[1]] = input; return { status: 0, stdout: '', stderr: '' }; }
        if (cmd.includes('sitter.py secrets')) {
          const cfg = JSON.parse(Object.entries(s.files).find(([f]) => f.endsWith('/config.json'))?.[1] || '{}');
          return { status: 0, stdout: `${JSON.stringify({ mac: Boolean(s.secretsOnKvm.mac), kvmd: Boolean(s.secretsOnKvm.kvmd), outbox: Boolean(s.secretsOnKvm.outbox) })}\n${JSON.stringify({ state: 'healthy', can: { unlock: false, plug: Boolean(cfg.power), notify: Boolean(cfg.notify?.url) } })}\n`, stderr: '' };
        }
        if (cmd.startsWith('tailscale up')) s.tailnet = { BackendState: 'Running', Self: { DNSName: `${cmd.match(/--hostname=(\S+)/)[1]}.example.ts.net.`, Tags: [cmd.match(/--advertise-tags=(\S+)/)[1]], TailscaleIPs: ['100.64.0.9'] } };
        if (cmd.startsWith('tailscale status')) return { status: 0, stdout: JSON.stringify(s.tailnet || { BackendState: 'NeedsLogin' }), stderr: '' };
        if (cmd.includes('sitter.py fingerprint')) return { status: 0, stdout: `${JSON.stringify({ path: '/etc/kvmd/nginx/ssl/server.crt', sha256: w.pin })}\n`, stderr: '' };
        if (cmd.includes('sitter.py cron-heal install')) {
          if (s.cronAvailable === false) return { status: 0, stdout: `${JSON.stringify({ installed: false, available: false, changed: false, detail: 'no crontab command on this KVM' })}\n`, stderr: '' };
          if (s.cronFail) return { status: 1, stdout: `${JSON.stringify({ installed: false, available: true, changed: false, detail: s.cronFail })}\n`, stderr: '' };
          const isManaged = (l) => { const t = String(l).trim(); return Boolean(t) && !t.startsWith('#') && t.includes(CRON_TAG); };
          const managedCount = s.crontab.filter(isManaged).length;
          if (managedCount === 1 && s.crontab.includes(CRON_LINE)) return { status: 0, stdout: `${JSON.stringify({ installed: true, available: true, changed: false, detail: 'cron self-heal already installed (read back)' })}\n`, stderr: '' };
          s.crontab = [...s.crontab.filter((l) => !isManaged(l)), CRON_LINE];
          return { status: 0, stdout: `${JSON.stringify({ installed: true, available: true, changed: true, detail: 'cron self-heal installed (read back)' })}\n`, stderr: '' };
        }
        if (cmd.includes('sitter.py harden')) {
          const away = JSON.parse(Object.entries(s.files).find(([f]) => f.endsWith('/config.json'))?.[1] || '{}').location === 'away';
          if (s.hardenFails) return { status: 1, stdout: '', stderr: "harden: GL.iNet's cloud binding did not read back as disabled" };
          if (away && s.tailnet?.BackendState !== 'Running') return { status: 1, stdout: '', stderr: "harden: refusing tailnet-only SSH, HTTP and HTTPS: this KVM hasn't joined a running tailnet, so nothing could reach it" };
          return { status: 0, stdout: `{"gl_cloud": "off (read back)", "ingress": "SSH, HTTP and HTTPS: ${away ? 'the tailnet only (tailscale0)' : 'home: the LAN\'s private addresses and the tailnet, read back'}"}\n`, stderr: '' };
        }
        if (/sitter\.py password$/.test(cmd)) return { status: 0, stdout: JSON.stringify(s.gate || { trust: 'unverified' }), stderr: '' };
        if (cmd.includes('sitter.py eyes') && !w.st.video) return { status: 0, stdout: '{"frame": null, "frame_error": "no picture"}\n', stderr: '' };
        if (cmd.includes('sitter.py eyes')) return { status: 0, stdout: `${JSON.stringify({ mode: [2560, 1440], ocr: null, frame: 'desktop', size: [2560, 1440] })}\n`, stderr: '' };
        if (cmd.includes('/dev/rknpu')) {
          if (!comet) return { status: 1, stdout: '', stderr: '' };
          s.files[cmd.match(/\/(npu\/[\w-]+\.rknn)'/)[1]] = Buffer.from(input, 'base64').toString();
          return { status: 0, stdout: 'npu\n', stderr: '' };
        }
        if (cmd.includes('sitter.py hello')) { s.hello = (s.hello || 0) + 1; return { status: 0, stdout: '{"sent": "posted 200"}\n', stderr: '' }; }
        return { status: 0, stdout: '', stderr: '' };
      },
      createGists: async () => ({ gist: 'fake0utb0x', inbox: 'fake1nb0x' }),
      saveMac: (fn) => fn(s.saved),
    },
  };
}

export function realDeps(name, { secrets, saveMac, home, run = spawnSync }) {
  const sh = (cmd, args, opts = {}) => run(cmd, args, { encoding: 'utf8', timeout: 30000, ...opts });
  let ssh = null;
  let address = null;
  let pinAs = null;
  return {
    bind(x) {
      address = x.address;
      pinAs = x.dryRun ? null : adoptionPin(name, address, x.mac, { home, run });
      ssh = null;
    },
    pinHost: (to) => pinHost(name, pinAs || address, to, { home, run }),
    request: httpsRequest,
    secrets,
    saveMac,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    async candidates() {
      const out = [];
      for (const n of ['glkvm.local', 'pikvm.local']) for (const ip of (sh('/usr/bin/dscacheutil', ['-q', 'host', '-a', 'name', n]).stdout || '').matchAll(/ip_address:\s*(\S+)/g)) out.push(ip[1]);
      for (const l of (sh('/usr/sbin/arp', ['-an']).stdout || '').split('\n')) {
        const a = l.match(/\((\d+\.\d+\.\d+\.\d+)\) at ([0-9a-f:]+)/i);
        if (a && GL_OUIS.some((o) => a[2].toLowerCase().split(':').map((b) => b.padStart(2, '0')).join(':').startsWith(o))) out.push(a[1]);
      }
      return [...new Set(out)];
    },
    owner() { try { return ownerOf(tailnet().status); } catch { return null; } },
    readDevice: (f) => fs.readFileSync(path.join(DEVICE, f)),
    readDeviceB64: (f) => (fs.existsSync(path.join(DEVICE, f)) ? fs.readFileSync(path.join(DEVICE, f)).toString('base64') : null),
    hasAdminKey: () => fs.existsSync(sshKeyPath(name, home)),
    sshPublicKey(n) {
      const key = sshKeyPath(n, home);
      if (!fs.existsSync(key)) { fs.mkdirSync(path.dirname(key), { recursive: true, mode: 0o700 }); sh('/usr/bin/ssh-keygen', [...KEYGEN, '-C', `housesitter ${n}`, '-f', key]); }
      return fs.readFileSync(`${key}.pub`, 'utf8').trim();
    },
    // Our key into root's authorized_keys through kvmd's own API (GLKVM /api/system/ssh_key), keeping any already there; over
    // SSH with the admin password on a firmware without that call (GL.iNet's V1.5.1).
    async addKey(x) {
      const pub = this.sshPublicKey(name);
      const h = { 'X-KVMD-User': 'admin', 'X-KVMD-Passwd': secrets.get(x.refs.admin) };
      const r0 = await x.deps.request({ url: `https://${x.address}/api/system/ssh_key`, pin: x.fingerprint, headers: h });
      const existing = r0.status === 200 ? (JSON.parse(r0.body.toString('utf8')).result?.ssh_key || '') : '';
      let added = null;
      if (!existing.includes(pub)) {
        const r = r0.status === 404 ? r0 : await x.deps.request({ url: `https://${x.address}/api/system/ssh_key`, method: 'POST', pin: x.fingerprint, headers: { ...h, 'Content-Type': 'text/plain' }, body: `${[existing.trim(), pub].filter(Boolean).join('\n')}\n` });
        const key = r.status === 404 ? await x.deps.sshPassword(x, authorizeKey(pub), `${pub}\n`) : null;
        if (r.status !== 200 && key?.status !== 0) return { ok: false, detail: `could not add our SSH key through the KVM's API (HTTP ${r.status})${key ? ` or over SSH with the admin password (${key.stderr.trim().split('\n').at(-1).slice(0, 160) || `exit ${key.status}`})` : ''}; on PiKVM, add ~/.ssh/housesitter-${name}-ecdsa.pub to root's authorized_keys by hand once` };
        added = key ? 'over SSH with the admin password' : "through the KVM's API";
      }
      return { ok: true, added };
    },
    async ssh(cmd, input) { ssh ??= sshRunner(name, address, { home, run, pinAs }); return ssh(cmd, input); },
    sshOther: (other, entry, cmd) => sshRunner(other, kvmHost(entry), { home, run })(cmd),
    // root's password on GLKVM is the admin password. It reaches ssh only through SSH_ASKPASS, which reads it from the
    // secret store itself: never argv, the environment or a file.
    async sshPassword(x, cmd, input) {
      const trust = pinAs ? [...pinArgs(pinAs), '-o', 'StrictHostKeyChecking=yes', '-o', 'ControlPath=none'] : ['-o', 'StrictHostKeyChecking=accept-new'];
      const r = run('/usr/bin/ssh', ['-o', `UserKnownHostsFile=${knownHostsPath(name, home)}`, ...trust, '-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no', '-o', 'NumberOfPasswordPrompts=1', '-o', 'ConnectTimeout=8', `root@${x.address}`, cmd], {
        encoding: 'utf8', input: input ?? '', timeout: 60000,
        env: { ...process.env, SSH_ASKPASS: path.join(DEVICE, '..', 'bin', 'askpass.mjs'), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0', HOUSESITTER_ASKPASS_REF: x.refs.admin },
      });
      return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    },
    async firstRunPerson(x, pw) {
      sh('/usr/bin/pbcopy', [], { input: pw });
      sh('/usr/bin/open', [`https://${x.address}/`]);
      x.say(`    Next, its admin password. The KVM's first-run page is open. Paste (Cmd+V) into both password fields and save: the password is on the clipboard and stored at ${x.refs.admin}. Waiting up to 5 minutes…`);
      for (let i = 0; i < 30; i++) {
        if ((await this.sshPassword(x, 'true')).status === 0) { sh('/usr/bin/pbcopy', [], { input: '' }); return true; }
        await new Promise((r) => setTimeout(r, 10000));
      }
      sh('/usr/bin/pbcopy', [], { input: '' });
      return false;
    },
    async createGists(n) { return O.createGists(n, O.gistClient({ token: O.ghCliToken })); },
  };
}

export function hostIfconfig() { return spawnSync('/sbin/ifconfig', [], { encoding: 'utf8' }).stdout || ''; }
