// Talk to the sitter (device/sitter.py on the KVM): its status, and the actions only it may take (unlock, power).
// Two routes, tried in order: SSH to the KVM (LAN or tailnet; root, its own key and known_hosts) and the outbox
// (GitHub gists, from anywhere). Both run the same handler on the sitter, with the same rate limits.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { secretStore } from './config.mjs';
import * as O from './outbox.mjs';
import { replyState } from './watchdog.mjs';

export const DIR = '/etc/kvmd/user/housesitter';

export const sshKeyPath = (name, home = os.homedir()) => path.join(home, '.ssh', `housesitter-${name}-ecdsa`);
export const knownHostsPath = (name, home = os.homedir()) => path.join(home, '.ssh', `housesitter-${name}-known_hosts`);

export function kvmHost(mac) {
  const e = mac.kvm?.endpoints?.[0];
  return e ? new URL(e.url).hostname : null;
}

// To find out whether one key gets in: only that key (not ssh-agent's, nor a connection already open), and only to the pinned KVM.
export const checkArgs = (key, knownHosts, alias = null) => [...(alias ? ['-o', `HostKeyAlias=${alias}`] : []), '-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', 'ControlPath=none', '-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR'];

// Root SSH to the KVM with housesitter's own key. Returns run(cmd, input) -> { status, stdout, stderr }.
export function sshRunner(name, address, { run = spawnSync, home = os.homedir(), key = null, check = false } = {}) {
  // No address (a Mac whose config has only an outbox, as on a second Mac while the controller is down): ssh would try a
  // host called "null". Say so, and name what still reaches the sitter.
  if (!address) return async () => ({ status: 255, stdout: '', stderr: `no KVM address for ${name} in this Mac's config, so nothing here can reach it over SSH (housesitter adopt records one). Through the outbox: housesitter status ${name}, housesitter screenshot ${name}` });
  const args = check ? checkArgs(key || sshKeyPath(name, home), knownHostsPath(name, home)) : ['-i', key || sshKeyPath(name, home), '-o', `UserKnownHostsFile=${knownHostsPath(name, home)}`, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR'];
  return async (cmd, input) => {
    const r = run('/usr/bin/ssh', [...args, `root@${address}`, cmd], { encoding: 'utf8', input: input ?? '', timeout: 120000, maxBuffer: 64 << 20 });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
}

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function sitterClient(mac, { deps = {} } = {}) {
  const store = deps.secrets || secretStore();
  const routes = [];
  const host = kvmHost(mac);
  const key = mac.kvm?.ssh_key ? mac.kvm.ssh_key.replace(/^~(?=\/)/, os.homedir()) : sshKeyPath(mac.name);
  const dir = mac.kvm?.sitter_home || DIR;
  if (deps.ssh || (host && fs.existsSync(key))) {
    const sh = deps.ssh || sshRunner(mac.name, host, { key });
    routes.push({
      via: `ssh ${host}`,
      async status() { const r = await this.op('status'); return r.ok ? r.result : null; },
      // No JSON when there are no args: a watch-only key lets through `do status` exactly, so doctor sees the sitter.
      async op(op, args = {}) {
        const r = await sh(`${dir === DIR ? '' : `HOUSESITTER_HOME=${quote(dir)} `}python3 ${dir}/sitter.py do ${op}${Object.keys(args).length ? ` ${quote(JSON.stringify(args))}` : ''}`);
        try { return JSON.parse(String(r.stdout).trim().split('\n').at(-1)); } catch { return { ok: false, code: 'action-failed', result: `no answer over SSH (${String(r.stderr).trim().slice(0, 160) || `exit ${r.status}`})` }; }
      },
    });
  }
  if (mac.outbox?.gist) {
    const gh = deps.gh || O.gistClient({ token: () => (mac.outbox.token && store.get(mac.outbox.token)) || O.ghCliToken() });
    routes.push({
      via: 'outbox (GitHub)',
      status: () => O.readStatus(mac.name, mac.outbox, gh),
      async op(op, args = {}) { const { files, ...r } = await O.send(mac.name, mac.outbox, gh, op, args, { timeoutMs: op === 'observe_screen' ? 100000 : op === 'screenshot' ? 45000 : op === 'unlock' || op === 'want_desktop' ? 75000 : op === 'revive' ? 60000 : 20000, ...(deps.sendOpts || {}) }); return { ...r, files }; },
    });
  }
  return {
    routes,
    async status() {
      const errors = [];
      for (const r of routes) {
        try {
          const s = await r.status();
          if (!s) { errors.push(`${r.via}: no status yet`); continue; }
          if (s.agent) {
            const now = (deps.now || Date.now)();
            const at = s.agent.at ?? s.at;
            const maxAge = r.via.startsWith('outbox') ? ((mac.outbox.beat_min || 10) + 1) * 60000 : 3 * (s.interval_sec || 60) * 1000;
            // A delayed copy cannot establish either a recovery or a new stall.
            const state = Number.isSafeInteger(at) && at <= now && now - at <= maxAge ? replyState(s.agent, now) : 'stale';
            return { via: r.via, status: { ...s, agent: { ...s.agent, state } } };
          }
          return { via: r.via, status: s };
        } catch (e) { errors.push(`${r.via}: ${e.message}`); }
      }
      return { via: null, status: null, errors };
    },
    async op(op, args) {
      if (!routes.length) return { ok: false, code: 'action-unavailable', result: `no route to ${mac.name}'s sitter (housesitter adopt sets up SSH; --outbox adds the GitHub route)` };
      let last = null;
      for (const r of routes) {
        try { const rep = await r.op(op, args); if (rep.code !== 'timeout') return { ...rep, via: r.via }; last = { ...rep, via: r.via }; } catch (e) { last = { ok: false, code: 'action-failed', result: e.message, via: r.via }; }
      }
      return last;
    },
  };
}

export function ageText(ms) { const s = Math.round(ms / 1000); return s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`; }

export function replyItem(agent, now) {
  if (!agent) return null;
  const { state, pending, oldest_at, last_wake_at } = agent;
  const facts = Object.entries({ daemon: agent.daemon, watcher: agent.watcher })
    .filter(([, running]) => typeof running === 'boolean').map(([name, running]) => `${name} ${running ? 'running' : 'stopped'}`);
  if (facts.length && agent.processes_at) facts.push(`checked ${ageText(now - agent.processes_at)} ago`);
  if (last_wake_at) facts.push(`last wake ${ageText(now - last_wake_at)} ago`);
  if (state === 'stalled') {
    if (agent.last_turn_at) facts.push(`last turn ${ageText(now - agent.last_turn_at)} ago`);
    if (agent.last_reply_at) facts.push(`last reply ${ageText(now - agent.last_reply_at)} ago`);
  }
  const note = state === 'idle' ? 'no replies due' : state === 'stale' ? 'reply status is stale'
    : state === 'waiting' || state === 'stalled' ? `${pending} unanswered, oldest ${ageText(now - oldest_at)}${state === 'stalled' ? ' (overdue)' : ''}`
    : 'reply status unknown';
  const dot = state === 'stalled' || state === 'stale' || agent.daemon === false || agent.watcher === false ? 'bad' : state === 'unknown' ? 'warn' : 'ok';
  return { dot, text: `KVM agent: ${[note, ...facts].join(' · ')}` };
}

export function describeStatus(name, st, now = Date.now()) {
  if (!st) return `${name}: the sitter has not written a status yet`;
  const o = st.obs || {};
  const signs = Object.entries(o).filter(([k, v]) => v != null && !k.endsWith('_error')).map(([k, v]) => `${k}=${v}`).join(' ');
  const can = Object.entries(st.can || {}).filter(([, v]) => v).map(([k]) => k).join(', ') || 'nothing';
  const ts = st.tailnet?.name ? `\n  tailnet: ${st.tailnet.name} (${st.tailnet.state})` : '';
  const replies = replyItem(st.agent, now);
  return `${name} is ${st.state}${st.since ? ` since ${new Date(st.since).toLocaleString()}` : ''} (seen by its sitter ${ageText(now - st.at)} ago)\n  signs: ${signs || 'none'}\n  it can: ${can}${ts}${replies ? `\n  ${replies.text}` : ''}`;
}
