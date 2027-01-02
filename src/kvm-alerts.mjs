// Read-only facts for status and doctor. A check-in says who looked, not where that job sends messages.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAgent } from './agent-health.mjs';
import { configPath, macHost, macName } from './config.mjs';
import * as Plug from './kvm-plug.mjs';
import { agentPath, readJson } from './recovery.mjs';
import { kvmHost } from './sitter.mjs';
import * as Watch from './watch.mjs';

export const silentKvmsPath = () => path.join(path.dirname(configPath()), 'silent-kvms.json');

const recent = (at, now) => Number.isSafeInteger(at) && at > 0 && at <= now && now - at < 180000;
const safeName = (s) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s);
export const destination = (n) => {
  // watch-kvm posts ntfy messages. Only the sitter sends a webhook's JSON body.
  if (n?.kind !== 'ntfy' || typeof n.url !== 'string' || !URL.canParse(n.url)) return null;
  const url = new URL(n.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname === '/') return null;
  return n.kind;
};

function conflicts(mac, sit) {
  const st = sit?.status;
  if (mac.name && st?.name && st.name !== mac.name) return true;
  const host = kvmHost(mac);
  const reported = st?.tailnet?.name;
  return Boolean(host?.endsWith('.ts.net') && reported && reported !== host);
}

export function currentStatus(mac, sit, now) {
  const status = sit?.status;
  if (!status || status.name !== mac.name || conflicts(mac, sit) || !Number.isSafeInteger(status.at) || status.at <= 0 || status.at > now) return false;
  const window_ms = sit.via === 'outbox (GitHub)' ? ((mac.outbox?.beat_min ?? 10) + 1) * 60000 : undefined;
  return Watch.fresh({ status, window_ms }, now).ok;
}

export function targetKvm(mac, sit, now = Date.now()) {
  if (conflicts(mac, sit)) return null;
  const host = kvmHost(mac);
  if (host?.endsWith('.ts.net')) return host;
  return currentStatus(mac, sit, now) ? sit.status.tailnet?.name : null;
}

export function startupFacts(st, automatic) {
  const skip = automatic === true && st && st.state !== 'filevault' && !['filevault', 'login'].includes(st.obs?.screen) && !st.setup && !st.obs?.booting;
  return { skip_boot_advice: Boolean(skip) };
}

export function localChecks({ mac, cfg, here, sit, now = Date.now() }, {
  run = spawnSync, platform = process.platform, user, installed = (label) => fs.existsSync(agentPath(label)),
  plugState = Plug.loadState, watchState = Watch.loadState,
} = {}) {
  const { name } = mac;
  if (platform !== 'darwin' || !safeName(name) || conflicts(mac, sit)) return {};
  const matches = Object.entries(cfg.macs).filter(([key, m]) => macHost(m?.watch?.by ?? key) === macHost(here));
  const own = matches.length === 1 && matches[0][0] === name && macName(here, cfg) === name && currentStatus(mac, sit, now);
  const read = (file, args) => run(file, args, { encoding: 'utf8', timeout: 2000 });
  const value = (file, args) => {
    const r = read(file, args);
    return r.status === 0 ? r.stdout.trim() : '';
  };
  const facts = {};
  if (typeof cfg.fleet?.tell === 'string' && cfg.fleet.tell.trim()) facts.fleet = { scheduled: null };
  if (own && value('/usr/bin/fdesetup', ['status']) === 'FileVault is Off.') {
    const login = value('/usr/bin/defaults', ['read', '/Library/Preferences/com.apple.loginwindow', 'autoLoginUser']);
    facts.automatic = Boolean(login && !/^(root$|guest$|loginwindow$|_)/i.test(login) && login === (user ?? os.userInfo().username) && login === value('/usr/bin/stat', ['-f', '%Su', '/dev/console']));
  }
  if (configPath() !== configPath({})) return facts; // launchd doesn't inherit a shell's config override
  const watch = Watch.agentLabel(name), plug = Plug.jobLabel(name);
  const notify = destination(mac.notify);
  // watch-kvm uses the primary SSH address and default key, never the status command's LAN fallback or custom key.
  const host = kvmHost(mac);
  const ssh = host && sit?.via === `ssh ${host}` && !mac.kvm?.ssh_key;
  const outbox = sit?.via === 'outbox (GitHub)' && mac.outbox?.gist && /^keychain:.+/.test(mac.outbox.token);
  const canWatch = own && notify && (ssh || outbox) && !sit.status.setup;
  if (!canWatch && !installed(watch) && !mac.kvm?.plug && !facts.fleet) return facts;
  const gui = `gui/${process.getuid()}`;
  const disabled = value('/bin/launchctl', ['print-disabled', gui]);
  if (!disabled) return facts;
  const job = (label) => {
    if (cfg.launchd_disabled?.includes(label) || disabled.includes(`"${label}" => disabled`) || disabled.includes(`"${label}" => true`)) return null;
    const r = read('/bin/launchctl', ['print', `${gui}/${label}`]);
    if (r.status === 113 && !installed(label)) return false; // launchd: no such service
    if (r.status !== 0) return null;
    const a = parseAgent(r.stdout);
    if (!a.loaded || !a.runs || (!a.running && a.exit !== 0)) return null;
    return r.stdout.match(/^\targuments = \{([\s\S]*?)^\t\}/m)?.[1].trim().split(/\n\s*/) ?? null;
  };
  const args = job(watch);
  if (facts.fleet) {
    const check = job('bot.ouro.housesitter.check-in');
    facts.fleet.scheduled = check === null ? null : Boolean(check && check[2] === 'fleet' && check[3] === 'check-in' && check.includes('--quiet'));
  }
  facts.canInstall = Boolean(canWatch && args === false);
  if (args && args[2] === 'watch-kvm' && args[3] === name && args.includes('--once') && !args.includes('--test')) {
    const state = watchState(Watch.statePath(name));
    const at = state?.last_check_at;
    if (recent(at, now)) facts.watch = { at, notify, local: true, last_alert_failed: /^(failed:|no notify target)/.test(state.last_result) };
  }
  if (mac.kvm?.plug) {
    const p = job(plug);
    const at = plugState(Plug.statePath(name)).last_look_at;
    if (p && p[2] === 'plug' && p[3] === name && p[4] === 'watch' && p.includes('--kvm') && recent(at, now)) {
      const agent = p.includes('--agent') ? p[p.indexOf('--agent') + 1] : cfg.agent || 'ouroboros';
      facts.plug = { at, agent: safeName(agent) ? agent : null };
    }
  }
  return facts;
}

export function alertFacts({ mac = {}, sit, local = {}, peers = null, now = Date.now() }) {
  if (conflicts(mac, sit)) return { mac: null, external: false, peers: null, plug: null, install: false };
  const st = sit?.status;
  const w = st?.watcher;
  const reported = w && { by: safeName(w.by) ? w.by : null, at: Number.isSafeInteger(w.at) && w.at > 0 && w.at <= now ? w.at : null, notify: null };
  const watch = local.watch ?? reported;
  const probe = st?.probes?.watched_by ?? st?.probes?.heartbeat;
  const configured = Boolean(mac.watched_by?.url || mac.heartbeat?.url);
  const external = currentStatus(mac, sit, now) && typeof probe === 'boolean' ? probe : null;
  const plug = local.plug ?? null;
  let fleet = null;
  if (local.fleet) {
    const active = local.fleet.scheduled && peers?.some((p) => p.check_in_at) ? true : local.fleet.scheduled === false ? false : null;
    const target = targetKvm(mac, sit, now);
    // The ledger records a successful send, not the recipient's identity, acknowledgment or time of receipt.
    const ledger = target && peers?.some((p) => p.silent) ? readJson(silentKvmsPath()) : null;
    const recorded = ledger && typeof ledger === 'object' && !Array.isArray(ledger) ? typeof ledger[target] === 'string' && !!ledger[target] : null;
    fleet = { configured: true, scheduled: local.fleet.scheduled, active, send_recorded: recorded };
  }
  const install = Boolean(local.canInstall && !watch && !(external ?? configured) && !plug && !fleet?.active && !peers?.some((p) => p.app !== false));
  return { mac: watch ? { ...watch, fresh: recent(watch.at, now) } : null, external, external_configured: configured, peers, plug, fleet, install };
}
