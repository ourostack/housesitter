// Part of `housesitter restart-copilot --disk-prune` and `--os-updates` (no model turns; it looks at most every 10 minutes,
// whichever of the two runs): keep the Ouro Reins Agent on its newest release, and restart the Ouro Reins
// Agent (`bot.ouro.reins.agent`, the accessibility engine that computer-use calls reach over a Unix socket) when it has grown
// past compressed_gb of compressed memory and is idle. It leaks over days of calls (18 GB, nearly all of it compressed, and about
// 2,000 socket descriptors after 6 days 21 hours on 2026-12-04, a third of the Mac's swap). Its LaunchAgent keeps it alive, so
// `launchctl kickstart -k` starts a fresh one at once; a caller between calls only reconnects.
// It is restarted only when all of these hold:
//   its LaunchAgent is loaded and has a running pid;
//   its compressed memory (top's CMPRS) is at least compressed_gb (8);
//   it is idle: its CPU time grows by less than idle_cpu_seconds (0.05) over sample_seconds (3), so no call is in flight;
//   it was not restarted by this rule in the last min_hours (6).
// A busy agent is tried again on the next pass; anything unreadable is left alone.
// Updating is hackamore's own `agent install --when-idle`: it does nothing on a Mac without the agent or when nothing is new,
// waits until no session is using the agent, keeps its socket and its Accessibility grant, and puts the old build back if the
// new one doesn't answer. Looked at once every update_hours (1), and on every pass while a session keeps it busy.
// Config (top level of config.json):
//   "reins_restart": { "enabled": true, "compressed_gb": 8, "min_hours": 6, "every_minutes": 10, "update_hours": 1,
//                      "idle_cpu_seconds": 0.05, "sample_seconds": 3 }
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bundledHackamore } from './copilot-app.mjs';
import { iso, readJson, writeJson } from './recovery.mjs';

export const LABEL = 'bot.ouro.reins.agent';
export const RR = { compressedGb: 8, minHours: 6, everyMinutes: 10, updateHours: 1, idleCpuSeconds: 0.05, sampleSeconds: 3 };

export function settings(cfg = {}) {
  const c = cfg.reins_restart || {};
  const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
  return {
    enabled: c.enabled !== false,
    compressedMb: num(c.compressed_gb, RR.compressedGb) * 1024,
    minMs: num(c.min_hours, RR.minHours) * 3_600_000,
    updateMs: num(c.update_hours, RR.updateHours) * 3_600_000,
    everyMs: num(c.every_minutes, RR.everyMinutes) * 60_000,
    idleCpuSeconds: num(c.idle_cpu_seconds, RR.idleCpuSeconds),
    sampleMs: num(c.sample_seconds, RR.sampleSeconds) * 1000,
  };
}

// `launchctl list <label>` prints a plist-like block with `"PID" = 982;` while the job runs.
export function parsePid(text) {
  const m = /"PID"\s*=\s*(\d+);/.exec(String(text || ''));
  return m ? Number(m[1]) : null;
}

// The last line of `top -l 1 -pid <pid> -stats pid,cmprs`: "982   18G" (units B, K, M, G; top may add + or -). In MB.
export function parseCompressed(text, pid) {
  const unit = { B: 1 / 1048576, K: 1 / 1024, M: 1, G: 1024, T: 1048576 };
  for (const l of String(text || '').split('\n').reverse()) {
    const m = /^\s*(\d+)\s+([\d.]+)([BKMGT])[+-]?\s*$/.exec(l);
    if (m && Number(m[1]) === pid) return Math.round(Number(m[2]) * unit[m[3]]);
  }
  return null;
}

// `ps -o time=`: "[dd-][hh:]mm:ss.ss". In seconds.
export function parseCpuTime(text) {
  const t = String(text || '').trim();
  const m = /^(?:(\d+)-)?([\d:.]+)$/.exec(t);
  if (!m) return null;
  const secs = m[2].split(':').reduce((a, x) => a * 60 + Number(x), 0);
  return Number.isFinite(secs) ? secs + Number(m[1] || 0) * 86_400 : null;
}

const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000 });

// The last JSON line hackamore printed, or null.
export function parseReply(text) {
  for (const l of String(text || '').trim().split('\n').reverse()) { try { const o = JSON.parse(l); if (o && typeof o === 'object') return o; } catch { /* not the reply */ } }
  return null;
}

export function realReinsDeps({ state, cfgLoad, uid = process.getuid?.(), hackamore = bundledHackamore() } = {}) {
  return {
    // It waits half a minute for an idle agent and downloads a small file, so its limit is far above both.
    update: () => (hackamore ? parseReply(spawnSync(hackamore[0], [...hackamore.slice(1), 'agent', 'install', '--when-idle'], { encoding: 'utf8', timeout: 600_000 }).stdout) : null),
    now: () => Date.now(),
    pid: () => { const r = run('/bin/launchctl', ['list', LABEL]); return r.status === 0 ? parsePid(r.stdout) : null; },
    compressedMb: (pid) => { const r = run('/usr/bin/top', ['-l', '1', '-pid', String(pid), '-stats', 'pid,cmprs']); return r.status === 0 ? parseCompressed(r.stdout, pid) : null; },
    cpuSeconds: (pid) => { const r = run('/bin/ps', ['-o', 'time=', '-p', String(pid)]); return r.status === 0 ? parseCpuTime(r.stdout) : null; },
    sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
    kickstart: () => run('/bin/launchctl', ['kickstart', '-k', `gui/${uid}/${LABEL}`]).status === 0,
    readState: () => readJson(path.join(state, 'reins-restart.json'), null),
    writeState: (o) => writeJson(path.join(state, 'reins-restart.json'), o),
    cfg: () => cfgLoad?.() || {},
  };
}

// One pass. Returns { at, action, ... }; a dry run changes nothing and ignores the interval.
export async function pass(opts, deps, say = () => {}) {
  const s = settings(deps.cfg());
  const now = deps.now();
  const at = iso(now);
  if (!s.enabled) return { at, action: 'disabled' };
  const last = deps.readState();
  if (!opts.dry_run && last?.at && now - Date.parse(last.at) < s.everyMs) return { at, action: 'not-due' };
  const lastRestart = last?.restarted_at || null;
  const kept = { restarted_at: lastRestart, update: last?.update || null };
  const done = (o) => { const out = { at, ...kept, ...o }; if (!opts.dry_run) deps.writeState(out); return out; };
  // Before anything asks whether it runs: an agent that doesn't may need the new release to run again.
  if (!opts.dry_run && (!kept.update || kept.update.state === 'busy' || now - Date.parse(kept.update.at) >= s.updateMs)) {
    const u = deps.update();
    kept.update = { at, state: u?.state || 'no-reply', version: u?.version || null, ...(u?.why ? { why: u.why } : {}) };
    if (u?.state === 'installed') { say(`${at} reins-update: the Ouro Reins Agent is now ${u.version}${u.from ? ` (it was ${u.from})` : ''}`); return done({ action: 'updated', pid: u.pid ?? null, restarted_at: at }); }
    if (!u?.ok) say(`${at} reins-update: ${kept.update.state}${u?.why ? `: ${u.why}` : ''}`);
  }
  const pid = deps.pid();
  if (pid == null) return done({ action: 'not-running' });
  const mb = deps.compressedMb(pid);
  if (mb == null) return done({ action: 'unreadable', pid });
  if (mb < s.compressedMb) return done({ action: 'ok', pid, compressed_mb: mb });
  if (lastRestart && now - Date.parse(lastRestart) < s.minMs) return done({ action: 'held-recent', pid, compressed_mb: mb });
  const c0 = deps.cpuSeconds(pid);
  await deps.sleep(s.sampleMs);
  const c1 = deps.cpuSeconds(pid);
  if (c0 == null || c1 == null) return done({ action: 'unreadable', pid, compressed_mb: mb });
  if (c1 - c0 >= s.idleCpuSeconds) return done({ action: 'busy', pid, compressed_mb: mb });
  const what = `Ouro Reins Agent pid ${pid} (${mb} MB compressed, idle)`;
  if (opts.dry_run) { say(`${at} reins-restart: would restart ${what}`); return { at, action: 'would-restart', pid, compressed_mb: mb }; }
  if (!deps.kickstart()) return done({ action: 'failed', pid, compressed_mb: mb });
  say(`${at} reins-restart: restarted ${what}; launchd started a fresh one`);
  return done({ action: 'restarted', pid, compressed_mb: mb, restarted_at: at });
}
