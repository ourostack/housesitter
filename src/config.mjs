// Where housesitter keeps what it knows about your Macs, and how it reads secrets without holding them.
//
// Config: $HOUSESITTER_CONFIG, else ~/.config/housesitter/config.json. One entry per Mac:
//   { "macs": { "studio": {
//       "kvm":    { "endpoints": [{ "label": "tailnet", "url": "https://housesitter.example.ts.net" },
//                                 { "label": "home LAN", "url": "https://192.168.1.50", "fallback": true }],
//                   "tls_sha256": "AB:CD:…", "user": "admin", "admin_password": "keychain:housesitter/studio-kvm",
//                   "plug": { "kind": "shelly", "url": "http://…", "mac": "…" }, "plug_password": "keychain:housesitter/studio-kvm-plug",   // optional: a plug on the KVM's own cord (housesitter plug <mac> adopt <ip> --kvm)
//                   "ssh_key": "~/.ssh/…",  "sitter_home": "/etc/kvmd/user/housesitter" },   // both optional; ssh_key only reads the sitter (root uses ~/.ssh/housesitter-<mac>-ecdsa)
//       "mac_password": "keychain:housesitter/studio-mac",        // copied once to the sitter, sealed there
//       "user_names": ["Ada"],                                    // what the FileVault screen shows, to read it
//       "unlock_lock_screen": false,                              // or "on_request" (an agent's want-desktop) or true
//       "memory_dialog_close_via_kvm": false,                     // true: its KVM's mouse closes macOS's out-of-memory box where nothing may use Accessibility; only for the Mac it is set on
//       "second_login": "ada",                                    // optional: another account's short name, opened after a restart and left open (docs/usage.md, "Keep a second login open")
//       "power":  { "kind": "command", "cycle": "…" },            // optional: a relay of your own, or "fingerbot"; a smart plug is set up on the KVM (housesitter plug <mac> adopt)
//       "health": { "kind": "json_age", "url": "https://…/heartbeat.json", "field": "at", "max_age_min": 3 },  // or { "host", "port" }
//       "notify": { "kind": "ntfy", "url": "https://ntfy.sh/<your topic>", "email": "you@example.com" },  // or webhook; email needs an ntfy.sh account token
//       "watched_by": { "url": "https://hc-ping.com/<uuid>" },    // a dead man's switch for the KVM, pinged every look
//       "watch": { "by": "adas-mac-studio" },                     // the Mac's own hostname: it checks in with its KVM as this, and every command takes it as the Mac's name
//       "outbox": { "gist": "…", "inbox": "…", "token": "keychain:housesitter/studio-outbox" },
//       "tailscale": { "tag": "tag:kvm", "hostname": "housesitter", "authkey": "keychain:housesitter/tailnet-kvm" },
//       "controllers": ["aris-mac-mini", "laptop"] } } }          // the Macs that each hold the KVM's admin password and a root key; doctor asks each one whether its key and password get in (housesitter controller add)
//
//   "peer": { "user": "…", "standing_auth": { "by": "Ari", "on": "2026-11-20", "ops": ["root-key", "seal-secret", "signin"], "quote": "…" } }  // housesitter peer authorize
//
// Top level: "agent": "slugger" names the agent that owns this Mac and hears what Housesitter finds on it (without it: ouroboros).
// "prompt_delivery": { "protocol": "housesitter-prompt/1", "program": ["/absolute/path/to/existing-authorized-recipient"] }
// routes prompt work without granting rights. The recipient must confirm same-turn access and durable idempotent admission.
// Top level: "keep_app_open": true keeps the Copilot app open on this Mac: the heartbeat opens it whenever it is not running, at login included.
// Top level: "deploy": { "keep_releases": "all" } keeps every installed release of each tool on this Mac instead of three.
// Top level, beside "macs": "disk_prune": { "floor_gib": 310, "keep_unsaved": true, "safe_mode": true, "unlisted_session_quiet_hours": 48, "prune_worktree_pools": false, "prune_user_temp": false, "share_worktree_files": false, "compress_idle_sessions": false }, this host's disk-prune floor and whether a worktree with
// unsaved work (and "safe_mode": only regenerable caches, compressed histories and logs, and verified landed worktrees; ignored files such as .env or notes included) is kept instead of saved under ~/AgentBundles (other hosts keep the defaults); and "launchd_disabled": ["<label>", …], the launchd jobs `housesitter hold` keeps off.
// "disk_prune": { "hygiene": { "enabled": true, "quiet_hours": 2, "session_idle_hours": 6, "gh_lookups": 10, "branch_gh_lookups": 25, "worktrees_per_pass": 100, "branches_per_pass": 500,
// "archives_per_pass": 20, "flag_only": false, "budget_minutes": 5, "resting_budget_minutes": 15 } } tunes the worktree-hygiene stage every disk-prune pass runs (safe mode included); see worktree-hygiene.mjs.
//
// Secret references (never the secret itself): keychain:<service>[/<account>] (macOS Keychain), env:<NAME>,
// file:<path>. A secret is read when it's needed and passed on in a request body or on stdin, never in argv.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function configPath(env = process.env, home = os.homedir()) {
  return env.HOUSESITTER_CONFIG || path.join(home, '.config', 'housesitter', 'config.json');
}

export function loadConfig(file = configPath()) {
  if (!fs.existsSync(file)) return { macs: {} };
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { macs: {}, ...j };
}

// A config another tool writes says so in `_generated`, and that tool replaces what is saved here.
export function saveConfig(cfg, file = configPath()) {
  if (cfg._generated) console.error(`housesitter: this change to ${file} will be lost, so make it at the source too: the file is ${cfg._generated}`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.new`, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
}

export const macHost = (s) => String(s).toLowerCase().replace(/\.(local|[a-z0-9-]+\.ts\.net)\.?$/, '');

// A Mac answers to its config name, its hostname (watch.by) and that hostname's .local and tailnet forms. Returns the
// config name, or `name` unchanged when no Mac, or more than one, answers to it.
export function macName(name, cfg = loadConfig()) {
  const found = Object.hasOwn(cfg.macs, name) ? [] : Object.keys(cfg.macs).filter((k) => macHost(cfg.macs[k].watch?.by ?? k) === macHost(name));
  return found.length === 1 ? found[0] : name;
}

export function macConfig(asked, cfg = loadConfig()) {
  const name = macName(asked, cfg);
  if (!Object.hasOwn(cfg.macs, name)) {
    const known = Object.entries(cfg.macs).map(([k, m]) => `${k} (${m.watch?.by || 'to use its hostname, set its watch.by'})`);
    throw Object.assign(new Error(`no Mac called "${asked}" in ${configPath()}. Fix: ${known.length ? `name one of the Macs in the config: ${known.join(', ')}; or ` : ''}add it: housesitter adopt <mac> --address <kvm ip>`), { code: 'input-invalid' });
  }
  const m = cfg.macs[name];
  return { name, ...m, kvm: { user: 'admin', endpoints: [], ...(m.kvm || {}) } };
}

export function updateMac(name, fn, file = configPath()) {
  const cfg = loadConfig(file);
  cfg.macs[name] = cfg.macs[name] || {};
  fn(cfg.macs[name]);
  saveConfig(cfg, file);
  return cfg.macs[name];
}

// ---------- secrets ----------

export function parseRef(ref) {
  const m = String(ref || '').match(/^(keychain|env|file):(.+)$/);
  if (!m) throw new Error(`not a secret reference: "${ref}" (use keychain:<service>[/<account>], env:<NAME> or file:<path>)`);
  if (m[1] === 'keychain') { const [service, ...rest] = m[2].split('/'); return { kind: 'keychain', service, account: rest.join('/') || null }; }
  return { kind: m[1], value: m[2] };
}

export function secretStore({ run = spawnSync, env = process.env, read = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  const sec = (args, opts = {}) => run('/usr/bin/security', args, { encoding: 'utf8', timeout: 15000, ...opts });
  return {
    get(ref) {
      if (!ref) return null;
      const r = parseRef(ref);
      if (r.kind === 'env') return env[r.value] || null;
      if (r.kind === 'file') { try { return read(r.value.replace(/^~(?=\/)/, os.homedir())).replace(/\n$/, '') || null; } catch { return null; } }
      const out = sec(['find-generic-password', '-s', r.service, ...(r.account ? ['-a', r.account] : []), '-w']);
      return out.status === 0 ? String(out.stdout).replace(/\n$/, '') : null;
    },
    has(ref) { return this.get(ref) != null; },
    // Whether it is there: null when this session can't tell. Over SSH macOS can keep the Keychain shut (exit 36), which is
    // not a missing item (exit 44).
    look(ref) {
      if (ref && parseRef(ref).kind !== 'keychain') return this.has(ref);
      const { service, account } = parseRef(ref);
      const { status } = sec(['find-generic-password', '-s', service, ...(account ? ['-a', account] : []), '-w']);
      return status === 0 ? true : status === 44 ? false : null;
    },
    // Keychain only. `security -i` reads the command on stdin, so the value never shows in this process's argv.
    set(ref, value) {
      const r = parseRef(ref);
      if (r.kind !== 'keychain') throw new Error(`can only store into the Keychain, not ${r.kind}:`);
      if (/["\n\\]/.test(value)) throw new Error('refusing to store a value with quotes, backslashes or newlines');
      const out = sec(['-i'], { input: `add-generic-password -U -s "${r.service}" -a "${r.account || os.userInfo().username}" -w "${value}"\n` });
      if (out.status !== 0) throw new Error(`keychain: ${String(out.stderr).trim()}`);
    },
  };
}
