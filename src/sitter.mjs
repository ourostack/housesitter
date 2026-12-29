// Talk to the sitter (device/sitter.py on the KVM): its status, and the actions only it may take (unlock, power).
// Two routes, tried in order: SSH to the KVM (LAN or tailnet; root, its own key and known_hosts) and the outbox
// (GitHub gists, from anywhere). Both run the same handler on the sitter, with the same rate limits.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { isIPv4 } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { secretStore } from './config.mjs';
import { tail } from './fleet-run.mjs';
import * as O from './outbox.mjs';
import { oomResponse, replyState } from './watchdog.mjs';

export const DIR = '/etc/kvmd/user/housesitter';

export const sshKeyPath = (name, home = os.homedir()) => path.join(home, '.ssh', `housesitter-${name}-ecdsa`);
export const knownHostsPath = (name, home = os.homedir()) => path.join(home, '.ssh', `housesitter-${name}-known_hosts`);

export function kvmHost(mac) {
  const e = mac.kvm?.endpoints?.[0];
  return e && URL.canParse(e.url) ? new URL(e.url).hostname.replace(/\.ts\.net\.$/, '.ts.net') : null;
}

// To find out whether one key gets in: only that key (not ssh-agent's, nor a connection already open), and only to the pinned KVM.
export const checkArgs = (key, knownHosts, alias = null) => [...(alias ? ['-o', `HostKeyAlias=${alias}`] : []), '-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', 'ControlPath=none', '-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR'];

export const pinArgs = (alias) => ['-o', `HostKeyAlias=${alias}`, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'VerifyHostKeyDNS=no', '-o', 'KnownHostsCommand=none', '-o', 'UpdateHostKeys=no'];

// Root SSH to the KVM with housesitter's own key. Returns run(cmd, input) -> { status, stdout, stderr }.
export function sshRunner(name, address, { run = spawnSync, home = os.homedir(), key = null, check = false, pinAs = null } = {}) {
  // No address (a Mac whose config has only an outbox, as on a second Mac while the controller is down): ssh would try a
  // host called "null". Say so, and name what still reaches the sitter.
  if (!address) return async () => ({ status: 255, stdout: '', stderr: `no KVM address for ${name} in this Mac's config, so nothing here can reach it over SSH (housesitter adopt records one). Through the outbox: housesitter status ${name}, housesitter screenshot ${name}` });
  const args = check || pinAs ? checkArgs(key || sshKeyPath(name, home), knownHostsPath(name, home)) : ['-i', key || sshKeyPath(name, home), '-o', `UserKnownHostsFile=${knownHostsPath(name, home)}`, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR'];
  if (pinAs) args.push(...pinArgs(pinAs));
  return async (cmd, input) => {
    const r = run('/usr/bin/ssh', [...args, `root@${address}`, cmd], { encoding: 'utf8', input: input ?? '', timeout: 120000, maxBuffer: 64 << 20 });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', ...(r.error ? { error: r.error } : {}) };
  };
}

function lanFallback(mac, primary) {
  if ((mac.location ?? 'home') !== 'home' || !primary?.endsWith('.ts.net')) return null;
  for (const e of mac.kvm.endpoints.slice(1)) {
    if (e?.fallback !== true || !URL.canParse(e.url)) continue;
    const u = new URL(e.url);
    if (u.protocol === 'https:' && !u.username && !u.password && !u.port && isIPv4(u.hostname) &&
        /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(u.hostname)) return u.hostname;
  }
  return null;
}

const findHost = (file, host, run) => run('/usr/bin/ssh-keygen', ['-F', host, '-f', file], { encoding: 'utf8', timeout: 5000 });

// A successful HostKeyAlias check identifies the key only when the alias has one distinct pin.
// Let OpenSSH match hashed names too, but never turn a wildcard, CA or revocation into a host key.
function hostPin(file, host, run) {
  const { status, stdout, stderr } = findHost(file, host, run);
  if (status === 1 && !stdout && !stderr) return null;
  if (status !== 0 || stderr || !stdout) return false;
  const keys = new Set();
  for (const line of stdout.split('\n')) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const [hosts, type, key] = line.trim().split(/\s+/);
    if (!hosts.startsWith('|1|') && !hosts.toLowerCase().split(',').includes(host)) return false;
    if (!type || !key) return false;
    keys.add(`${type} ${key}`);
  }
  return keys.size === 1 ? [...keys][0] : false;
}

// A previous adopt may already have made an unpinned name the only route away from home.
// Use the saved LAN address as a key lookup, never as a second connection.
export function adoptionPin(name, address, mac, { home, run = spawnSync } = {}) {
  const file = knownHostsPath(name, home);
  const host = address.toLowerCase().replace(/\.$/, '');
  if (!host.endsWith('.ts.net')) return mac.kvm?.tls_sha256 || fs.existsSync(file) ? host : null;
  const fallback = mac.kvm?.endpoints?.find((e) => e.fallback === true);
  const lan = fallback && new URL(fallback.url).hostname;
  const primary = hostPin(file, host, run);
  const local = lan ? hostPin(file, lan, run) : null;
  if (primary === false || local === false || (!primary && !local) || (primary && local && primary !== local)) {
    throw new Error(`cannot verify the SSH host key for ${name}'s KVM. Check the saved LAN and tailnet pins, then run housesitter adopt ${name} again`);
  }
  return primary ? host : lan;
}

export async function pinHost(name, from, to, { home, run = spawnSync } = {}) {
  const file = knownHostsPath(name, home);
  if (!fs.existsSync(file)) return false;
  const before = fs.readFileSync(file);
  const key = hostPin(file, from, run);
  if (!key) return false;
  const existing = hostPin(file, to, run);
  if (existing !== null && existing !== key) return false;
  // Check the new address itself, without a HostName override or a fallback to the LAN.
  const ssh = sshRunner(name, to, { home, pinAs: from, run: (bin, args, opts) => run(bin, ['-F', '/dev/null', ...args], opts) });
  if ((await ssh('true')).status !== 0 || !before.equals(fs.readFileSync(file))) return false;
  if (!existing) fs.appendFileSync(file, `${before.at(-1) === 10 ? '' : '\n'}${to} ${key}\n`, { mode: 0o600 });
  return true;
}

// Older adoptions pinned only the LAN address. Select one pin before either connection.
function pinnedName(name, primary, lan, home, run) {
  for (const host of [primary, lan]) {
    const p = findHost(knownHostsPath(name, home), host, run);
    if (p.status === 0) return host;
    if (p.status !== 1 || p.stdout || p.stderr) break;
  }
  throw Object.assign(new Error(`cannot verify the pinned SSH host key for ${name}'s KVM; check housesitter doctor ${name}`), { code: 'action-unavailable' });
}

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function statusError(error) {
  const text = typeof error === 'string' ? error : error?.message || 'status read failed';
  const headers = text.replace(/(["']?\b[A-Za-z0-9_-]*authorization[A-Za-z0-9_-]*["']?[ \t]*[:=][ \t]*)[A-Za-z][A-Za-z0-9_-]*[ \t]+[^\r\n]*/gi, '$1[redacted]');
  const scrubbed = headers.replace(/(["']?\b[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|auth[-_]?key|authorization)[A-Za-z0-9_-]*["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|(?:Basic|Bearer)\s+\S+|\S+)/gi, '$1[redacted]');
  return tail(scrubbed, { lines: Infinity, chars: Infinity })
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
    .replace(/(["'])(?:[A-Za-z]:[\\/]|~?\/)[^\r\n]*?\1(?=:[ \t]|[ \t]*(?:not accessible\b|->|$))/gm, '[path]')
    // A secret gist's request path is private; its HTTP status is the failure reason.
    .replace(/(\bGitHub [A-Z]+ )\/[^\r\n]*?(?= -> HTTP \d{3}\b)/g, '$1[path]')
    .replace(/(?:[A-Za-z]:[\\/]|~?\/)[^\r\n]*(?=:\s)/g, '[path]')
    .replace(/(?:[A-Za-z]:[\\/]|~?\/)[^\r\n]*?(?=\s+(?:not accessible\b|E[A-Z][A-Z0-9_]+\b)|$)/gm, '[path]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[address]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) || 'status read failed';
}

function failedStatus(mac, errors) {
  const configured = Boolean(mac.kvm?.endpoints?.length || (mac.kvm?.ssh_key != null && mac.kvm.ssh_key !== '') || mac.outbox?.gist);
  errors = errors.map(statusError);
  return { via: null, status: null, errors, reading: {
    state: configured ? 'unknown' : 'unconfigured', errors,
    next: `housesitter ${configured ? 'doctor' : 'adopt'} ${mac.name}`,
  } };
}

function sshStatusError(reply) {
  if (reply.stderr || reply.error) return statusError(reply.stderr || reply.error);
  try {
    const body = JSON.parse(String(reply.stdout).trim().split('\n').at(-1));
    if (body?.ok === false && typeof body.result === 'string') return statusError(body.result);
  } catch { /* A failed process can supply a reason, never a successful reading. */ }
  return `SSH exited ${reply.status}`;
}

// Keep construction failures as unknown readings too, rather than losing them at each CLI caller.
export async function readSitterStatus(mac, options) {
  try { return await sitterClient(mac, options).status(); }
  catch (e) { return failedStatus(mac, [e]); }
}

function sitterCommand(mac, op, args = {}) {
  const dir = mac.kvm?.sitter_home || DIR;
  return `${dir === DIR ? '' : `HOUSESITTER_HOME=${quote(dir)} `}python3 ${dir}/sitter.py do ${op}${Object.keys(args).length ? ` ${quote(JSON.stringify(args))}` : ''}`;
}

export function pinnedSsh(mac, { run = spawnSync, home, key } = {}) {
  const primary = kvmHost(mac);
  const lan = lanFallback(mac, primary);
  const status = sitterCommand(mac, 'status');
  return async (cmd, input) => {
    if (!lan) return sshRunner(mac.name, primary, { run, home, key, pinAs: primary })(cmd, input);
    const pinAs = pinnedName(mac.name, primary, lan, home, run);
    const ssh = (host) => sshRunner(mac.name, host, { run, home, key, pinAs });
    // Only the read can change routes. A watch key permits precisely this command, with no JSON or input.
    const p = await ssh(primary)(status);
    const fallback = p.status === 255 && !p.stdout && ['Operation timed out', 'Connection timed out']
      .some((why) => p.stderr.trim() === `ssh: connect to host ${primary} port 22: ${why}`);
    const host = fallback ? lan : primary;
    const probe = fallback ? await ssh(lan)(status) : p;
    if (probe.status !== 0) return { ...probe, stdout: '', stderr: sshStatusError(probe), via: `ssh ${host}${fallback ? ' (fallback)' : ''}` };
    let reply;
    try { reply = JSON.parse(probe.stdout.trim().split('\n').at(-1)); }
    catch { return { status: 1, stdout: '', stderr: 'no valid status from the pinned KVM' }; }
    if (reply?.ok === false) return { status: 1, stdout: '', stderr: statusError(reply.result), via: `ssh ${host}${fallback ? ' (fallback)' : ''}` };
    if (reply?.ok !== true || reply.result?.name !== mac.name) return { status: 1, stdout: '', stderr: 'the pinned KVM did not confirm the requested Mac; check the pairing' };
    if (cmd === status) return { ...probe, via: `ssh ${host}${fallback ? ' (fallback)' : ''}` };
    return ssh(host)(cmd, input);
  };
}

export function sitterClient(mac, { deps = {} } = {}) {
  const store = deps.secrets || secretStore();
  const routes = [];
  const host = kvmHost(mac);
  if (mac.kvm?.endpoints?.length && !host) throw new Error('invalid KVM endpoint URL; check the configured address');
  if (mac.kvm?.ssh_key != null && typeof mac.kvm.ssh_key !== 'string') throw new Error('the configured SSH key must be a path');
  const key = mac.kvm?.ssh_key ? mac.kvm.ssh_key.replace(/^~(?=\/)/, os.homedir()) : sshKeyPath(mac.name);
  if (deps.ssh || (host && fs.existsSync(key))) {
    const sh = deps.ssh || sshRunner(mac.name, host, { key, run: deps.run });
    const read = !deps.ssh && host?.endsWith('.ts.net') ? pinnedSsh(mac, { key, run: deps.run }) : sh;
    routes.push({
      via: `ssh ${host}`,
      async status(reportVia) {
        const r = await this.op('status');
        if (r.via) reportVia?.(r.via);
        if (r.ok !== true) throw new Error(statusError(r.result));
        if (r.result == null) return null;
        return r.result;
      },
      // No JSON when there are no args: a watch-only key lets through `do status` exactly, so doctor sees the sitter.
      async op(op, args = {}) {
        const send = op === 'status' && !Object.keys(args).length ? read : sh;
        const r = await send(sitterCommand(mac, op, args));
        if (op === 'status' && r.status !== 0) return { ok: false, code: 'action-failed', result: sshStatusError(r), via: r.via || this.via };
        try { return { ...JSON.parse(String(r.stdout).trim().split('\n').at(-1)), via: r.via || this.via }; }
        catch {
          if (op === 'status') return { ok: false, code: 'action-failed', result: statusError(r.stderr || r.error || (String(r.stdout || '').trim() ? 'invalid JSON reply over SSH' : 'empty SSH reply')), via: r.via || this.via };
          return { ok: false, code: 'action-failed', result: `no answer over SSH (${String(r.stderr).trim().slice(0, 160) || `exit ${r.status}`})` };
        }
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
        let via = r.via;
        try {
          const s = await r.status((route) => { via = route; });
          if (s == null) { errors.push(`${via}: no status yet`); continue; }
          if (typeof s !== 'object' || Array.isArray(s) || typeof s.state !== 'string' || !s.state) throw new Error('invalid sitter status');
          const now = (deps.now || Date.now)();
          const status = { ...s };
          if (s.agent) {
            const at = s.agent.at ?? s.at;
            const maxAge = r.via.startsWith('outbox') ? ((mac.outbox.beat_min || 10) + 1) * 60000 : 3 * (s.interval_sec || 60) * 1000;
            // A delayed copy cannot establish either a recovery or a new stall.
            const state = Number.isSafeInteger(at) && at <= now && now - at <= maxAge ? replyState(s.agent, now) : 'stale';
            status.agent = { ...s.agent, state };
          }
          const last = s.oom?.kills?.at(-1);
          if (last) status.oom = { ...s.oom, agent_response: oomResponse(status.agent, last.at, now) };
          return { via, status };
        } catch (e) { errors.push(`${via}: ${statusError(e)}`); }
      }
      if (!routes.some((r) => r.via.startsWith('ssh')) && (host || mac.kvm?.ssh_key)) errors.push(host
        ? 'no usable SSH route: the configured SSH key is unavailable on this controller'
        : 'no KVM address configured for SSH');
      return failedStatus(mac, errors);
    },
    async op(op, args) {
      if (!routes.length) return { ok: false, code: 'action-unavailable', result: `no route to ${mac.name}'s sitter (housesitter adopt sets up SSH; --outbox adds the GitHub route)` };
      let last = null;
      for (const r of routes) {
        try {
          const rep = await r.op(op, args);
          const via = r.via.startsWith('ssh') && rep.via ? rep.via : r.via;
          if (rep.code !== 'timeout') return { ...rep, via };
          last = { ...rep, via };
        } catch (e) { last = { ok: false, code: 'action-failed', result: e.message, via: r.via }; }
      }
      return last;
    },
  };
}

export function ageText(ms) { const s = Math.round(ms / 1000); return s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`; }

export function tailscaledItem(service, now) {
  if (!service) return null;
  const { state, checked_at: at, last_start: last } = service;
  const checked = Number.isSafeInteger(at) && at > 0 && at <= now;
  const age = checked ? `checked ${ageText(now - at)} ago` : 'check time unknown';
  const dot = state === 'running' ? (checked ? 'ok' : 'warn') : state === 'disabled' ? 'off' : 'bad';
  return { dot, text: `tailscaled: ${state} · ${age}${last ? ` · ${last.result} ${ageText(now - last.at)} ago` : ''}` };
}

export function oomItems(st, now) {
  const items = [];
  const oom = st?.oom;
  if (oom?.error) items.push({ dot: 'warn', text: 'KVM memory: kernel log unavailable' });
  if (!oom?.kills?.length) return items;
  for (const { process, pid, at, uptime_ms } of oom.kills) {
    const when = Number.isSafeInteger(at) && at > 0 && at <= now
      ? `around ${new Date(at).toISOString().slice(0, 19).replace('T', ' ')} UTC`
      : `${Math.round(uptime_ms / 1000)} s after boot`;
    items.push({ dot: 'warn', text: `KVM: out of memory · kernel killed ${process} (PID ${pid}) ${when} · service unknown` });
  }
  const response = oomResponse(st.agent, oom.kills.at(-1).at, now);
  const { last_reply_created_at: created, last_reply_at: delivered } = st.agent || {};
  if (response === 'replied') items.push({ dot: 'ok', text: `Housesitter replied ${ageText(now - created)} ago, after the last recorded kill` });
  else if (response === 'stalled') items.push({ dot: 'bad', text: 'Housesitter has overdue replies' });
  else {
    const last = Number.isSafeInteger(created) && Number.isSafeInteger(delivered) && created > 0 && created <= delivered && delivered <= now
      ? `last reply ${ageText(now - created)} ago` : 'no recent reply confirmed';
    items.push({ dot: 'off', text: `Housesitter: current response unknown · ${last}` });
  }
  return items;
}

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
  const details = [tailscaledItem(st.tailscaled, now), ...oomItems(st, now), replyItem(st.agent, now)].filter(Boolean).map((item) => `\n  ${item.text}`).join('');
  return `${name} is ${st.state}${st.since ? ` since ${new Date(st.since).toLocaleString()}` : ''} (seen by its sitter ${ageText(now - st.at)} ago)\n  signs: ${signs || 'none'}\n  it can: ${can}${ts}${details}`;
}
