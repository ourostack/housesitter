// Part of `housesitter restart-copilot --load-shed` (every 30 s, no model turns): restart the GitHub Copilot app when its own web
// view has grown too big. The app's WebKit WebContent process grows without bound (11 GB after a day on the mini, most of it
// WebKit malloc), nothing else frees it, and on a Mac that is short of memory it is the largest single holder.
// The restart is the one `housesitter restart-copilot --resume` does: sessions at a safe point, quit, relaunch, resume.
// It starts only when all of these hold: the app's WebContent footprint is over the limit; Ari's keyboard and mouse have been
// idle for the minimum time (HIDIdleTime); no session is mid-turn (Shepherd's view); no restart already ran in the last
// min_gap_hours (so at most once a night); and no other restart is running. And nothing is held only in the app's memory:
// restart-guards.mjs holds the restart while a session has a queued message, an unanswered ask or plan wait, a tool call in
// flight, a background shell or agent, or a schedule about to fire. Unsent composer drafts don't hold it: they are on disk and
// come back. The restart job compares sessions, worktrees, schedules and drafts with its quit snapshot. A calm pass
// rechecks schedules after their grace period. Each decision is logged and kept in app-bloat.json.
// Under swap pressure (swap over swap_pct full and the web view over the limit) sessions mid-turn no longer hold it: on a busy
// Mac some session always is, and the Mac thrashes in swap instead. The restart flow asks each working session to reach a safe
// point and sends each one a resume after relaunch, and `verified` checks every one took it and schedules are armed again.
// That path runs at most once per pressure_gap_hours, still holds while a session listed in between_runs (ids or id prefixes of
// sessions whose runs must never be cut, such as a coordinator's scheduled pass) is mid-turn, and holds for every guard except
// a working session's own tool calls and background lanes, which its safe point covers, and schedules about to fire: with dozens
// of half-hourly schedules one is always within minutes of due, and the app runs an overdue schedule as soon as it is back
// (`verified` reports any that did not run).
// A restart run that stopped before it quit anything (the app was not running, or no working session took the safe-point
// message) is not a restart: it does not count toward min_gap_hours or pressure_gap_hours. It is tried again once
// retry_after_fail_minutes have passed, up to retry_tries times in min_gap_hours, so a busy night still gets its restart.
// The same restart also starts when the app's largest Copilot runtime (the process that hosts sessions and their MCP servers)
// has grown past runtime_limit_gb: its heap grows without bound too (30 GB after three days), and the restart is what brings
// back MCP servers a session has lost. That trigger waits for a longer keyboard idle (runtime_idle_minutes), so it runs when
// Ari is away rather than on a short break.
// The same restart also starts, whatever the sizes, when the app has stopped taking messages: swap is over swap_pct full and
// unanswered_wakes or more wakes (Shepherd's wake runners: issue drains, schedules) failed in the last unanswered_minutes
// because the app did not answer in time. Its socket may still open, so the sizes alone miss it. That path is a swap-pressure
// restart (once in pressure_gap_hours, the same idle, between_runs and guard holds), and it quits the app with SIGTERM: a
// session the app cannot reach cannot answer the safe-point message, so the restart does not wait on it.
// Config (top level of config.json):
//   "app_bloat": { "enabled": true, "limit_gb": 6, "idle_minutes": 30, "min_gap_hours": 18, "swap_pct": 90, "pressure_gap_hours": 24,
//                  "runtime_limit_gb": 16, "runtime_idle_minutes": 60, "unanswered_wakes": 2, "unanswered_minutes": 30, "between_runs": [],
//                  "retry_after_fail_minutes": 60, "retry_tries": 3 }
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { iso, readJson, writeJson } from './recovery.mjs';
import { compareStates, holds as guardHolds, realGuardDeps, renderHolds } from './restart-guards.mjs';

export const AB = { limitGb: 6, idleMinutes: 30, minGapHours: 18, swapPct: 90, pressureGapHours: 24, runtimeLimitGb: 16, runtimeIdleMinutes: 60, unansweredWakes: 2, unansweredMinutes: 30, retryAfterFailMinutes: 60, retryTries: 3 };

export function settings(cfg = {}) {
  const c = cfg.app_bloat || {};
  const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
  return {
    enabled: c.enabled !== false,
    limitMb: num(c.limit_gb, AB.limitGb) * 1024,
    idleMs: num(c.idle_minutes, AB.idleMinutes) * 60_000,
    gapMs: num(c.min_gap_hours, AB.minGapHours) * 3_600_000,
    swapPct: num(c.swap_pct, AB.swapPct),
    pressureGapMs: num(c.pressure_gap_hours, AB.pressureGapHours) * 3_600_000,
    runtimeLimitMb: num(c.runtime_limit_gb, AB.runtimeLimitGb) * 1024,
    runtimeIdleMs: num(c.runtime_idle_minutes, AB.runtimeIdleMinutes) * 60_000,
    unansweredMin: num(c.unanswered_wakes, AB.unansweredWakes),
    unansweredWindowMs: num(c.unanswered_minutes, AB.unansweredMinutes) * 60_000,
    retryMs: num(c.retry_after_fail_minutes, AB.retryAfterFailMinutes) * 60_000,
    retryTries: num(c.retry_tries, AB.retryTries),
    betweenRuns: Array.isArray(c.between_runs) ? c.between_runs.map(String).filter(Boolean) : [],
  };
}

// Pure. `m`: { webMb (the app's WebContent footprint, null when unknown), idleMs (null when unknown), busy (sessions mid-turn,
// null when unknown), lastRestartAt (ms or null), restarting (a restart is running), now, swapPct (percent of swap used, null
// when unknown), pinnedBusy (sessions mid-turn that are listed in between_runs, null when unknown), runtimeMb (the app's largest
// Copilot runtime footprint, null or absent when unknown), unanswered (wakes the app did not answer in time in the window, null or
// absent when unknown), failedAt (ms when the last run stopped before it quit anything, null or absent when none), failedTries
// (how many runs in a row stopped so) }. Returns { restart, why, pressure, stuck }.
// Anything unknown holds the restart: it is never done on a guess.
export function decide(m, s) {
  if (!s.enabled) return { restart: false, why: 'disabled' };
  const webOver = m.webMb != null && m.webMb >= s.limitMb;
  const runtimeOver = !webOver && m.runtimeMb != null && m.runtimeMb >= s.runtimeLimitMb;
  const stuck = m.unanswered != null && m.unanswered >= s.unansweredMin && m.swapPct != null && m.swapPct >= s.swapPct;
  if (!webOver && !runtimeOver && !stuck) {
    if (m.webMb == null) return { restart: false, why: 'the app\'s web view size is unknown' };
    return { restart: false, why: `web view ${Math.round(m.webMb)} MB is under ${Math.round(s.limitMb)} MB` };
  }
  const big = webOver ? `web view ${Math.round(m.webMb)} MB` : `runtime ${Math.round(m.runtimeMb)} MB`;
  const limit = Math.round(webOver ? s.limitMb : s.runtimeLimitMb);
  const idleNeed = webOver || !runtimeOver ? s.idleMs : Math.max(s.idleMs, s.runtimeIdleMs);
  const unanswered = stuck ? `the app did not answer ${m.unanswered} wake(s) in ${Math.round(s.unansweredWindowMs / 60_000)} min` : null;
  const over = webOver || runtimeOver ? `${big} over ${limit} MB` : unanswered;
  const tag = stuck ? { stuck: true } : {};
  if (m.restarting) return { restart: false, why: 'a restart is already running' };
  if (m.failedAt != null && m.now - m.failedAt < s.gapMs && (m.failedTries || 0) >= s.retryTries) return { restart: false, why: `${m.failedTries} restart tries stopped before quitting the app; once a night at most` };
  if (m.failedAt != null && m.now - m.failedAt < s.retryMs) return { restart: false, why: `the last restart stopped before quitting the app ${Math.round((m.now - m.failedAt) / 60_000)} min ago; tries again after ${Math.round(s.retryMs / 60_000)} min` };
  if (m.pendingAt != null && m.now - m.pendingAt < s.gapMs) return { restart: false, why: 'a restart job was started but no relaunch was confirmed; once a night at most' };
  if (m.lastRestartAt != null && m.now - m.lastRestartAt < s.gapMs) return { restart: false, why: `restarted ${Math.round((m.now - m.lastRestartAt) / 3_600_000)} h ago; once a night at most` };
  if (m.idleMs == null) return { restart: false, why: 'keyboard idle time is unknown' };
  if (m.idleMs < idleNeed) return { restart: false, why: `someone was at the keyboard ${Math.round(m.idleMs / 60_000)} min ago (needs ${Math.round(idleNeed / 60_000)})` };
  if (m.busy == null) return { restart: false, why: 'which sessions are mid-turn is unknown' };
  if (stuck && !webOver && !runtimeOver && m.lastRestartAt != null && m.now - m.lastRestartAt < s.pressureGapMs) return { restart: false, why: `${unanswered} with swap ${Math.round(m.swapPct)}% full, but restarted ${Math.round((m.now - m.lastRestartAt) / 3_600_000)} h ago (once in ${Math.round(s.pressureGapMs / 3_600_000)} h)` };
  if (m.busy > 0) {
    const held = `${m.busy} session(s) are mid-turn`;
    if (m.swapPct == null || m.swapPct < s.swapPct) return { restart: false, why: m.swapPct == null ? held : `${held}; swap ${Math.round(m.swapPct)}% is under ${s.swapPct}%` };
    if (m.lastRestartAt != null && m.now - m.lastRestartAt < s.pressureGapMs) return { restart: false, why: `${held}; under swap pressure, but restarted ${Math.round((m.now - m.lastRestartAt) / 3_600_000)} h ago (once in ${Math.round(s.pressureGapMs / 3_600_000)} h)` };
    if (m.pinnedBusy == null) return { restart: false, why: `${held}; which of them are mid-run is unknown` };
    if (m.pinnedBusy > 0) return { restart: false, why: `${held}; ${m.pinnedBusy} of them must be restarted between runs and are mid-run` };
    return { restart: true, pressure: true, ...tag, why: `swap ${Math.round(m.swapPct)}% full and ${over}, idle ${Math.round(m.idleMs / 60_000)} min; ${m.busy} session(s) mid-turn will be brought to a safe point and resumed` };
  }
  if (stuck && !webOver && !runtimeOver) return { restart: true, pressure: true, ...tag, why: `swap ${Math.round(m.swapPct)}% full and ${unanswered}, idle ${Math.round(m.idleMs / 60_000)} min, no session mid-turn` };
  return { restart: true, ...tag, why: `${big} is over ${limit} MB, idle ${Math.round(m.idleMs / 60_000)} min, no session mid-turn` };
}

const run = (cmd, args, timeout = 20000) => spawnSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 1 << 24 });

// macOS has no shell command for "which app owns this process" without root, only libSystem's responsibility call.
const RESPONSIBLE = 'import ctypes,sys\nf=ctypes.CDLL("/usr/lib/libSystem.B.dylib").responsibility_get_pid_responsible_for_pid\nf.argtypes=[ctypes.c_int];f.restype=ctypes.c_int\nfor p in sys.argv[1:]:print(p,f(int(p)))';
const UNITS = { B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024 };

export function parseFootprint(out) {
  const m = /Footprint:\s*([\d.]+)\s*([KMG]?B)\b/.exec(out || '');
  return m ? Number(m[1]) * UNITS[m[2]] : null;
}

// ps lines: pid, then the command. Returns the pids of WebKit WebContent processes.
export const webContentPids = (psOut) => String(psOut).split('\n').flatMap((l) => { const m = /^\s*(\d+)\s+.*com\.apple\.WebKit\.WebContent\s*$/.exec(l); return m ? [Number(m[1])] : []; });

// ps lines: pid, then the command. Returns the pids of Copilot runtime processes.
export const runtimePids = (psOut) => String(psOut).split('\n').flatMap((l) => { const m = /^\s*(\d+)\s+\S*\/copilot-runtime(\s|$)/.exec(l); return m ? [Number(m[1])] : []; });

// footprint output for several pids: Map pid -> MB.
export function parseFootprints(out) {
  const res = new Map();
  for (const m of String(out || '').matchAll(/\[(\d+)\][^\n]*?Footprint:\s*([\d.]+)\s*([KMG]?B)\b/g)) res.set(Number(m[1]), Number(m[2]) * UNITS[m[3]]);
  return res;
}

export function parseSwap(out) {
  const m = /total = ([\d.]+)M\s+used = ([\d.]+)M/.exec(out || '');
  return m && Number(m[1]) > 0 ? (Number(m[2]) / Number(m[1])) * 100 : null;
}

export function parseIdle(ioregOut) {
  const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(ioregOut || '');
  return m ? Number(m[1]) / 1e6 : null;
}

export function realBloatDeps({ state, cfgLoad, copilot, busy, detach, app, resumeRecord, unanswered, bundle = 'GitHub Copilot.app' } = {}) {
  const g = app ? realGuardDeps({ app }) : null;
  return {
    guards: g ? async () => guardHolds(await g.inventory()) : undefined,
    snapshot: g?.state,
    quitState: () => readJson(path.join(state, 'restart-quit-state.json'), null),
    resumeRecord,
    unanswered,
    now: () => Date.now(),
    cfg: () => cfgLoad?.() || {},
    webMb: () => {
      const pids = webContentPids(run('/bin/ps', ['-axo', 'pid=,command=']).stdout);
      if (!pids.length) return { mb: 0, pids: [] };
      const owner = new Map(String(run('/usr/bin/python3', ['-c', RESPONSIBLE, ...pids.map(String)]).stdout).split('\n').filter(Boolean).map((l) => l.split(' ').map(Number)));
      const mine = pids.filter((p) => {
        const r = owner.get(p);
        return r && String(run('/bin/ps', ['-o', 'command=', '-p', String(r)]).stdout).includes(`/${bundle}/`);
      });
      if (!mine.length) return { mb: 0, pids: [] };
      const sizes = mine.map((p) => parseFootprint(run('/usr/bin/footprint', ['-p', String(p), '--noCategories']).stdout));
      return sizes.some((x) => x == null) ? { mb: null, pids: mine } : { mb: sizes.reduce((a, b) => a + b, 0), pids: mine };
    },
    runtimeMb: () => {
      const pids = runtimePids(run('/bin/ps', ['-axo', 'pid=,command=']).stdout);
      if (!pids.length) return { mb: 0, pid: null };
      const owner = new Map(String(run('/usr/bin/python3', ['-c', RESPONSIBLE, ...pids.map(String)]).stdout).split('\n').filter(Boolean).map((l) => l.split(' ').map(Number)));
      const ours = new Map();
      const mine = pids.filter((p) => {
        const r = owner.get(p);
        if (!r) return false;
        if (!ours.has(r)) ours.set(r, String(run('/bin/ps', ['-o', 'command=', '-p', String(r)]).stdout).includes(`/${bundle}/`));
        return ours.get(r);
      });
      if (!mine.length) return { mb: 0, pid: null };
      const sizes = parseFootprints(run('/usr/bin/footprint', [...mine.flatMap((p) => ['-p', String(p)]), '--noCategories'], 60000).stdout);
      let top = { mb: null, pid: null };
      for (const [pid, mb] of sizes) if (top.mb == null || mb > top.mb) top = { mb, pid };
      return top;
    },
    idleMs: () => parseIdle(run('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4']).stdout),
    swapPct: () => parseSwap(run('/usr/sbin/sysctl', ['vm.swapusage']).stdout),
    busy,
    restarting: () => Boolean(copilot?.runInProgress?.(copilot.stateDir?.())),
    detach,
    readState: () => readJson(path.join(state, 'app-bloat.json'), null),
    restartStatus: () => readJson(path.join(state, 'status.json'), null),
    writeState: (o) => writeJson(path.join(state, 'app-bloat.json'), o),
  };
}

function comparison(base, after, rec, now) {
  const cmp = compareStates(base, after);
  const notResumed = (rec?.results || []).filter((r) => !/^(resumed|already continued|handed off|gone)/.test(r.outcome)).map((r) => ({ id: r.id, outcome: r.outcome }));
  return { at: iso(now), ok: cmp.ok && notResumed.length === 0, sessions_before: cmp.sessions, sessions_after: after.sessions.length, problems: cmp.problems, not_resumed: notResumed, resume_checked: Boolean(rec), resumed: rec ? (rec.resumed || []).length : null };
}

// A manual restart has no scheduling pass. Use this run's Shepherd results even when no turn succeeded:
// Shepherd deliberately leaves resume-last.json untouched in that case.
export async function recordRestart(deps, started, report) {
  const file = path.join(deps.restartDir, 'app-bloat.json');
  const atQuit = readJson(path.join(deps.restartDir, 'restart-quit-state.json'));
  const before = atQuit?.started === started ? atQuit : null;
  const results = report.resume;
  const rec = results && { results, resumed: results.filter((r) => ['resumed', 'already continued', 'handed off'].includes(r.outcome)) };
  let verified;
  try {
    if (!before) throw new Error('no snapshot at the quit');
    verified = comparison(before, await deps.restartSnapshot(), rec, deps.now());
    if (before.automations?.length) verified.recheckSchedules = true;
  } catch (e) {
    verified = { at: iso(deps.now()), ok: false, problems: [{ why: `could not compare restart snapshots: ${e.message}` }] };
  }
  const prior = readJson(file, {});
  const lastRestartAt = Date.parse(report.restarted_at);
  if (!(prior.lastRestartAt > lastRestartAt)) writeJson(file, { ...prior, pendingAt: undefined, pendingBefore: undefined, lastRestartAt, before, verified });
  return verified;
}

// After a restart: compare what was recorded before it with what is there now, and with Shepherd's record of the resumes.
async function verify(prior, deps, now) {
  const after = await deps.snapshot();
  if (prior.verified?.recheckSchedules) {
    const v = prior.verified;
    const schedules = compareStates({ automations: prior.before.automations }, after);
    const problems = [...v.problems.filter((p) => !p.what.startsWith('schedule-')), ...schedules.problems];
    return { ...v, at: iso(now), ok: !problems.length && !v.not_resumed.length, problems, recheckSchedules: undefined };
  }
  const atQuit = deps.quitState?.();
  const base = atQuit && Date.parse(atQuit.at) >= (prior.lastRestartAt || 0) ? atQuit : prior.before;
  const rec = deps.resumeRecord?.() || null;
  const fresh = rec && Date.parse(rec.at) >= (prior.lastRestartAt || 0);
  return comparison(base, after, fresh ? rec : null, now);
}

// One pass. Returns { at, action: 'restarted'|'held'|'would-restart'|'disabled', why, ... }; a dry run starts nothing and writes nothing.
export async function pass(opts, deps, say = () => {}) {
  const s = settings(deps.cfg());
  const at = iso(deps.now());
  if (!s.enabled) return { at, action: 'disabled', why: 'disabled' };
  const web = deps.webMb();
  const rt = web.mb != null && web.mb >= s.limitMb ? { mb: null, pid: null } : (deps.runtimeMb ? deps.runtimeMb() : { mb: null, pid: null });
  let prior = deps.readState();
  // The run it started stopped before it quit anything: the app was not restarted, so that run is not counted as one.
  const st = deps.restartStatus?.() || null;
  const startedAt = Date.parse(st?.started);
  const pending = prior?.pendingAt != null && startedAt >= prior.pendingAt - 60_000 && startedAt <= prior.pendingAt + 60_000;
  if (pending && st.restarted_at && Date.parse(st.restarted_at) >= startedAt) {
    prior = { ...prior, lastRestartAt: Date.parse(st.restarted_at), before: prior.pendingBefore, pendingAt: undefined, pendingBefore: undefined, verified: undefined };
    if (!opts.dry_run) deps.writeState(prior);
  } else if (pending && st.state === 'failed' && (['before', 'settle'].includes(st.failed?.stage) || (st.failed?.stage === 'stopped' && !st.intent) || st.quit_sent === false) && prior.failedRun !== st.started) {
    const failedAt = Date.parse(st.updated) || deps.now();
    const tries = prior.failedAt != null && failedAt - prior.failedAt < s.gapMs ? (prior.failedTries || 0) + 1 : 1;
    prior = { ...prior, pendingAt: undefined, pendingBefore: undefined, failedAt, failedTries: tries, failedRun: st.started, failedWhy: `${st.failed.stage}: ${String(st.failed.why || '').slice(0, 200)}` };
    if (!opts.dry_run) deps.writeState(prior);
    say(`${at} app-bloat: the restart stopped at ${st.failed.stage} before quitting the app; not counted as a restart (try ${tries} of ${s.retryTries})`);
  }
  // The first calm pass after a restart: did every session, worktree and schedule come back as it was?
  if (prior?.before && (!prior.verified || prior.verified.recheckSchedules) && prior.lastRestartAt != null && deps.snapshot && !deps.restarting?.() && deps.now() - prior.lastRestartAt > 5 * 60000) {
    try {
      const v = await verify(prior, deps, deps.now());
      prior = { ...prior, verified: v };
      if (!opts.dry_run) deps.writeState(prior);
      say(`${at} app-bloat: after the restart ${v.ok ? `all ${v.sessions_after} session(s) are back with their worktrees and schedules` : `NOT ALL BACK: ${v.problems.slice(0, 3).map((p) => p.why).join('; ') || ''}${v.not_resumed.length ? ` ${v.not_resumed.length} not resumed` : ''}`}`);
    } catch { /* tried again next pass */ }
  }
  const keep = { lastRestartAt: prior?.lastRestartAt ?? null, before: prior?.before, verified: prior?.verified, pendingAt: prior?.pendingAt, pendingBefore: prior?.pendingBefore, failedAt: prior?.failedAt, failedTries: prior?.failedTries, failedRun: prior?.failedRun, failedWhy: prior?.failedWhy };
  const failed = { pendingAt: keep.pendingAt, failedAt: keep.failedAt ?? null, failedTries: keep.failedTries || 0 };
  // Wakes the app did not answer: a file read. Swap is read up front only when there are enough of them to matter.
  let unanswered = null;
  try { unanswered = deps.unanswered ? deps.unanswered(s.unansweredWindowMs) : null; } catch { unanswered = null; }
  const swapNow = unanswered != null && unanswered >= s.unansweredMin && deps.swapPct ? deps.swapPct() : null;
  // The expensive reads wait until the cheap test passes: a Mac under the limit pays for one ps and one footprint.
  const cheap = decide({ webMb: web.mb, runtimeMb: rt.mb, unanswered, swapPct: swapNow, idleMs: 1e12, busy: 0, lastRestartAt: keep.lastRestartAt, restarting: false, now: deps.now(), ...failed }, s);
  let m = { webMb: web.mb, runtimeMb: rt.mb, unanswered, idleMs: null, busy: null, lastRestartAt: keep.lastRestartAt, restarting: false, now: deps.now(), ...failed };
  let d = cheap;
  let held = [];
  if (cheap.restart) {
    m = { ...m, idleMs: deps.idleMs(), restarting: Boolean(deps.restarting?.()), swapPct: swapNow ?? (deps.swapPct ? deps.swapPct() : null), pinnedBusy: null };
    // `busy` answers a count, or the ids of the sessions mid-turn (needed for the swap-pressure path).
    let busyIds = null;
    try { const b = await deps.busy(); busyIds = Array.isArray(b) ? b : null; m.busy = Array.isArray(b) ? b.length : b; } catch { m.busy = null; }
    if (busyIds) m.pinnedBusy = busyIds.filter((id) => s.betweenRuns.some((p) => String(id).startsWith(p))).length;
    d = decide(m, s);
    if (d.restart && deps.guards) {
      try { held = await deps.guards(); } catch (e) { held = [{ guard: 'unreadable', session: null, why: `the guards could not be read (${String(e.message || e).slice(0, 80)})` }]; }
      if (d.pressure) held = held.filter((h) => h.guard !== 'automation' && !((h.guard === 'mid-tool' || h.guard === 'background') && busyIds.includes(h.session)));
      if (held.length) d = { restart: false, why: `held by a guard: ${renderHolds(held)}` };
    }
  }
  const out = { at, action: d.restart ? (opts.dry_run ? 'would-restart' : 'restarted') : 'held', why: d.why, web_mb: web.mb == null ? null : Math.round(web.mb), web_pids: web.pids, runtime_mb: rt.mb == null ? undefined : Math.round(rt.mb), runtime_pid: rt.pid ?? undefined, idle_min: m.idleMs == null ? null : Math.round(m.idleMs / 60_000), busy: m.busy, swap_pct: m.swapPct == null ? undefined : Math.round(m.swapPct), unanswered: unanswered || undefined, pressure: d.pressure || undefined, stuck: d.stuck || undefined, guards: held.length ? held : undefined };
  if (d.restart && !opts.dry_run) {
    let before = null;
    try { before = await deps.snapshot?.(); } catch { before = null; }
    const reason = web.mb != null && web.mb >= s.limitMb ? `the app's web view is ${out.web_mb} MB` : rt.mb != null && rt.mb >= s.runtimeLimitMb ? `the app's Copilot runtime is ${out.runtime_mb} MB` : `the app did not answer ${unanswered} wakes with swap ${out.swap_pct}% full`;
    // An app that is not taking messages cannot pass the safe-point ask on to its sessions: quit it with SIGTERM rather than wait.
    const r = await deps.detach(reason, d.stuck ? ['--sigterm'] : []);
    if (!r.ok) { out.action = 'failed'; out.why = `launchd would not start the restart: ${r.error}`; } else { out.log = r.log; deps.writeState({ ...out, ...keep, pendingAt: deps.now(), pendingBefore: before || undefined }); }
  }
  if (d.restart || prior?.action !== out.action || prior?.why !== out.why) say(`${at} app-bloat: ${out.action}: ${out.why}`);
  if (!opts.dry_run && !d.restart && (prior?.action !== 'held' || prior?.why !== out.why) && deps.readState()?.lastRestartAt === prior?.lastRestartAt) deps.writeState({ ...out, ...keep });
  return out;
}

export const homeState = (home = os.homedir()) => path.join(home, 'Library', 'Caches', 'housesitter');
