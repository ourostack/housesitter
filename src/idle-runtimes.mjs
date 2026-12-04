// Part of `housesitter restart-copilot --load-shed` (no model turns; it looks at most every 10 minutes): stop the runtimes of
// sessions that have sat idle for half a day. The app starts one copilot-runtime per session (a coordinator may share one with
// the sessions it made), and each carries its own MCP servers and extensions: 14 to 16 processes and 200 to 420 MB. Nothing
// stops one while its session stays in the sidebar, so a busy Mac collects dozens (64 runtimes and a load of 175 on 18 cores on
// 2026-12-01). Stopping the runtime loses nothing: the session's history is on disk, and the app loads it again when the session
// is next sent a message.
// A runtime is sent SIGTERM (the runtime itself; its agency wrapper ignores TERM and exits with it) only when every session it
// hosts passes all of these:
//   it is in the app's database, local, and not marked running;
//   its history has not changed for over idle_hours (12 by default), or for over pressure_idle_hours (2 by default) while the
//   kernel's memory pressure level is at least pressure_level (2, warn), so a Mac short of memory gets its idle runtimes back;
//   its history ends between turns: no ask_user, plan-approval, permission or elicitation request left open, no tool call in
//   flight, no background shell or agent it waits on;
//   it has no session automation, paused or not (one it runs or one it owns).
// A runtime with no known session, the runtime above this process, and anything unreadable are left alone (never a guess).
// The same pass also ends the extension hosts (`extension_bootstrap.mjs`) that a long-lived shared runtime keeps after their
// session was archived: the app never reaps them (217 of them, 7 GB, load 313 on 18 cores on 2026-12-04). A host goes only when
// its session is archived in the app's database and the host has run over host_min_hours (1); a live or unknown session keeps its own.
// Config (top level of config.json):
//   "idle_runtimes": { "enabled": true, "idle_hours": 12, "pressure_idle_hours": 2, "pressure_level": 2, "per_pass": 10,
//                      "every_minutes": 10, "host_min_hours": 1, "hosts_per_pass": 100 }
// "pressure_idle_hours": null keeps idle_hours under pressure too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readTail } from '@ouro.bot/shepherd';
import { iso, readJson, writeJson } from './recovery.mjs';
import { backgroundOf, openRequests } from './restart-guards.mjs';
import { parsePressure } from './admission.mjs';
import { parseEtime } from './orphan-reap.mjs';

export const IR = { idleHours: 12, pressureIdleHours: 2, pressureLevel: 2, perPass: 10, everyMinutes: 10, hostMinHours: 1, hostsPerPass: 100 };
const SESSION_ENV = /\bCOPILOT_AGENT_SESSION_ID=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;
const RUNTIME = (cmd) => /(^|\/)copilot-runtime$/.test(cmd.split(' ')[0]) && /\s--server\b/.test(cmd);
const EXT_HOST = /(^|\/|\s)extension_bootstrap\.mjs(\s|$)/;
// An extension host's COPILOT_AGENT_SESSION_ID is an undashed id that names no session; its own session is the last
// SESSION_ID in its environment (an earlier one is inherited from whatever launched the runtime).
const HOST_SESSION_ENV = /(?:^|\s)SESSION_ID=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\s|$)/g;
const hostSessionOf = (cmd) => [...cmd.matchAll(HOST_SESSION_ENV)].pop()?.[1] || SESSION_ENV.exec(cmd)?.[1];
const short = (id) => String(id).slice(0, 8);

export function settings(cfg = {}) {
  const c = cfg.idle_runtimes || {};
  const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
  return {
    enabled: c.enabled !== false,
    idleMs: num(c.idle_hours, IR.idleHours) * 3_600_000,
    pressureIdleMs: c.pressure_idle_hours === null ? null : num(c.pressure_idle_hours, IR.pressureIdleHours) * 3_600_000,
    pressureLevel: num(c.pressure_level, IR.pressureLevel),
    perPass: Math.floor(num(c.per_pass, IR.perPass)),
    everyMs: num(c.every_minutes, IR.everyMinutes) * 60_000,
    hostMinMs: num(c.host_min_hours, IR.hostMinHours) * 3_600_000,
    hostsPerPass: Math.floor(num(c.hosts_per_pass, IR.hostsPerPass)),
  };
}

// `ps eww -axo pid=,ppid=,rss=,command=` (command and environment): the runtimes, each with the sessions it hosts, found from
// the COPILOT_AGENT_SESSION_ID its MCP servers and extensions carry, walking up to the runtime that owns them.
// Returns { runtimes: [{ pid, rssMb, sessions: [id] }], parent: Map(pid -> ppid) }.
export function parseRuntimes(text) {
  const rts = new Map();
  const parent = new Map();
  const tagged = [];
  const hostProcs = [];
  for (const line of String(text).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    parent.set(pid, Number(m[2]));
    if (RUNTIME(m[4])) rts.set(pid, { pid, rssMb: Math.round(Number(m[3]) / 1024), sessions: new Set() });
    const id = SESSION_ENV.exec(m[4])?.[1];
    if (id) tagged.push({ pid, id });
    if (EXT_HOST.test(m[4].split(/\s[A-Z_]+=/)[0])) {
      const hid = hostSessionOf(m[4]);
      if (hid) hostProcs.push({ pid, id: hid, rssMb: Math.round(Number(m[3]) / 1024) });
    }
  }
  for (const k of tagged) {
    let at = k.pid;
    for (let hops = 0; at > 1 && hops < 12; hops++) {
      if (rts.has(at)) { rts.get(at).sessions.add(k.id); break; }
      at = parent.get(at);
    }
  }
  return { runtimes: [...rts.values()].map((r) => ({ ...r, sessions: [...r.sessions] })), parent, hosts: hostProcs };
}

// Why a session keeps its runtime, or null when it may go. `info`: { row: { archived, running, remote } | null,
// hist: { mtime, open: { waits, tools }, background } | null, automation: bool | null }.
export function holdReason(id, info, now, s) {
  const { row, hist, automation } = info || {};
  if (!row) return `${short(id)} is not in the app's database`;
  if (row.archived) return null;
  if (row.remote) return `${short(id)} is remote`;
  if (row.running) return `${short(id)} is marked running`;
  if (automation == null) return 'the app\'s automations could not be read';
  if (automation) return `${short(id)} has an automation`;
  if (!hist || !(hist.mtime > 0)) return `${short(id)}'s history could not be read`;
  const idle = now - hist.mtime;
  if (idle <= s.idleMs) return `${short(id)} was active ${Math.round(idle / 60_000)} min ago`;
  if (hist.open?.waits?.length) return `${short(id)} waits on an answer (${hist.open.waits.slice(0, 2).join(', ')})`;
  if (hist.open?.tools?.length) return `${short(id)} has a tool call in flight (${hist.open.tools.slice(0, 2).join(', ')})`;
  if (hist.background?.length) return `${short(id)} waits on ${hist.background.slice(0, 2).join(', ')}`;
  return null;
}

// Pure. `runtimes` from parseRuntimes; `infoOf(id)` as for holdReason; `protectedPids`: this process and its ancestors.
// Returns { stop: [{ pid, rssMb, sessions, idleH }], keep: [{ pid, sessions, why }] }, the largest first, stop capped at perPass.
export function plan({ runtimes, infoOf, now, s, protectedPids = new Set() }) {
  const stop = [];
  const keep = [];
  for (const rt of [...runtimes].sort((a, b) => b.rssMb - a.rssMb)) {
    let why = null;
    if (protectedPids.has(rt.pid)) why = 'it hosts this process';
    else if (!rt.sessions.length) why = 'no hosted session is known';
    let newest = 0;
    for (const id of rt.sessions) {
      if (why) break;
      const info = infoOf(id);
      why = holdReason(id, info, now, s);
      if (!why && info?.hist?.mtime) newest = Math.max(newest, info.hist.mtime);
    }
    if (why) keep.push({ pid: rt.pid, sessions: rt.sessions, why });
    else stop.push({ pid: rt.pid, rssMb: rt.rssMb, sessions: rt.sessions, idleH: newest ? Math.round((now - newest) / 3_600_000) : null });
  }
  return { stop: stop.slice(0, s.perPass), keep };
}

// Pure. `hosts` from parseRuntimes; `ageOf(pid)`: ms or null; `rowOf(id)`: the session's database row or null.
// Returns the extension hosts of archived sessions that have run over s.hostMinMs, the largest first, capped at hostsPerPass.
export function planHosts({ hosts, ageOf, rowOf, s, protectedPids = new Set() }) {
  return hosts
    .filter((h) => !protectedPids.has(h.pid) && rowOf(h.id)?.archived && (ageOf(h.pid) ?? 0) > s.hostMinMs)
    .sort((a, b) => b.rssMb - a.rssMb)
    .slice(0, s.hostsPerPass);
}

const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 30000 });
const SQLITE = '/usr/bin/sqlite3';
const sqlJson = (db, q) => {
  const r = run(SQLITE, ['-readonly', '-json', '-cmd', '.timeout 3000', db, q]);
  if (r.status !== 0) return null;
  try { return r.stdout.trim() ? JSON.parse(r.stdout) : []; } catch { return null; }
};

export function realIdleDeps({ state, cfgLoad, copilotHome = path.join(os.homedir(), '.copilot') } = {}) {
  const db = path.join(copilotHome, 'data.db');
  return {
    now: () => Date.now(),
    self: () => process.pid,
    pressure: () => { const r = run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']); return r.status === 0 ? parsePressure(r.stdout) : null; },
    ps: () => { const r = run('/bin/ps', ['eww', '-axo', 'pid=,ppid=,rss=,command=']); return r.status === 0 ? r.stdout : null; },
    sessions: () => sqlJson(db, 'SELECT id, archived_at IS NOT NULL AS archived, is_running AS running, execution_location AS loc FROM sessions'),
    automations: () => sqlJson(db, 'SELECT session_id, owner_session_id FROM session_automations'),
    history: (id) => {
      const f = path.join(copilotHome, 'session-state', id, 'events.jsonl');
      try { const mtime = fs.statSync(f).mtimeMs; return { mtime, lines: readTail(f) }; } catch { return null; }
    },
    ages: () => {
      const r = run('/bin/ps', ['-axo', 'pid=,etime=']);
      const m = new Map();
      for (const l of String(r.stdout || '').split('\n')) { const x = /^\s*(\d+)\s+(\S+)/.exec(l); const a = x && parseEtime(x[2]); if (a != null) m.set(Number(x[1]), a); }
      return m;
    },
    killHost: (pid) => {
      const c = run('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)]);
      if (!EXT_HOST.test(String(c.stdout || '').trim())) return false;
      try { process.kill(pid, 'SIGTERM'); return true; } catch { return false; }
    },
    // Only a process that is still a copilot-runtime is sent the signal.
    kill: (pid) => {
      const c = run('/bin/ps', ['-o', 'command=', '-p', String(pid)]);
      if (!RUNTIME(String(c.stdout || '').trim())) return false;
      try { process.kill(pid, 'SIGTERM'); return true; } catch { return false; }
    },
    readState: () => readJson(path.join(state, 'idle-runtimes.json'), null),
    writeState: (o) => writeJson(path.join(state, 'idle-runtimes.json'), o),
    cfg: () => cfgLoad?.() || {},
  };
}

// One pass. Returns { at, action, stopped: [...], kept }; a dry run changes nothing and ignores the interval.
export async function pass(opts, deps, say = () => {}) {
  const base = settings(deps.cfg());
  const now = deps.now();
  const at = iso(now);
  if (!base.enabled) return { at, action: 'disabled', stopped: [] };
  const last = deps.readState();
  if (!opts.dry_run && last?.at && now - Date.parse(last.at) < base.everyMs) return { at, action: 'not-due', stopped: [] };
  // Under live memory pressure the shorter idle time applies; an unreadable level keeps the normal one.
  const pressure = deps.pressure ? deps.pressure() : null;
  const pressed = base.pressureIdleMs != null && pressure != null && pressure >= base.pressureLevel && base.pressureIdleMs < base.idleMs;
  const s = pressed ? { ...base, idleMs: base.pressureIdleMs } : base;
  const text = deps.ps();
  const rows = deps.sessions();
  const autos = deps.automations();
  if (text == null || rows == null) {
    const out = { at, action: 'unreadable', stopped: [], why: text == null ? 'ps failed' : 'the app\'s database could not be read' };
    if (!opts.dry_run) deps.writeState(out);
    return out;
  }
  const { runtimes, parent, hosts } = parseRuntimes(text);
  const protectedPids = new Set();
  for (let p = deps.self(); p > 1 && !protectedPids.has(p); p = parent.get(p)) protectedPids.add(p);
  const byId = new Map(rows.map((r) => [r.id, { archived: Boolean(r.archived), running: Boolean(r.running), remote: Boolean(r.loc && r.loc !== 'local') }]));
  const automated = autos ? new Set(autos.flatMap((a) => [a.session_id, a.owner_session_id].filter(Boolean))) : null;
  const infoOf = (id) => {
    const h = deps.history(id);
    const hist = h ? { mtime: h.mtime, open: openRequests(h.lines), background: backgroundOf(h.lines) } : null;
    return { row: byId.get(id) || null, hist, automation: automated ? automated.has(id) : null };
  };
  const p = plan({ runtimes, infoOf, now, s, protectedPids });
  const stopped = [];
  for (const r of p.stop) {
    const row = { pid: r.pid, mb: r.rssMb, sessions: r.sessions.map(short), idle_h: r.idleH };
    const what = `runtime pid ${r.pid} (${r.rssMb} MB) of ${row.sessions.join(', ')}, idle ${r.idleH} h`;
    if (opts.dry_run) { say(`${at} idle-runtimes: would stop ${what}`); stopped.push({ ...row, dry: true }); continue; }
    if (!deps.kill(r.pid)) continue;
    stopped.push(row);
    say(`${at} idle-runtimes: stopped ${what}; the app loads it again on the next message`);
  }
  const ages = deps.ages ? deps.ages() : new Map();
  const doomed = planHosts({ hosts, ageOf: (pid) => ages.get(pid) ?? null, rowOf: (id) => byId.get(id), s, protectedPids });
  let hostsEnded = 0;
  let hostMb = 0;
  for (const h of doomed) {
    if (opts.dry_run) { hostsEnded++; hostMb += h.rssMb; continue; }
    if (deps.killHost(h.pid)) { hostsEnded++; hostMb += h.rssMb; }
  }
  if (hostsEnded) say(`${at} idle-runtimes: ${opts.dry_run ? 'would end' : 'ended'} ${hostsEnded} extension host(s) of archived sessions, ${hostMb} MB`);
  const out = { at, action: stopped.length || (hostsEnded && !opts.dry_run) ? 'stopped' : 'ok', pressure, idle_hours: s.idleMs / 3_600_000, runtimes: runtimes.length, kept: p.keep.length, stopped, hosts_ended: hostsEnded, hosts_mb: hostMb };
  if (!opts.dry_run) deps.writeState(out);
  return out;
}
