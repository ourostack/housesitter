// `housesitter restart-copilot`: restart the GitHub Copilot app on this Mac without losing a session's work, from
// outside the app, so the job survives the app quitting (run it with --detach and launchd owns it).
//
//   1. Before: read every session's state (the app's database for mode, its own history for whether the agent loop is
//      working), then ask each working session to save a checkpoint (commit and push, or save notes) and keep working
//      normally, answering on a line of its own: READY-TO-RESTART, or DEFER: <n> lanes running, about <m> min. Sessions
//      are never told to stop working or sit idle waiting on other sessions. The restart waits until every session is
//      ready (or its turn ended), asking a deferring session again when its estimate is up, for at most --settle-max
//      seconds (3 h); a session that has not deferred is cut off after --settle seconds without a step in its history.
//      What is still working at the quit is recorded as interrupted, and its resume message says which lanes it had said
//      were running.
//   2. Quit: through the app's own Quit menu item with hackamore (which refuses while a person is using the Mac), or
//      SIGTERM to the exact pid with --sigterm, or when hackamore sees no Quit menu item (the app's UI is frozen). Wait until every process of the app has exited.
//   3. Relaunch: open -a, then wait until the app answers on its local socket.
//   4. After: Shepherd checks the candidates for finished turns, sends one resume message for unfinished work or an
//      explicit request, and verifies each turn. It keeps the record its six-hour health watch follows.
//
// A session is left out when it is named with --skip or in ~/.config/housesitter/restart-copilot.json ({ "skip": ["<session id or its first 8+ characters>"] }),
// which the planned restart and the crash resume share; and a session whose last turn was over 24 h before the stop is never resumed.
//
// `--resume-only` runs just step 4 for an app that stopped some other way (a crash, an update, a login, a reboot), and
// `--resume-only --watch` does it for every new app process, as a launchd agent that `--install-keeper` writes.
//
// Everything that touches the Mac goes through `deps`, so tests run the whole sequence against a pretend Mac.

import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFER, READY, RESUME_T, ShepherdError, appReady, deps as shepherdDeps, inspectRetainedDeliveries, lastReply, pickTargets, resume, resumeText, sendTo, snapshot, stateDir as shepherdStateDir, tookTurnSince } from '@ouro.bot/shepherd';
import { Refusal } from './hands.mjs';
import { loadConfig } from './config.mjs';
import { which } from './peer-watch.mjs';
import { beforeResumes, catchingUpText, recordRestart, uncheckedText } from './restart-guards.mjs';
import { afterStart, beforeQuit, handoff, renderQueuedSends, savedSends } from './queued-sends.mjs';
import { installAgent, problemsText, readJson, recordIncident, verificationFailure, writeJson } from './recovery.mjs';

// The app's sessions (the socket, the database, the histories) and the resume (its messages, its checks, its record) are Shepherd's; these are re-exported for the callers here.
export { MAX_HISTORY_BYTES, appReady, lastReply, pickTargets, resumeText, sendTo, snapshot, tookTurnSince } from '@ouro.bot/shepherd';

export const DEFAULT_APP = 'GitHub Copilot';
export const T = { settle: 600000, settleMax: 10800000, recheckMin: 120000, recheckMax: 1200000, beat: 60000, sendTries: 5, sendPause: 60000, quit: 60000, dialog: 4000, person: 600000, up: 120000, verify: 180000, ...RESUME_T };
// A session the app no longer has (archived or deleted on purpose) is not a failed resume.
export const isGone = (o) => /^gone/.test(o || '');
export const isDone = (o) => o === 'resumed' || o === 'already continued' || o === 'handed off' || isGone(o);

export const LABEL = 'bot.ouro.housesitter.restart-copilot';
export const configPath = (home = os.homedir()) => process.env.HOUSESITTER_RESTART_CONFIG || path.join(home, '.config', 'housesitter', 'restart-copilot.json');

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const hhmm = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
const short = (id) => String(id).slice(0, 8);

// A Shepherd failure is the Refusal this module has always thrown: the same problem and fix, under the same code.
const refused = (e) => (e instanceof ShepherdError ? new Refusal(e.code === 'node-too-old' ? 'action-unavailable' : 'action-failed', e.message) : e);
const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { throw refused(e); } };

// ---------- pure ----------

export function parsePs(text) {
  return String(text).split('\n').map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
}

// The app's own process. Helpers live in the same folder (a credential helper started by the app is one), so the app's
// own executable comes first, then a process that is not the child of another process of the bundle, then the lowest pid.
export function findMain(procs, bundleDir, exe = null) {
  const prefix = `${bundleDir}/Contents/MacOS/`;
  const inside = procs.filter((p) => p.command.startsWith(prefix));
  const pids = new Set(inside.map((p) => p.pid));
  const rank = (p) => [exe && p.command.slice(prefix.length).split(' ')[0] === exe ? 0 : 1, pids.has(p.ppid) ? 1 : 0, p.pid];
  return inside.sort((a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; })[0] || null;
}

function descendants(procs, root) {
  const out = new Set(root ? [root] : []);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) if (!out.has(p.pid) && out.has(p.ppid)) { out.add(p.pid); grew = true; }
  }
  return out;
}

// The restart can itself be under an app runtime. Neither it nor its helpers belong in the quit set.
export function family(procs, mainPid, bundleDir, selfPid) {
  const out = descendants(procs, mainPid);
  for (const p of procs) if (p.command.startsWith(`${bundleDir}/Contents/`)) out.add(p.pid);
  for (const pid of descendants(procs, selfPid)) out.delete(pid);
  return [...out].sort((a, b) => a - b);
}

// The skip list file: { "skip": [ids] }. A missing file is an empty list; a bad one is reported and ignored (the keeper must keep resuming the rest).
export function readSkipConfig(file = configPath(), warn = () => {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') warn(`${file}: ${e.message}`); return []; }
  try {
    const j = JSON.parse(text);
    const list = Array.isArray(j?.skip) ? j.skip : [];
    const bad = list.filter((x) => typeof x !== 'string' || x.length < 8);
    if (!Array.isArray(j?.skip) || bad.length) warn(`${file}: "skip" must be a list of session ids (8 or more characters each); ignoring ${bad.length ? JSON.stringify(bad) : 'it'}`);
    return list.filter((x) => typeof x === 'string' && x.length >= 8);
  } catch (e) { warn(`${file} is not valid JSON (${e.message}): no sessions skipped from it`); return []; }
}

// Every id to leave out: --skip and the shared file, read at each call so an edit counts without a reload.
export const skipOf = (opts, deps) => [...new Set([...(opts.skip || []), ...(deps.skipList?.() || [])])];

// On a Mac that keeps the app open (keep_app_open), the app reopens its own sessions, and its owner has cut that set to what
// the Mac can hold. So nothing that opens the app may bring back more: only a session named with --also is resumed. A config
// that cannot be read counts as such a Mac, since a missed resume is mended by hand and a mass resume froze the mini.
export const appRestores = (deps) => { try { return Boolean(deps.keepOpen?.()); } catch { return true; } };
// There, a session cut off mid-turn before this app process started is not working, though its history still ends in a turn;
// asking it for a checkpoint would load it.
export function liveSessions(deps, sessions, startedAt) {
  if (!appRestores(deps)) return sessions;
  return sessions.map((s) => (s.state === 'busy' && !s.running && !(startedAt && tookTurnSince(deps.history(s.id).lines, startedAt)) ? { ...s, state: 'idle', why: 'cut off before this app process started' } : s));
}

export const settleText = ({ by, stallSec, why, what = 'the GitHub Copilot app restarts', own = false }) => `Heads up: ${what}${why ? ` for ${why}` : ''}, as soon as every working session is ready and no later than about ${hhmm(by)}. Keep working normally; do not stop, drop background watches, or sit idle waiting for other sessions. Save a checkpoint soon (commit and push, or save to your task notes, anything not yet in git or your session), then put a line of its own that is exactly ${READY} in a message and keep going, committing and pushing incrementally until the restart happens. If stopping your background lanes (subagents, shell jobs) right now would lose work you cannot redo from pushed state, put instead a line of its own, ${DEFER}: <n> lanes running, about <m> min, and keep working; the restart waits for you and asks again when your estimate is up. A session that has not deferred and goes ${stallSec < 120 ? `${stallSec} seconds` : `${Math.round(stallSec / 60)} minutes`} without a step is not waited for. ${own ? 'The app reopens its own sessions afterwards, and no message to resume is sent.' : 'If work is still in flight, you will get a message to resume once the app is back.'}`;
export const recheckText = ({ by, why }) => `Recheck for the restart${why ? ` for ${why}` : ''}: have you saved a checkpoint yet? Put a line of its own, ${READY} or ${DEFER}: <n> lanes running, about <m> min again, and keep working normally until the restart happens; do not sit idle waiting. The restart goes ahead at about ${hhmm(by)} whatever the answers.`;
export const cancelText = ({ why }) => `The restart${why ? ` for ${why}` : ''} was called off: the app did not quit and is still running, so nothing was stopped. Carry on with what you were doing; there is nothing to resume.`;

// Only the original app can take a cancellation message saying that nothing stopped.
export function stopped(args) {
  if (!args.run) return finishStop(args);
  return args.run.stopping ??= finishStop(args);
}

async function finishStop({ sig, run, opts = {}, deps, log = () => {} }) {
  if (run) run.stopped = true;
  log(`stopped by ${sig}`);
  // Quit may already be in flight. Its answer decides whether to cancel or leave the handoff.
  if (run?.quitPending) await run.quitPending.catch(() => {});
  const at = new Date(deps.now()).toISOString();
  const asked = run?.asked || [];
  const beforeQuit = !run?.quitting;
  const stillRunning = beforeQuit && run?.sameApp && await run.sameApp();
  let told = [];
  if (stillRunning && asked.length) {
    let timeout;
    told = await Promise.race([
      Promise.all(asked.map((id) => sendTo(deps, id, cancelText({ why: opts.why }), 15000).then((r) => ({ id, ok: Boolean(r.ok) }), () => ({ id, ok: false })))),
      new Promise((res) => { timeout = setTimeout(() => res(null), 60000); }),
    ]).finally(() => clearTimeout(timeout));
    log(told ? `restart called off: told ${told.filter((r) => r.ok).length} of ${asked.length} asked sessions to carry on` : 'restart called off: the sessions did not all answer in time');
  }
  const confirmed = (told || []).filter((r) => r.ok).map((r) => r.id);
  let why = `the job received ${sig} before it quit the app`;
  if (!beforeQuit) why = `the job received ${sig} after it sent the quit; the app may be half restarted: read the run log`;
  else if (stillRunning === false) why += '; the original app was no longer running';
  else if (!stillRunning) why += '; could not confirm the original app was running';
  else if (asked.length) why += `; the app accepted messages to carry on for ${confirmed.length} of ${asked.length} sessions`;
  const o = {
    started: run?.started || at, updated: at, state: 'failed', step: `stopped by ${sig}`,
    ...(run?.intent ? { intent: run.intent } : {}),
    ...(run?.queued_sends ? { queued_sends: run.queued_sends } : {}),
    ...(asked.length ? { asked } : {}),
    ...(beforeQuit && asked.length ? { told_to_carry_on: confirmed } : {}),
    failed: { stage: 'stopped', why },
  };
  try { deps.status?.(o); } catch { /* the log has it */ }
  return o;
}

// The command can contain private arguments. Keep only enough to recognise it again.
async function runnerIdentity(pid, procs, deps) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const command = procs.find((p) => p.pid === pid)?.command;
  if (!command || !/(?:^|[ /])housesitter(?:\.mjs)?\s+(?:.*\s)?restart-copilot(?:\s|$)/.test(command)) return null;
  const startedAt = await deps.startedAt(pid);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
  return { pid, startedAt, commandHash: createHash('sha256').update(command).digest('hex') };
}

export async function cancelRun({ stateDir: dir = stateDir(), deps = realDeps({ state: dir }), launchctl = (a) => run('/bin/launchctl', a), uid = process.getuid(), sleep = sleepReal, tries = 90 } = {}) {
  const label = `gui/${uid}/${LABEL}`;
  const status = () => readJson(path.join(dir, 'status.json'));
  const job = status();
  const changed = { ok: false, why: 'could not confirm the same restart is still running; check housesitter restart-copilot --status' };
  if (job?.state !== 'running' || !job.started || runInProgress(dir)?.started !== job.started) return changed;
  const owner = job.runner;
  if (owner) {
    const service = await launchctl(['print', label]);
    const running = await runnerIdentity(owner.pid, await deps.ps({ checked: true }) || [], deps);
    const current = status();
    if (!running || running.startedAt !== owner.startedAt || running.commandHash !== owner.commandHash ||
        current?.state !== 'running' || current.started !== job.started || current.runner?.pid !== owner.pid) return changed;
    const detached = service.code === 0 && Number(/^\s*pid = (\d+)\s*$/m.exec(service.stdout)?.[1]) === owner.pid;
    if (!detached && !deps.kill(owner.pid, 'SIGTERM')) return changed;
    if (detached && (await launchctl(['bootout', label])).code !== 0) return changed;
  } else {
    // Older jobs recorded no process. Never infer a foreground pid from a name.
    const r = await launchctl(['bootout', label]);
    if (r.code !== 0) return { ok: false, why: `could not stop the restart: ${r.stderr.trim()}; check housesitter restart-copilot --status` };
  }
  for (let i = 0; i < tries; i++) {
    const s = readState(dir);
    if (s.started !== job.started) return changed;
    if (s.state !== 'running') return s.failed?.stage === 'stopped' ? { ok: true, state: s } : changed;
    await sleep(1000);
  }
  return { ok: false, why: 'the job was told to stop but its status still says running; read it with housesitter restart-copilot --status' };
}

// When to ask a deferring session again: its own estimate, kept between recheckMin and recheckMax.
export const recheckAfter = (reply, t) => Math.min(t.recheckMax, Math.max(t.recheckMin, reply.minutes == null ? t.recheckMax / 2 : reply.minutes * 60000));

// Is this session done settling? { outcome, reply }; outcome is null while it is still getting there. Done when it said
// ready, its turn ended (idle; a session asked again must have taken a turn first), it has gone `settle` ms without a step
// (stalled; not for a session that deferred, which said it is working), or `settleMax` ms have passed since the first ask.
// A session that deferred is waited for until its next answer or the ceiling.
export function settleVerdict({ state, lines, mtime, askedAt, firstAskedAt, now, settle, settleMax, deferred = false }) {
  const reply = lastReply(lines, askedAt);
  if (reply?.kind === 'ready') return { outcome: 'ready', reply };
  if (now - firstAskedAt >= settleMax) return { outcome: 'capped', reply };
  if (reply?.kind === 'defer') return { outcome: null, reply };
  if (state !== 'busy') return askedAt > firstAskedAt && !tookTurnSince(lines, askedAt) ? { outcome: null, reply } : { outcome: 'idle', reply };
  if (!deferred && now - Math.max(askedAt, mtime || 0) >= settle) return { outcome: 'stalled', reply };
  return { outcome: null, reply };
}

// The quit menu item in a hackamore `ls` reply, or null.
export function quitItem(ls) {
  const menu = (ls?.actions || []).find((a) => a.name === 'menu');
  return (menu?.input?.properties?.item?.enum || []).find((i) => / > Quit\b/.test(i)) || null;
}

export function plist({ node, bin, args, env = {}, log }) {
  const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const envs = Object.entries(env).map(([k, v]) => `    <key>${x(k)}</key><string>${x(v)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${[node, bin, ...args].map((a) => `    <string>${x(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>EnvironmentVariables</key>
  <dict>
${envs}
  </dict>
  <key>StandardOutPath</key><string>${x(log)}</string>
  <key>StandardErrorPath</key><string>${x(log)}</string>
</dict>
</plist>
`;
}

// ---------- the Mac ----------

const run = (file, argv, { timeoutMs = 30000 } = {}) => new Promise((res) => {
  execFile(file, argv, { timeout: timeoutMs, maxBuffer: 64 << 20 }, (err, stdout, stderr) => res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, timedOut: Boolean(err?.killed), stdout: String(stdout || ''), stderr: String(stderr || '') }));
});

// The hackamore this package depends on, run with the node that runs housesitter.
export function bundledHackamore() {
  try { return [process.execPath, path.join(path.dirname(fileURLToPath(import.meta.resolve('@ouro.bot/hackamore'))), '..', 'bin', 'hackamore.mjs')]; } catch { return null; }
}

// A hackamore command as an argv. An array or a JSON array is taken as is; a string naming a file is one program (its
// path may hold spaces); any other string is a command line ("npx hackamore") split on whitespace.
export function hackamoreArgv(given) {
  if (!given) return null;
  if (Array.isArray(given)) return given.length ? given.map(String) : null;
  const s = String(given).trim();
  if (s.startsWith('[')) { try { const a = JSON.parse(s); if (Array.isArray(a) && a.length && a.every((x) => typeof x === 'string')) return a; } catch { /* a plain string */ } }
  if (fs.existsSync(s)) return [s];
  return s.split(/\s+/);
}

export function realDeps({ copilotHome = path.join(os.homedir(), '.copilot'), home = os.homedir(), hackamore = null, state = stateDir(), config = configPath(), warn = () => {} } = {}) {
  const given = hackamore || process.env.HOUSESITTER_HACKAMORE || which('hackamore');
  const cmd = hackamoreArgv(given) || bundledHackamore();
  const app = shepherdDeps({ copilotHome });
  const owedFile = path.join(state, 'owed-resume.json');
  const pending = (key) => {
    const record = readJson(owedFile);
    return record && Date.now() - Date.parse(record.at) < 6 * 3600000 && Array.isArray(record[key]) ? record[key] : [];
  };
  return {
    home: copilotHome,
    selfPid: process.pid,
    restartDir: state,
    lastWrite: (o) => writeJson(path.join(state, 'last.json'), o),
    status: (o) => {
      const file = path.join(state, 'status.json');
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(o, null, 2), { mode: 0o600 });
      fs.renameSync(`${file}.${process.pid}`, file);
    },
    // Shepherd's record of a resume (the health watch reads it): its own state folder, under this home.
    shepherdState: shepherdStateDir(home),
    inspectRetainedDeliveries,
    hackamore: cmd,
    skipList: () => readSkipConfig(config, warn),
    keepOpen: () => loadConfig().keep_app_open === true,
    now: () => Date.now(),
    sleep: sleepReal,
    ps: async ({ checked = false } = {}) => {
      const r = await run('/bin/ps', ['-axo', 'pid=,ppid=,command=']);
      const ps = parsePs(r.stdout);
      return checked && (r.code !== 0 || !ps.length) ? null : ps;
    },
    footprintMb: async (pids) => { const m = parseFootprints((await run('/usr/bin/footprint', [...pids.flatMap((p) => ['-p', String(p)]), '--noCategories'])).stdout); return m.size ? Math.round([...m.values()].reduce((a, b) => a + b, 0)) : null; },
    startedAt: async (pid) => Date.parse((await run('/bin/ps', ['-o', 'lstart=', '-p', String(pid)])).stdout.trim()),
    // The app's database, histories and socket: Shepherd's.
    sql: guard(app.sql),
    historySize: app.historySize,
    history: app.history,
    // sendTo puts a compressed history back first, so it needs Shepherd's history path and gunzip.
    historyPath: app.historyPath,
    gunzip: app.gunzip,
    hk: async (argv, { timeoutMs = 60000 } = {}) => {
      const r = await run(cmd[0], [...cmd.slice(1), ...argv], { timeoutMs });
      let json = null; try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
      return { code: r.code, json, timedOut: r.timedOut, text: (r.stderr || r.stdout).trim().slice(0, 300) };
    },
    kill: (pid, sig) => { if (!(pid > 1) || pid === process.pid) return false; try { process.kill(pid, sig); return true; } catch { return false; } },
    alive: pidAlive,
    scratch: {
      list: () => { const root = path.join(home, '.local', 'agency', 'plugins', 'sessions'); try { return fs.readdirSync(root).map((n) => ({ dir: path.join(root, n), name: n })); } catch { return []; } },
      remove: (dir) => fs.rmSync(dir, { recursive: true, force: true }),
    },
    open: async (appName, { background }) => run('/usr/bin/open', [...(background ? ['-g'] : []), '-a', appName]),
    exchange: guard(app.exchange),
    appExe: async (dir) => (await run('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(dir, 'Contents', 'Info.plist')])).stdout.trim() || null,
    // Which app process (pid and start time) has had its sessions resumed already, so two resumers never both send.
    generation: {
      get: () => { try { return JSON.parse(fs.readFileSync(path.join(state, 'resumed.json'), 'utf8')).key || null; } catch { return null; } },
      set: (key, by) => { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(path.join(state, 'resumed.json'), JSON.stringify({ key, by, at: new Date().toISOString() })); },
    },
    // True once per login (the login window's pid names it).
    loginClaim: () => {
      const id = String(spawnSync('/usr/bin/pgrep', ['-x', 'loginwindow'], { encoding: 'utf8' }).stdout || '').split('\n')[0].trim();
      if (!id) return false;
      const f = path.join(state, `login-${id}`);
      if (fs.existsSync(f)) return false;
      try { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(f, new Date().toISOString()); for (const old of fs.readdirSync(state)) if (/^login-\d+$/.test(old) && old !== `login-${id}`) fs.rmSync(path.join(state, old), { force: true }); } catch { return false; }
      return true;
    },
    // Only ids are owed a message. A crash snapshot's candidates still need Shepherd's finished-turn check.
    owed: {
      get: () => pending('ids'),
      candidates: () => pending('candidates'),
      set: (ids, why, candidates = []) => {
        if (ids.length || candidates.length) writeJson(owedFile, { ids, candidates, why, at: new Date().toISOString() });
      },
      clear: () => fs.rmSync(owedFile, { force: true }),
    },
    restartState: () => readJson(path.join(state, 'status.json')),
    // Every pass is recorded. Shepherd keeps the resume record (resume-last.json) when a resume sent anything, so a later "already resumed" pass never replaces it.
    heldBack: (list) => { try { fs.mkdirSync(state, { recursive: true }); fs.appendFileSync(path.join(state, 'held-back.log'), list.map((x) => `${JSON.stringify({ at: new Date().toISOString(), ...x })}\n`).join('')); } catch { /* a courtesy */ } },
    recorded: (o) => { try { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(path.join(state, 'resume-only.json'), JSON.stringify(o)); } catch { /* a courtesy */ } },
    appDir: (name) => ['/Applications', '/System/Applications', path.join(os.homedir(), 'Applications')].map((d) => path.join(d, `${name}.app`)).find((p) => fs.existsSync(p)) || null,
  };
}

// ---------- the steps ----------

// Hackamore's others-see actions need --why. A restart someone asked for forwards their words; a scheduled one names its job.
export const hackamoreWhy = (why) => String(why || '').trim() || "Housesitter's scheduled restart-copilot job, which Ari installed on this Mac to restart the app after plugin or macOS updates";

// `same` says whether the app is still the process this restart decided about: the wait for a person can last minutes, and
// someone may have restarted it meanwhile.
async function hackamoreQuit(deps, app, { personWaitMs, log, why, run, same, checkSends }) {
  const ls = await deps.hk(['ls', app]);
  if (ls.code !== 0 || !ls.json) return { ok: false, why: `hackamore ls ${app} failed: ${ls.text || `exit ${ls.code}`}` };
  const item = quitItem(ls.json);
  if (!item) return { ok: false, why: `hackamore sees no Quit menu item in ${app} (it may be protected or have no menu bar)` };
  const input = JSON.stringify({ item, app });
  for (const end = deps.now() + personWaitMs; ;) {
    if (run.stopped) return { ok: false, why: 'restart cancelled' };
    await checkSends();
    if (!await same()) return { ok: false, why: 'the app was restarted or closed while this restart waited; nothing was quit' };
    if (run.stopped) return { ok: false, why: 'restart cancelled' };
    const r = await deps.hk(['do', 'menu', input, '--why', hackamoreWhy(why)]);
    if (r.code === 0) return { ok: true, method: 'menu', item };
    const code = r.json?.code || null;
    if (code === 'person-active' && deps.now() < end) { log(`someone is using the Mac; waiting to quit ${app} (hackamore: ${r.json?.problem || code})`); await deps.sleep(10000); continue; }
    return { ok: false, code, why: `hackamore refused the Quit menu item: ${r.json?.problem || r.text || `exit ${r.code}`}${r.json?.fix ? ` (${r.json.fix})` : ''}` };
  }
}

const QUIT_BUTTON = /^(quit|quit anyway|quit and stop|quit now|stop (all )?(sessions )?and quit|force quit|quit github( copilot)?)$/i;

// What a read of the app shows that could be a quit confirmation: buttons, any system alert. Changes nothing.
async function readDialog(deps, app) {
  const ls = await deps.hk(['ls', app]);
  if (ls.code !== 0 || !ls.json) return { buttons: [], summary: `hackamore ls failed: ${ls.text || `exit ${ls.code}`}` };
  const els = ls.json.state?.elements || [];
  const quit = els.filter((e) => e.role === 'button' && QUIT_BUTTON.test(String(e.label || '').trim()));
  const alerts = (ls.json.state?.alerts || []).map((a) => a.owner || 'unknown');
  return { quit, alerts, buttons: els.filter((e) => e.role === 'button').length, summary: alerts.length ? `system alert: ${alerts.join('; ')}` : quit.length ? `Quit button: "${quit[0].label}"` : 'no confirmation dialog, no Quit button, no system alert on screen' };
}

// Press the Quit button of a confirmation the app put up after the Quit menu item (each label once).
async function answerQuitDialog(deps, app, answered, why) {
  const d = await readDialog(deps, app);
  if (d.alerts?.length) return { pressed: null };
  const b = (d.quit || []).find((e) => !answered.includes(e.label));
  if (!b) return { pressed: null };
  answered.push(b.label);
  const r = await deps.hk(['do', 'click', JSON.stringify({ element: b.ref, app }), '--why', hackamoreWhy(why)]);
  return { pressed: r.code === 0 ? b.label : null, why: r.code === 0 ? null : r.text };
}

// The whole plan from what is true now; changes nothing. Used by --dry-run and by the real run's first step.
// The agent runtime's scratch folders are named agency-plugin-<id>.p<pid>. A restart leaves those of the processes it killed,
// and the runtime sweeps them at its next start, slowly enough on a busy Mac to time a session's start out. While the app is
// down they are removed here. A pid is checked for life right before its folder goes, and a live one is never touched.
export function clearDeadScratch(deps) {
  if (!deps.scratch || !deps.alive) return { removed: 0, kept: 0 };
  let removed = 0, kept = 0;
  for (const { dir, name } of deps.scratch.list()) {
    const m = /^agency-plugin-.+\.p(\d+)$/.exec(name);
    if (!m) continue;
    if (deps.alive(Number(m[1]))) { kept += 1; continue; }
    try { deps.scratch.remove(dir); removed += 1; } catch { kept += 1; }
  }
  return { removed, kept };
}

const previewTarget = ({ id, title, why, checkFinished }) => ({ id, title, why, check_finished: Boolean(checkFinished) });

function resumeTargets({ before, after, opts, skip, startedAt }, deps) {
  const own = appRestores(deps);
  const also = (opts.also || []).filter((id) => !skip.some((p) => id.startsWith(p))).map((id) => after.find((s) => s.id.startsWith(id))?.id || id);
  const prior = new Map(before.map((s) => [s.id, s]));
  if (!own) {
    const owed = new Set(deps.owed?.get?.());
    const candidates = new Set(deps.owed?.candidates?.());
    for (const s of after) {
      if (s.stale || (!owed.has(s.id) && !candidates.has(s.id))) continue;
      if (startedAt && !s.oversize && tookTurnSince(deps.history(s.id).lines, startedAt)) continue;
      if (owed.has(s.id)) also.push(s.id);
      else if (prior.get(s.id)?.state !== 'busy') prior.set(s.id, { ...s, state: 'busy', why: 'appeared busy before recovery' });
    }
  }
  return pickTargets({ before: [...prior.values()], after, also }).filter((x) => !own || also.includes(x.id));
}

export async function plan(opts, deps) {
  const app = opts.app || DEFAULT_APP;
  const dir = deps.appDir(app);
  if (!dir) throw new Refusal('input-invalid', `no app called ${app} in /Applications, /System/Applications or ~/Applications: pass --app with the app's name`);
  const procs = await deps.ps();
  const main = findMain(procs, dir, await deps.appExe?.(dir));
  const skip = skipOf(opts, deps);
  const sessions = opts.stand_in ? [] : liveSessions(deps, await snapshot(deps, undefined, skip), main && await deps.startedAt(main.pid));
  const busy = sessions.filter((s) => s.state === 'busy');
  const targets = resumeTargets({ before: sessions, after: sessions, opts, skip }, deps);
  let quit;
  if (opts.sigterm) quit = { method: 'sigterm', pid: main?.pid || null };
  else if (!deps.hackamore) quit = { method: 'unavailable', why: 'hackamore is not on PATH: install it, pass --hackamore "<command>", or pass --sigterm' };
  else {
    const ls = await deps.hk(['ls', app]);
    const item = ls.code === 0 ? quitItem(ls.json) : null;
    // A running app whose menu bar hackamore cannot read is not answering its UI (a frozen web view): the menu quit can never
    // work, so SIGTERM to the exact pid is the only way out. Without this a frozen app could not be restarted unattended.
    if (item) quit = { method: 'menu', item, via: deps.hackamore.join(' '), gate: ls.json?.state?.gate || undefined };
    else if (ls.code === 0 && main) quit = { method: 'sigterm', pid: main.pid, fallback: `hackamore sees no Quit menu item in ${app} (its UI is not answering): SIGTERM instead` };
    else quit = { method: 'unavailable', why: ls.code === 0 ? `hackamore sees no Quit menu item in ${app}` : `hackamore ls ${app} failed: ${ls.text}` };
  }
  return {
    app, bundle: dir, pid: main?.pid || null, running: Boolean(main), family: main ? family(procs, main.pid, dir).length : 0,
    sessions: { total: sessions.length, busy: busy.length, idle: sessions.length - busy.length, by_mode: sessions.reduce((m, s) => { m[s.mode || 'default'] = (m[s.mode || 'default'] || 0) + 1; return m; }, {}) },
    ask_to_settle: busy.map((s) => ({ id: s.id, title: s.title, mode: s.mode, why: s.why })),
    resume: targets.map(previewTarget),
    quit,
    relaunch: `open -a "${app}"`,
    resume_enabled: Boolean(opts.resume),
    steps: [
      `ask ${busy.length} working session(s) to save a checkpoint and keep working (ready, or defer with the lanes they have running); wait until all are ready, up to ${Math.round(((opts.t?.settleMax) ?? T.settleMax) / 60000)} min`,
      quit.method === 'menu' ? `quit with hackamore: do menu "${quit.item}"` : quit.method === 'sigterm' ? `quit with SIGTERM to pid ${quit.pid}${quit.fallback ? ` (${quit.fallback})` : ''}` : `cannot quit: ${quit.why}`,
      `wait until all ${main ? family(procs, main.pid, dir).length : 0} process(es) of ${app} have exited`,
      `relaunch: open -a "${app}", wait for its socket`,
      opts.resume && appRestores(deps) ? `the app reopens its own sessions (keep_app_open); resume only the ${targets.length} named with --also` : opts.resume ? 'check for finished turns after relaunch, resume unfinished work and sessions owed a message or named with --also, then verify each took a turn' : 'no resume (add --resume)',
    ],
  };
}

// Only an accepted quit can be handed over. A refusal, a completed run and a pre-quit stop carry no intent.
export function pendingRestart(deps, app) {
  const s = deps.restartState?.(), p = s?.intent;
  if (!p || !p.started || p.started !== s.started || p.app !== app || !p.from || !Array.isArray(p.before)) return null;
  const age = deps.now() - p.at;
  if (!(age >= 0 && age < 15 * 60000)) return null;
  return (s.state === 'failed' && s.failed?.stage === 'stopped') ||
    (s.state === 'running' && deps.now() - Date.parse(s.updated) > 600000) ? p : null;
}

export function hubWait(problems) {
  if (problems.includes('steer-busy')) return 'Another Agency Hub check is in progress';
  if (problems.includes('hub-restarting')) return 'Agency Hub keeps restarting';
  if (problems.includes('hub-starting')) return 'Agency Hub is still starting';
  if (problems.includes('repair-wait')) return 'Agency Hub is waiting for the next repair check';
  if (problems.length === 1 && problems[0] === 'service-unread') return 'Agency Hub has not confirmed this Mac is back online';
  return null;
}

export function steeringStep({ ok, why }) {
  if (ok) return 'Agency Hub still tracks every session (the laptop can see and drive them)';
  const wait = typeof why === 'string' && hubWait(why.split(', '));
  return wait ? `${wait}; check again with housesitter steer` : `Agency Hub's route is not intact: ${why}`;
}

// Runs the sequence and keeps status.json current (state running|done|failed, the step, when), which the Mac's peer
// watch reads: a job that dies mid-way leaves "running" with an old time, and that is how someone learns of it.
// `run` is filled in as the job goes (who it asked, whether it has sent the quit) so that a job stopped from outside can say
// what it left behind and tell the sessions it asked to carry on.
// Two of these at once do no harm: each quits only the exact app process it saw when it started (restartSteps), so the one
// that comes second finds another process, or none, and quits nothing.
export async function restart(opts, deps, log = () => {}, run = {}) {
  if (opts.takeover && pendingRestart(deps, opts.app)?.started !== opts.takeover.started) return { retry: true };
  try {
    return await runRestart(opts, deps, log, run);
  } finally {
    // The CLI exits when restart returns, even if signal handling is still notifying sessions.
    if (run.stopping) await run.stopping;
  }
}

async function runRestart(opts, deps, log, run) {
  const started = opts.takeover?.started || new Date(deps.now()).toISOString();
  run.started = started;
  const write = (o) => {
    try {
      // Another restart may start during a long hold, and the record is its own from then on.
      const other = run.held && deps.restartState?.()?.started;
      if (other && other !== started) return;
      deps.status?.({
        started, updated: new Date(deps.now()).toISOString(),
        ...(o.state === 'running' && run.runner ? { runner: run.runner } : {}),
        ...(run.asked?.length ? { asked: run.asked } : {}),
        ...(o.state === 'running' && run.intent ? { intent: run.intent } : {}),
        ...(run.queued_sends ? { queued_sends: run.queued_sends } : {}),
        ...o,
      });
    } catch { /* the status file is a courtesy */ }
  };
  run.write = write;
  const r = await restartSteps({ ...opts, run }, deps, (m) => { log(m); if (!run.stopped) write({ state: 'running', step: m.split(/ \{|\n/)[0] }); });
  if (run.stopped) return r;
  if (r.restarted_at && !r.failed) {
    // The app can restart itself right after a relaunch (an update): mark the process that is up now too.
    try {
      const dir = deps.appDir(r.app), m = findMain(await deps.ps(), dir, await deps.appExe?.(dir));
      if (m) deps.generation?.set(`${m.pid}:${(await deps.startedAt(m.pid)) || ''}`, 'restart-copilot');
    } catch { /* the marker only stops a second resumer */ }
    if (deps.restartSnapshot && !opts.stand_in) {
      try {
        const v = await recordRestart(deps, started, r, run.beforeResumes);
        if (!v.ok && v.problems.length) r.failed = { stage: 'verify', why: problemsText(v.problems) };
        if (v.unchecked) { r.unchecked = v.unchecked; log(uncheckedText(v.unchecked)); }
        if (v.catching_up) { r.catching_up = v.catching_up; log(catchingUpText(v.catching_up)); }
      } catch (e) { r.failed = { stage: 'verify', why: `could not record restart verification: ${e.message}` }; }
      if (r.failed) { r.ok = false; log(`FAILED at verify: ${r.failed.why}`); }
    }
  }
  const not = r.not_resumed || (r.resume || []).filter((x) => !isDone(x.outcome)).map((x) => x.id);
  const archived = (r.resume || []).filter((x) => isGone(x.outcome)).map((x) => x.id);
  write({ state: r.ok ? 'done' : 'failed', step: r.failed ? `failed at ${r.failed.stage}` : 'finished', quit_sent: Boolean(run.quitting),
    ...(r.restarted_at && r.failed?.stage !== 'relaunch' ? { restarted_at: r.restarted_at } : {}), ...(r.failed ? { failed: r.failed } : {}), ...(not.length ? { not_resumed: not } : {}), ...(archived.length ? { archived } : {}) });
  if (opts.takeover) {
    deps.lastWrite?.(r);
    recordIncident(deps.restartDir, { kind: r.kind, at: new Date(deps.now()).toISOString(), restarted_at: r.restarted_at, ok: r.ok, failed: r.failed,
      resumed: r.resume_summary?.resumed ?? 0, already_continued: r.resume_summary?.already_continued ?? 0, not_resumed: not });
  }
  return r;
}

async function restartSteps(opts, deps, log) {
  const t = { ...T, ...Object.fromEntries(Object.entries(opts.t || {})) };
  const app = opts.app || DEFAULT_APP;
  const report = { ok: false, app, started_at: opts.run.started, steps: [] };
  const step = (name, extra = {}) => { report.steps.push({ step: name, at: new Date(deps.now()).toISOString(), ...extra }); log(`${name}${Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : ''}`); };
  const fail = (stage, why) => { report.failed = { stage, why }; step(`FAILED at ${stage}`, { why }); return report; };

  if (opts.takeover) {
    const intent = opts.takeover;
    const saved = handoff(intent);
    if (saved) {
      opts.run.previous = saved.previous;
      opts.run.queued_sends = report.queued_sends = saved.status;
    }
    opts.run.intent = intent;
    opts.run.quitting = true;
    report.kind = 'planned-restart';
    report.started_at = intent.started;
    report.before = intent.before;
    step('finishing the planned restart');
    const args = { opts: { ...opts, ...intent.options }, deps, log, report, step, fail, t, app, before: intent.before, lanes: new Map(intent.lanes) };
    if (opts.current) {
      report.restarted_at = new Date(opts.current.startedAt).toISOString();
      return finishResumes({ ...args, startedAt: opts.current.startedAt });
    }
    return relaunch({ ...args, dir: deps.appDir(app), mainBefore: { pid: intent.pid } });
  }

  const p = await plan(opts, deps);
  const dir = p.bundle;
  // safe_point: stop after the sessions are at a safe point and hand them to the caller, with the app left running.
  if (!p.running && !opts.safe_point) return fail('before', `${app} is not running: nothing to restart: open it first`);
  if (p.running && p.quit.method === 'unavailable' && !opts.safe_point) return fail('before', p.quit.why);
  const procs0 = p.running ? await deps.ps() : [];
  if (!opts.safe_point) opts.run.runner = await runnerIdentity(deps.selfPid, procs0, deps);
  const mainBefore = findMain(procs0, dir, await deps.appExe?.(dir)) || { pid: null };
  const oldStart = mainBefore.pid ? await deps.startedAt(mainBefore.pid) : null;
  // An unreadable start time proves neither that the original app died nor that it is safe to quit.
  const same = async (ps) => {
    if (!ps) return null;
    if (!ps.some((x) => x.pid === mainBefore.pid && x.command === mainBefore.command)) return false;
    if (!oldStart) return true;
    const start = await deps.startedAt(mainBefore.pid);
    return start ? start === oldStart : null;
  };
  opts.run.sameApp = async () => same(await deps.ps({ checked: true }));
  const before = opts.stand_in || !p.running ? [] : liveSessions(deps, await snapshot(deps, undefined, skipOf(opts, deps)), oldStart);
  report.before = before.map(({ id, title, mode, state, why, interrupted }) => ({ id, title, mode, state, why, interrupted }));
  step('snapshot', { sessions: before.length, busy: before.filter((s) => s.state === 'busy').length, pid: mainBefore.pid });
  const asked = before.filter((s) => s.state === 'busy');
  if (opts.run) opts.run.asked = asked.map((s) => s.id);
  if (asked.length) log(`asked sessions: ${asked.map((s) => s.id).join(' ')}`);

  // 1. Ask the working sessions to reach a safe point. Each answers ready or defer (with its lanes); a deferring session is asked
  // again when its estimate is up. The wait ends when every session is ready, its turn ended or it went quiet, or at the ceiling.
  const lanes = new Map();
  let exited = false;
  if (asked.length) {
    // An interrupted turn can still look busy after the process that owned it died.
    const stillSettling = async () => {
      if (!opts.safe_point && !opts.run.stopped && await opts.run.sameApp() === false) exited = true;
      return !exited && !opts.run.stopped;
    };
    const firstAskedAt = deps.now();
    const by = firstAskedAt + t.settleMax;
    const askAll = () => Promise.all(asked.map((s) => sendTo(deps, s.id, settleText({ by, stallSec: Math.round(t.settle / 1000), why: opts.why, what: opts.what, own: appRestores(deps) }), 30000).then((r) => ({ id: s.id, ...r }))));
    let sent = await askAll();
    // A busy laptop can be slow to take a message while its menu still answers: that is a slow app, not a frozen one, and quitting it
    // would stop every working session without a safe point. Ask again a few times, then call the restart off with nothing touched.
    for (let n = 1; !sent.some((r) => r.ok) && p.quit.method === 'menu' && await stillSettling(); n++) {
      if (n >= t.sendTries) return fail('settle', `none of the ${asked.length} working sessions took the message in ${t.sendTries} tries, though the app's menu answers; nothing was quit, so the sessions carry on. It will try again later`);
      step(`no session took the message but the app's menu answers: it is slow, not frozen; asking again in ${Math.round(t.sendPause / 1000)} s`, { try: n, of: t.sendTries });
      for (let left = t.sendPause; left > 0; left -= 5000) {
        await deps.sleep(Math.min(left, 5000));
        if (!await stillSettling()) break;
      }
      if (exited || opts.run.stopped) break;
      sent = await askAll();
    }
    step('asked to reach a safe point', { asked: asked.length, accepted: sent.filter((r) => r.ok).length, refused: sent.filter((r) => !r.ok).map((r) => `${short(r.id)}: ${r.error || r.reply}`), ceiling: new Date(by).toISOString() });
    // A session that did not take the message has nothing to answer: it counts from the ask like the rest. When none took it,
    // the app is not answering (a frozen app refuses every send): nobody can reach a safe point, so waiting only delays the fix.
    const unreachable = !sent.some((r) => r.ok);
    if (unreachable) step('no session took the message: the app is not answering, so the restart does not wait', { refused: sent.length });
    const st = new Map(asked.map((s) => [s.id, { askedAt: firstAskedAt, outcome: unreachable ? 'unreachable' : null, deferred: null, next: null }]));
    let beat = deps.now();
    for (let open = asked.map((s) => s.id); open.length && !exited && !opts.run.stopped; open = open.filter((id) => !st.get(id).outcome)) {
      await deps.sleep(Math.min(5000, Math.max(250, t.recheckMin / 4)));
      if (!await stillSettling()) break;
      const now = deps.now();
      const states = new Map((await snapshot(deps, undefined, skipOf(opts, deps))).map((x) => [x.id, x.state]));
      for (const id of open) {
        const x = st.get(id), h = deps.history(id);
        const v = settleVerdict({ state: states.get(id) || 'idle', lines: h.lines, mtime: h.mtime, askedAt: x.askedAt, firstAskedAt, now, settle: t.settle, settleMax: t.settleMax, deferred: Boolean(x.deferred) });
        if (v.reply?.kind === 'defer' && x.deferred?.at !== v.reply.at) { x.deferred = v.reply; x.next = v.reply.at + recheckAfter(v.reply, t); }
        if (v.outcome) { x.outcome = v.outcome; continue; }
        if (!x.deferred || now < x.next) continue;
        x.next = now + recheckAfter(x.deferred, t);
        const r = await sendTo(deps, id, recheckText({ by, why: opts.why }), 30000);
        if (r.ok) x.askedAt = now;
        step('asked a deferring session again', { session: short(id), said: `${x.deferred.lanes} lanes, about ${x.deferred.minutes ?? '?'} min`, accepted: r.ok });
      }
      if (now - beat >= t.beat) {
        beat = now;
        const rest = open.filter((id) => !st.get(id).outcome);
        const named = (ids) => ids.map((id) => `${short(id)}${asked.find((x) => x.id === id)?.title ? ` "${asked.find((x) => x.id === id).title}"` : ''}`).join(', ');
        log(`waiting for ${rest.length} session(s): ${rest.filter((id) => st.get(id).deferred).length} deferred${named(rest.filter((id) => st.get(id).deferred)) ? ` (${named(rest.filter((id) => st.get(id).deferred))})` : ''}, ${rest.filter((id) => !st.get(id).deferred).length} still working${named(rest.filter((id) => !st.get(id).deferred)) ? ` (${named(rest.filter((id) => !st.get(id).deferred))})` : ''}; goes ahead by ${new Date(by).toISOString()}`);
      }
    }
    const of = (...k) => asked.filter((s) => k.includes(st.get(s.id).outcome)).map((s) => s.id);
    report.settled = of('idle', 'ready');
    report.said_ready = of('ready');
    report.interrupted_at_quit = of('stalled', 'capped', 'unreachable', null);
    for (const s of asked) if (st.get(s.id).deferred && st.get(s.id).outcome !== 'ready') lanes.set(s.id, { lanes: st.get(s.id).deferred.lanes, minutes: st.get(s.id).deferred.minutes });
    report.deferred_at_quit = [...lanes].map(([id, l]) => ({ id, ...l }));
    step('settle ended', { settled: report.settled.length, said_ready: report.said_ready.length, went_quiet: of('stalled').map(short), ...(of('unreachable').length ? { unreachable: of('unreachable').map(short) } : {}), out_of_time: of('capped').map(short), still_deferring: report.deferred_at_quit.map((d) => `${short(d.id)}: ${d.lanes} lanes`) });
  }

  if (opts.run.stopped) return fail('stopped', 'restart cancelled');
  if (opts.safe_point) {
    const heldSince = new Date(deps.now()).toISOString();
    const holding = (name) => { if (!opts.run.stopped) opts.run.write({ state: 'running', step: name, held_since: heldSince }); opts.run.held = true; };
    const a = await opts.safe_point({ before, asked, lanes, report, holding });
    step(a?.what || 'sessions are at a safe point; the app is left running');
    report.ok = true;
    report.safe_point = true;
    return report;
  }

  // 2. Quit, then wait for every process of the app.
  const checkSends = async () => {
    if (opts.stand_in || opts.run.stopped) return;
    const { previous, status, at } = await beforeQuit(deps, oldStart, skipOf(opts, deps));
    if (opts.run.stopped) return;
    opts.run.previous = previous;
    opts.run.checkedAt = at;
    opts.run.queued_sends = report.queued_sends = status;
    log(`checked retained sends before quit\n  ${renderQueuedSends(status)}`);
  };
  // The state to verify against is the one right before the quit, not the one from when the restart was scheduled.
  if (deps.restartSnapshot) {
    try { writeJson(path.join(deps.restartDir, 'restart-quit-state.json'), { ...await deps.restartSnapshot(), started: opts.run.started, app_started: oldStart || null }); } catch { /* reported at verification */ }
  }
  if (asked.length && (exited || await opts.run.sameApp() === false)) {
    if (opts.run.stopped) return fail('stopped', 'restart cancelled');
    step('the app exited on its own while sessions settled; skipping Quit', { pid: mainBefore.pid });
    return relaunch({ opts, deps, log, report, step, fail, t, app, dir, mainBefore, before, lanes, exited: true, oldStart });
  }
  if (p.quit.method === 'sigterm') await checkSends();
  const psAtQuit = await deps.ps();
  if (!mainBefore.pid || mainBefore.pid === deps.selfPid || !await same(psAtQuit)) return fail('quit', 'the app changed while sessions settled; nothing was quit');
  const familyPids = family(psAtQuit, mainBefore.pid, dir, deps.selfPid);
  const cmdAt = new Map(psAtQuit.map((x) => [x.pid, x.command]));
  if (opts.run.stopped) return fail('stopped', 'restart cancelled');
  opts.run.quitPending = (async () => {
    let q;
    if (p.quit.method === 'sigterm') {
      q = deps.kill(mainBefore.pid, 'SIGTERM') === false ? { ok: false, why: 'could not send SIGTERM to the app' } : { ok: true, method: 'sigterm', pid: mainBefore.pid, ...(p.quit.fallback ? { fallback: p.quit.fallback } : {}) };
    } else q = await hackamoreQuit(deps, app, { personWaitMs: t.person, log, why: opts.why, run: opts.run, checkSends, same: opts.run.sameApp });
    if (!q.ok) return q;
    opts.run.quitting = true;
    if (oldStart && !opts.stand_in && !opts.while_down) {
      opts.run.intent = {
        started: opts.run.started, at: deps.now(), app, pid: mainBefore.pid, from: `${mainBefore.pid}:${oldStart}`,
        deliveries: { started: opts.run.started, from: `${mainBefore.pid}:${oldStart}`, at: opts.run.checkedAt, previous: opts.run.previous },
        before: before.filter((s) => s.state === 'busy' || s.interrupted).map(({ id, state, interrupted, stale, why }) => ({ id, state, interrupted, stale, why })), lanes: [...lanes],
        options: { resume: Boolean(opts.resume), why: opts.why, skip: skipOf(opts, deps), also: opts.also || [] },
      };
    }
    return q;
  })();
  const q = await opts.run.quitPending;
  if (opts.run.stopped) return fail('stopped', 'restart cancelled');
  if (!q.ok) {
    if (!await opts.run.sameApp() || opts.run.stopped) return fail('quit', q.why);
    const cancel = await Promise.all(asked.map((x) => sendTo(deps, x.id, cancelText({ why: opts.why }), 30000)));
    step('restart called off: told the sessions to carry on', { told: cancel.filter((r) => r.ok).length, of: asked.length });
    return fail('quit', q.why);
  }
  step('quit sent', { method: q.method, ...(q.item ? { item: q.item } : {}), ...(q.fallback ? { why: q.fallback } : {}) });
  // A pid counts only while it still runs the command it ran at the quit: pids get reused.
  const pids = new Set(familyPids);
  const ownsPid = (x) => pids.has(x.pid) && x.command === cmdAt.get(x.pid);
  const alive = async () => (await deps.ps()).filter(ownsPid).map((x) => x.pid);
  let left = await alive();
  const quitSentAt = deps.now();
  const answered = [];
  for (let next = deps.now() + t.dialog, end = deps.now() + t.quit; left.length && deps.now() < end;) {
    await deps.sleep(1000);
    left = await alive();
    // The app asks its window to confirm a quit; if a dialog with a Quit button is up, press it.
    if (left.length && q.method === 'menu' && deps.now() >= next) { next = deps.now() + t.dialog; const d = await answerQuitDialog(deps, app, answered, opts.why); if (d.pressed) step('the app asked to confirm the quit; answered it', { button: d.pressed, via: 'hackamore' }); }
  }
  if (left.length) {
    // The app did not finish the quit by itself. Its window confirms a quit and waits for the answer (strings in the app:
    // "No app window is ready to handle Quit. The app is still running."), and nothing in the app's log shows it starting
    // to exit; so this is the usual path when it is busy, not a surprise. Ask the app itself to stop first so it can
    // close its sessions, then what its own stop leaves.
    const seen = await readDialog(deps, app);
    left = await alive();
    const mainLeft = mainBefore && left.includes(mainBefore.pid);
    const alert = seen.alerts?.length ? `; a system alert is open (${seen.alerts.join(', ')})` : '';
    step(`the app did not quit within ${Math.round((deps.now() - quitSentAt) / 1000)} s of the Quit item${mainLeft ? ` (its own process ${mainBefore.pid} is still running)` : ''}${alert}; stopping it with SIGTERM to exact pids`, { alive: left.length, dialog: seen.summary });
    if (mainLeft) {
      deps.kill(mainBefore.pid, 'SIGTERM');
      for (const end = deps.now() + Math.min(t.quit, 15000); left.includes(mainBefore.pid) && deps.now() < end;) { await deps.sleep(1000); left = await alive(); }
    }
    if (left.length) {
      step('stragglers after the app stopped; SIGTERM to exactly these pids', { pids: left });
      for (const pid of left) deps.kill(pid, 'SIGTERM');
      for (const end = deps.now() + Math.min(t.quit, 20000); left.length && deps.now() < end;) { await deps.sleep(1000); left = await alive(); }
    }
  }
  if (left.length) {
    // SIGTERM and its grace did not end them: SIGKILL exactly these pids, each re-checked against its own command first.
    const ps = await deps.ps();
    const mine = left.filter((pid) => { const x = ps.find((p) => p.pid === pid); return x && ownsPid(x); });
    step('stragglers survived SIGTERM; SIGKILL to exactly these pids', { pids: mine, commands: mine.map((pid) => (ps.find((p) => p.pid === pid).command || '').slice(0, 80)) });
    for (const pid of mine) deps.kill(pid, 'SIGKILL');
    for (const end = deps.now() + Math.min(t.quit, 10000); left.length && deps.now() < end;) { await deps.sleep(1000); left = await alive(); }
  }
  if (left.length) {
    const why = `${left.length} process(es) of ${app} still running after the quit, a SIGTERM and a SIGKILL: ${left.join(', ')}. Nothing was relaunched; look at them (ps -p ${left[0]})`;
    await told(deps, `The Copilot app restart could not finish: ${why}. The app is down or stuck and I could not bring it back by myself.`);
    return fail('quit', why);
  }
  step('app exited', { processes: familyPids.length });
  try { const c = clearDeadScratch(deps); if (c.removed || c.kept) step('dead scratch folders cleared', c); } catch { /* a courtesy: never blocks the relaunch */ }

  // A step of the caller's own while the app is down (a macOS update that restarts the Mac). If it takes over, nothing is
  // relaunched here; if it did not start, or the Mac is still up after its wait, the app is relaunched and resumed as usual.
  if (opts.while_down) {
    const a = await opts.while_down({ before, lanes, report });
    step(a.ok ? (a.what || 'handed over: the Mac is restarting') : 'the step while the app is down did not take over; relaunching');
    if (a.ok) { report.ok = true; report.handed_over = a.what || true; return report; }
  }

  return relaunch({ opts, deps, log, report, step, fail, t, app, dir, mainBefore, before, lanes });
}

async function relaunch({ opts, deps, log, report, step, fail, t, app, dir, mainBefore, before, lanes, exited = false, oldStart }) {
  // 3. Relaunch, and do not stop until the app's socket answers and a window is open: retried, and a person is told only
  // when it still will not come back.
  const tries = Math.max(1, t.relaunchTries || 3);
  const readMain = async () => {
    const exe = await deps.appExe?.(dir);
    const ps = await deps.ps({ checked: exited });
    if (!ps) return undefined;
    const main = findMain(ps, dir, exe);
    // A helper can outlive a crash in the same MacOS folder.
    if (exited && exe && !`${main?.command} `.startsWith(`${dir}/Contents/MacOS/${exe} `)) return null;
    return main;
  };
  let main = null, ready = false, startedAt, lastWhy = '';
  for (let n = 1; n <= tries && !ready; n++) {
    main = await readMain();
    if (opts.run.stopped) return fail('stopped', 'restart cancelled');
    if (main === undefined) return fail('relaunch', 'could not check whether the app is already back; check housesitter restart-copilot --status');
    const alreadyBack = exited && Boolean(main);
    if (!main) {
      const opened = await deps.open(app, { background: opts.background !== false });
      if (opened.code !== 0) { lastWhy = `open -a "${app}" failed: ${opened.stderr.trim().slice(0, 200)}`; step(`relaunch try ${n} of ${tries}: ${lastWhy}`); await deps.sleep(t.relaunchPause ?? 5000); continue; }
      for (const end = deps.now() + t.up; !main && deps.now() < end;) { main = await readMain(); if (!main) await deps.sleep(1000); }
      if (!main) { lastWhy = `${app} did not start within ${Math.round(t.up / 1000)} s`; step(`relaunch try ${n} of ${tries}: ${lastWhy}`); continue; }
    }
    startedAt = await deps.startedAt(main.pid);
    if (alreadyBack && main.pid === mainBefore.pid && (!oldStart || !startedAt || startedAt === oldStart)) {
      return fail('relaunch', 'could not confirm that the original app exited; check housesitter restart-copilot --status');
    }
    startedAt ||= deps.now();
    if (opts.run.intent) opts.run.intent.to = `${main.pid}:${startedAt}`;
    report.restarted_at = new Date(startedAt).toISOString();
    step(alreadyBack ? 'the app is already back' : 'relaunched', { pid: main.pid, from: mainBefore.pid, try: n });
    if (opts.stand_in) { report.ok = true; return report; }
    for (const end = deps.now() + t.up; !ready && deps.now() < end;) { ready = await appReady(deps); if (!ready) await deps.sleep(2000); }
    if (opts.run.stopped) return fail('stopped', 'restart cancelled');
    if (ready && alreadyBack) return finishResumes({ opts, deps, log, report, step, t, before, lanes, startedAt });
    if (!ready) { lastWhy = `${app} is running but its socket did not answer within ${Math.round(t.up / 1000)} s`; step(`relaunch try ${n} of ${tries}: ${lastWhy}`);
      if (!alreadyBack && n < tries) { deps.kill(main.pid, 'SIGTERM'); await deps.sleep(t.relaunchPause ?? 5000); } }
  }
  if (!ready) {
    report.not_resumed = before.filter((s) => s.state === 'busy').map((s) => s.id);
    const why = `${lastWhy}; the ${report.not_resumed.length} session(s) that were working (report.not_resumed) were not resumed`;
    await told(deps, `The Copilot app restart could not bring the app back after ${tries} tries: ${why}.`);
    return fail('relaunch', why);
  }
  // A background launch can leave the app running with no window (the Dock says "Running in Background"): open one.
  const hasWindow = async () => (deps.windowOpen ? deps.windowOpen(app, { pid: main.pid }) : windowFromLs(await deps.hk(['ls', app], { timeoutMs: 20000 }), main.pid));
  const win = await hasWindow();
  if (win === null) { await deps.open(app, { background: false }); step('could not read whether the app has a window; asked it to open one'); }
  else if (win === false) {
    let seen = false;
    for (let n = 1; n <= tries && !seen; n++) {
      await deps.open(app, { background: false });
      for (const end = deps.now() + (t.window ?? 15000); !seen && deps.now() < end;) { await deps.sleep(1000); seen = (await hasWindow()) === true; }
      step(seen ? 'the app was running without a window; opened one' : `the app has no window yet (try ${n} of ${tries})`);
    }
    if (!seen) {
      const why = `${app} is running but no window opened after ${tries} tries`;
      await told(deps, `The Copilot app restart: ${why}; someone needs to click it in the Dock.`);
      return fail('relaunch', why);
    }
  }
  step('socket answering');
  // The Hub daemon outlives the app, but the sessions the app brings back must be readable through it: check, and repair at once.
  if (deps.steering) {
    const sr = await deps.steering().catch((e) => ({ ok: false, why: String(e.message || e).slice(0, 120) }));
    report.steering = sr;
    step(steeringStep(sr));
  }
  return finishResumes({ opts, deps, log, report, step, t, before, lanes, startedAt });
}

export async function finishResumes({ opts, deps, log, report, step, t, before, lanes, startedAt }) {
  if (opts.run && (report.queued_sends || opts.takeover)) {
    if (opts.run.stopped) return report;
    const status = await afterStart(deps, opts.run.previous, report.queued_sends, opts.run.intent);
    if (opts.run.stopped) return report;
    opts.run.queued_sends = report.queued_sends = status;
    log(`checked retained sends after relaunch\n  ${renderQueuedSends(status)}`);
  }
  if (deps.restartSnapshot && opts.run && !opts.stand_in) opts.run.beforeResumes = await beforeResumes(deps, opts.run.started, report.restarted_at);
  if (!opts.resume) { report.ok = true; return report; }
  // 4. Resume and verify.
  const leftAlone = [], held = [];
  const res = await resumeAfter({ before, opts, startedAt, restartedAt: deps.now(), t, lanes, includeHeld: true, leftAlone, held }, deps, log);
  report.resume = res;
  report.left_alone = leftAlone;
  report.held = held;
  report.resume_summary = resumeSummary(res, leftAlone, held);
  report.ok = !report.resume_summary.not_resumed && !report.resume_summary.held;
  const not = unheldResults(res, held).filter((r) => !isDone(r.outcome)).map((r) => `${short(r.id)}: ${r.outcome}`);
  step(!res.length && !leftAlone.length && appRestores(deps) ? 'the app reopens its own sessions' : renderSummary(report.resume_summary), { not });
  return report;
}

// Restart keeps a NOT RESUMED row for older callers. Count and display that history only as held.
export function unheldResults(results, held = []) {
  if (!held.length) return results;
  const ids = new Set(held.map((s) => s.id));
  return results.filter((r) => !ids.has(r.id));
}

export function resumeSummary(results, leftAlone = [], held = []) {
  return {
    resumed: results.filter((r) => r.outcome === 'resumed').length,
    already_continued: results.filter((r) => r.outcome === 'already continued').length,
    handed_off: results.filter((r) => r.outcome === 'handed off').length,
    gone: results.filter((r) => isGone(r.outcome)).length,
    left_alone: leftAlone.length,
    held: held.length,
    not_resumed: unheldResults(results, held).filter((r) => !isDone(r.outcome)).length,
  };
}

function renderSummary(s) {
  const counts = [`resumed ${s.resumed}`];
  if (s.already_continued) counts.push(`already continued: ${s.already_continued}`);
  if (s.handed_off) counts.push(`handed off: ${s.handed_off}`);
  if (s.gone) counts.push(`archived or deleted: ${s.gone}`);
  if (s.left_alone) counts.push(`left alone: ${s.left_alone}`);
  if (s.held) counts.push(`held: ${s.held}`);
  if (s.not_resumed) counts.push(`not resumed: ${s.not_resumed}`);
  return counts.join('; ');
}

// Whether the app has a window, from `hackamore ls <app>` (which holds the Accessibility grant): true or false, or null when
// it cannot be read or the screen read belongs to another process. The app's process is named `github`, so it is matched by pid.
export function windowFromLs(r, pid) {
  const st = r?.json?.state;
  if (!st || r.code !== 0 || !st.app) return null;
  if (pid && st.app.pid !== pid) return null;
  return Boolean(st.window);
}

// One message to the agent when a restart cannot finish on its own; best effort.
async function told(deps, text) { try { await deps.tell?.(text); } catch { /* the failure is in the run log too */ } }

export async function resumeAfter({ before, opts, startedAt, restartedAt, t, lanes = new Map(), includeHeld = false, leftAlone = [], held = [] }, deps, log = () => {}) {
  await deps.sleep(t.grace);
  const skip = skipOf(opts, deps);
  const after = await snapshot(deps, undefined, skip);
  const targets = resumeTargets({ before, after, opts, skip, startedAt }, deps);
  // Shepherd sends each resume, checks each turn and writes the record its health watch follows. An over-cap history is
  // held, never resumed: Shepherd's size watch asks its coordinator for a hand-off, or hands off a giant nobody can ask.
  // A caller may still pass deps.handoff to hand it off here.
  const handoff = deps.handoff ? (tg) => deps.handoff(tg, opts.why) : null;
  const results = await resume({ ...deps, handoff, state: deps.shepherdState }, { targets, startedAt, restartedAt, why: opts.why, lanes, t, log, handoff });
  // Shepherd omits two kinds of targets: held histories without a hand-off, and turns it confirmed finished.
  const returned = new Set(results.map((r) => r.id));
  for (const { id, title, why, oversize, sizeWhy, known, checkFinished } of targets) {
    if (returned.has(id)) continue;
    if (oversize) {
      held.push({ id, title, bytes: oversize, why: sizeWhy });
      if (includeHeld && !handoff) results.push({ id, title, why, outcome: 'NOT RESUMED (history over the cap; needs a hand-off)' });
    } else if (known && checkFinished && !lanes.has(id)) {
      leftAlone.push({ id, title, why: 'its last turn finished and no new work followed' });
    }
  }
  if (deps.owed && !appRestores(deps)) {
    const skipped = (id) => skip.some((p) => id.startsWith(p));
    const unresolved = results.filter((r) => !isDone(r.outcome)).map((r) => r.id);
    const ids = [...(deps.owed.get?.() || []).filter(skipped), ...unresolved, ...held.map((s) => s.id)];
    const candidates = (deps.owed.candidates?.() || []).filter(skipped);
    if (ids.length || candidates.length) deps.owed.set([...new Set(ids)], 'unfinished recovery', candidates);
    else deps.owed.clear?.();
  }
  return results;
}

export const stateDir = (home = os.homedir()) => path.join(home, 'Library', 'Caches', 'housesitter', 'restart-copilot');

// footprint output for several pids: Map pid -> MB.
export function parseFootprints(out) {
  const res = new Map();
  for (const m of String(out || '').matchAll(/\[(\d+)\][^\n]*?Footprint:\s*([\d.]+)\s*([KMG]?B)\b/g)) res.set(Number(m[1]), Number(m[2]) * { B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024 }[m[3]]);
  return res;
}

// Is the app up? Only its own process and the memory that process holds say so, never a file a job wrote and never a match on
// a command line (a watcher that names the app matches too). `alive` is null when the memory could not be read.
export async function appLiveness(deps, app = DEFAULT_APP) {
  const g = deps.appDir(app) ? await appGeneration({ app }, deps) : {};
  if (!g.main) return { app, alive: false, pid: null, footprint_mb: null };
  const mb = await deps.footprintMb(family(await deps.ps(), g.main.pid, g.dir, process.pid));
  return { app, alive: mb == null ? null : mb > 0, pid: g.main.pid, started_at: g.startedAt ? new Date(g.startedAt).toISOString() : null, footprint_mb: mb };
}

export const renderLive = (v) => `app: ${v.pid ? `running (pid ${v.pid}, ${v.footprint_mb == null ? 'its memory could not be read' : `${v.footprint_mb} MB of memory`})` : 'NOT RUNNING'}; ${v.keep_open ? 'the heartbeat opens it whenever it is down' : 'not kept open (config keep_app_open)'}`;

export function renderCandidates(targets) {
  return `resume candidates (${targets.length}): ${targets.map((s) => `${short(s.id)}${s.title ? ` ${s.title}` : ''}${s.check_finished ? ' (only if unfinished)' : ''}`).join('; ') || 'none'}`;
}

export function render(r) {
  const L = [];
  L.push(`${r.dry_run ? 'DRY RUN: nothing is changed. ' : ''}${r.app}${r.running ? ` is running (pid ${r.pid}, ${r.family} process(es))` : ' is not running'}`);
  L.push(`sessions: ${r.sessions.total} local, ${r.sessions.busy} working, ${r.sessions.idle} idle; modes ${Object.entries(r.sessions.by_mode).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  r.steps.forEach((s, i) => L.push(`  ${i + 1}. ${s}`));
  L.push(`would ask to settle (${r.ask_to_settle.length}): ${r.ask_to_settle.map((s) => `${short(s.id)} ${s.title || ''}`.trim()).join('; ') || 'none'}`);
  if (r.resume_enabled) L.push(renderCandidates(r.resume));
  return L.join('\n');
}

// Start the real restart as a launchd job that owns it, so it survives the app (and the session that asked) quitting.
export async function detach({ node, bin, args, env, home = os.homedir(), launchctl = (a) => run(process.env.HOUSESITTER_LAUNCHCTL || '/bin/launchctl', a), uid = process.getuid() }) {
  const d = stateDir(home);
  const busy = { ok: false, error: 'a restart is already running; read it with housesitter restart-copilot --status' };
  fs.mkdirSync(d, { recursive: true });
  const label = `gui/${uid}/${LABEL}`;
  const job = await launchctl(['print', label]);
  // bootout sends SIGTERM. Only replace a job launchd confirms has exited.
  if (runInProgress(d) || (job.code === 0 && !/^\s*state = not running\s*$/m.test(job.stdout))) return busy;
  if (job.code === 0) await launchctl(['bootout', label]);
  const log = path.join(d, `run-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
  const file = path.join(d, 'job.plist');
  fs.writeFileSync(file, plist({ node, bin, args, env, log }));
  const r = await launchctl(['bootstrap', `gui/${uid}`, file]);
  return { ok: r.code === 0, log, plist: file, error: r.stderr.trim() };
}

// ---------- resume only (a crash, an update, a login, a reboot) ----------

// An app process is a "generation": its pid and start time. One generation's sessions are resumed once, by whoever
// gets there first (this, or the restart job that relaunched the app).
export async function appGeneration(opts, deps) {
  const app = opts.app || DEFAULT_APP;
  const dir = deps.appDir(app);
  if (!dir) throw new Refusal('input-invalid', `no app called ${app} in /Applications, /System/Applications or ~/Applications: pass --app with the app's name`);
  const main = findMain(await deps.ps(), dir, await deps.appExe?.(dir));
  if (!main) return { dir, main: null };
  const startedAt = (await deps.startedAt(main.pid)) || null;
  return { dir, main, startedAt, key: `${main.pid}:${startedAt ?? ''}` };
}

// A restart job that is running resumes the sessions itself. One that holds for the Mac's restart resumes nothing, however fresh its status is, so its hold's start counts.
const restartRunning = (deps, now) => { const s = deps.restartState?.(); return Boolean(s && s.state === 'running' && now - Date.parse(s.held_since || s.updated || s.started || 0) < 15 * 60000); };

// Resume what the app's last stop left unfinished: every session whose own history says it was working, that nothing
// has continued since this app process started. Restarts nothing. Idempotent per app process.
export async function resumeOnly(opts, deps, log = () => {}) {
  const t = { ...T, ...Object.fromEntries(Object.entries(opts.t || {})) };
  const g = await appGeneration(opts, deps);
  if (!g.main) { log(`${opts.app || DEFAULT_APP} is not running: nothing to resume`); return { ok: true, skipped: 'app not running', resume: [] }; }
  if (!opts.dry_run && deps.generation?.get() === g.key) { log(`app process ${g.key}: already resumed`); return { ok: true, skipped: 'already resumed', key: g.key, resume: [] }; }
  if (!opts.dry_run && restartRunning(deps, deps.now())) { log('a restart-copilot job is running and resumes the sessions itself'); return { ok: true, skipped: 'a restart is running', key: g.key, resume: [], retry: true }; }
  let ready = false;
  for (const end = deps.now() + t.up; !ready && deps.now() < end;) { ready = await appReady(deps); if (!ready) await deps.sleep(2000); }
  if (!ready) return { ok: false, key: g.key, failed: { stage: 'relaunch', why: `the app is running (pid ${g.main.pid}) but its socket did not answer within ${Math.round(t.up / 1000)} s` }, resume: [] };
  // The restart job may have claimed this process while we waited.
  if (!opts.dry_run && deps.generation?.get() === g.key) { log(`app process ${g.key}: resumed by the restart job`); return { ok: true, skipped: 'already resumed', key: g.key, resume: [] }; }
  const app = opts.app || DEFAULT_APP;
  const takeover = pendingRestart(deps, app);
  if (!opts.dry_run && takeover?.to === g.key) {
    // Resume-only may verify a window, never open one. Leave a missing window to the heartbeat.
    const window = deps.windowOpen ? await deps.windowOpen(app, { pid: g.main.pid }) : windowFromLs(await deps.hk(['ls', app]), g.main.pid);
    if (!window) return { ok: true, retry: true, skipped: 'waiting for the planned restart to open a window', resume: [] };
    const r = await runRestart({ ...opts, app, takeover, current: g }, deps, log, {});
    return { ...r, key: g.key };
  }
  if (!opts.dry_run && restartRunning(deps, deps.now())) return { ok: true, skipped: 'a restart is running', key: g.key, resume: [], retry: true };
  const startedAt = g.startedAt || deps.now();
  const skip = skipOf(opts, deps);
  const sessions = await snapshot(deps, undefined, skip);
  // Working now because something started a turn after the app came up: not left over from the stop.
  const before = sessions.map((s) => (s.state === 'busy' && tookTurnSince(deps.history(s.id).lines, startedAt) ? { ...s, state: 'idle', why: 'took a turn since the app started' } : s));
  log(`app process ${g.key}: ${before.filter((s) => s.state === 'busy').length} of ${sessions.length} session(s) appeared busy when the app stopped`);
  if (opts.dry_run) {
    const picked = resumeTargets({ before, after: sessions, opts, skip, startedAt }, deps);
    const heldOf = (tg) => sessions.find((s) => s.id === tg.id)?.oversize;
    const held = picked.filter((tg) => tg.known && heldOf(tg));
    for (const tg of held) log(`${short(tg.id)}${tg.title ? ` "${tg.title}"` : ''}: would NOT resume: history over the cap`);
    return { ok: true, dry_run: true, key: g.key, resume: picked.filter((tg) => tg.known && !heldOf(tg)).map(previewTarget), held: held.map(({ id, title }) => ({ id, title, bytes: heldOf({ id }) })), gone: picked.filter((tg) => !tg.known).map(({ id }) => id) };
  }
  deps.generation?.set(g.key, 'resume-only');
  const leftAlone = [], held = [];
  const res = await resumeAfter({ before, opts, startedAt, restartedAt: startedAt, t, leftAlone, held }, deps, log);
  const summary = resumeSummary(res, leftAlone, held);
  log(renderSummary(summary));
  return { ok: !summary.not_resumed && !summary.held, key: g.key, resume: res, left_alone: leftAlone, held, resume_summary: summary };
}

// Resume-only for every new app process, for as long as this runs (launchd keeps it up; see installKeeper).
export async function watch(opts, deps, log = () => {}, { every = 5000, stop = () => false } = {}) {
  let last = null;
  // The first pass after a login opens a closed app, so its sessions come back after a reboot (once per login: an app the person quit later stays quit).
  const app = opts.app || DEFAULT_APP;
  if (opts.open_at_login && !stop() && deps.loginClaim?.() && !restartRunning(deps, deps.now()) && !pendingRestart(deps, app) && !(await appGeneration(opts, deps)).main) {
    const o = await deps.open(app, { background: true });
    log(o.code === 0 ? `${app} was closed at login: opened it in the background` : `${app} was closed at login and would not open: ${o.stderr.trim().slice(0, 200)}`);
  }
  while (!stop()) {
    try {
      const g = await appGeneration(opts, deps);
      const key = g.main ? g.key : null;
      if (key && key !== last) {
        const r = await resumeOnly(opts, deps, log);
        if (!r.retry) last = key;
        deps.recorded?.({ at: new Date(deps.now()).toISOString(), key, ok: r.ok, skipped: r.skipped || null, resumed: (r.resume || []).map((x) => ({ id: x.id, title: x.title, outcome: x.outcome })), left_alone: r.left_alone, held: r.held, resume_summary: r.resume_summary, failed: r.failed || null });
      }
      if (!key) last = null;
    } catch (e) { log(`watch: ${e.message || e}`); }
    await deps.sleep(every);
  }
}

// ---------- reading the state ----------

// What --status tells: the run in progress or the last one, from status.json (written at every step), last.json (the
// finished report) and the newest run log.
export function readState(dir = stateDir(), now = Date.now(), boot = now - os.uptime() * 1000) {
  const json = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } };
  const st = json('status.json'), last = json('last.json'), resumer = json('resume-only.json');
  let log = null, tail = [];
  try {
    log = fs.readdirSync(dir).filter((f) => /^run-.*\.log$/.test(f)).sort().at(-1) || null;
    if (log) tail = fs.readFileSync(path.join(dir, log), 'utf8').trim().split('\n').slice(-4);
  } catch { /* no folder yet */ }
  const base = { dir, log: log ? path.join(dir, log) : null, tail, resumer };
  if (!st && !last) return { ...base, state: 'none' };
  const sends = savedSends(st || last);
  if (sends) base.queued_sends = sends;
  if (last?.queued_sends) {
    if (sends && (!st || last.started_at === st.started)) last.queued_sends = sends;
    else delete last.queued_sends;
  }
  if (!st) return { ...base, state: last.ok ? 'done' : 'failed', step: last.failed ? `failed at ${last.failed.stage}` : 'finished', started: last.started_at, result: last };
  // A restart of the Mac ends the run that was going, before it can say so.
  if (st.state === 'running' && Date.parse(st.updated || st.started) < boot) Object.assign(st, { state: 'ended', step: `the Mac restarted at ${new Date(boot).toISOString()}, after "${st.step || 'starting'}"` });
  // The newest log can be an older run's: a run that waits for a macOS update writes none of its own.
  if (base.log && Date.parse(log.slice(4, -4).replace(/T(\d+)-(\d+)-(\d+)-/, 'T$1:$2:$3.')) < Date.parse(st.started) - 10000) Object.assign(base, { log: null, tail: [] });
  const age = Math.max(0, Math.round((now - Date.parse(st.updated || st.started)) / 1000));
  // last.json is the report of the run that wrote status.json only once that run has finished.
  const result = st.state !== 'running' && last && Math.abs(Date.parse(last.started_at) - Date.parse(st.started)) < 10000 ? last : null;
  const failed = st.state !== 'running' && verificationFailure(dir, st.restarted_at);
  if (failed) {
    Object.assign(st, { state: 'failed', step: 'failed at verify', failed });
    if (result) Object.assign(result, { ok: false, failed });
  }
  const verified = st.state !== 'running' && st.restarted_at ? json('restart-verified.json') : null;
  const catching_up = verified?.lastRestartAt === Date.parse(st.restarted_at) ? verified?.verified?.catching_up : null;
  if (result) { delete result.catching_up; if (catching_up) result.catching_up = catching_up; }
  return { ...base, state: st.state, step: st.step, started: st.started, updated: st.updated, ...(st.held_since ? { held_since: st.held_since } : {}), age_s: age, stale: st.state === 'running' && age > 600, ...(st.failed ? { failed: st.failed } : {}), ...(st.not_resumed ? { not_resumed: st.not_resumed } : {}), ...(st.archived ? { archived: st.archived } : {}), ...(catching_up ? { catching_up } : {}), result };
}

// A restart job that is running now (its last step under ten minutes ago): starting another would end it mid-way.
// A long hold for the Mac's restart doesn't count: the app runs on, and the heartbeat must look after it all night.
export const runInProgress = (dir = stateDir(), now = Date.now()) => { const s = readState(dir, now); return s.state === 'running' && !s.stale && !(now - Date.parse(s.held_since) > 600000) ? s : null; };

export function renderState(s) {
  if (s.state === 'none') return `no restart has run on this Mac yet${s.resumer ? `\n${renderResumer(s.resumer)}` : ''}`;
  const L = [];
  const head = { running: `RUNNING: ${s.step || 'starting'}`, done: 'DONE', ended: `ENDED: ${s.step}`, failed: `FAILED: ${s.step || ''}` }[s.state] || s.state;
  const unresolved = s.queued_sends?.requests.some((r) => r.after !== 'received');
  L.push(`restart-copilot ${head}${unresolved ? '; delivery unconfirmed' : ''}`);
  L.push(`  started ${s.started}${s.updated ? `, last step ${s.age_s} s ago (${s.updated})` : ''}`);
  if (s.stale) L.push(`  no step for ${Math.round(s.age_s / 60)} min: the job may have died${s.log ? '; read the log below' : ''}`);
  if (s.failed) L.push(`  failed at ${s.failed.stage}: ${s.failed.why}`);
  if (s.result?.unchecked) L.push(`  ${uncheckedText(s.result.unchecked)}`);
  if (s.catching_up) L.push(`  ${catchingUpText(s.catching_up)}`);
  if (s.queued_sends) L.push(`  ${renderQueuedSends(s.queued_sends)}`);
  const not = s.not_resumed?.filter((id) => !s.result?.held?.some((h) => h.id === id));
  if (not?.length) L.push(`  not resumed: ${not.map(short).join(', ')}`);
  if (s.archived?.length) L.push(`  archived, not resumed: ${s.archived.map((id) => id.slice(0, 8)).join(', ')}`);
  const r = s.result;
  if (r) {
    L.push(`  steps: ${r.steps.map((x) => x.step.split(' {')[0]).join(' → ')}`);
    for (const x of unheldResults(r.resume || [], r.held)) L.push(`  ${x.id.slice(0, 8)} ${x.title || ''}: ${x.outcome}`);
    for (const x of r.held || []) L.push(`  ${short(x.id)}: held: ${x.why}`);
    for (const x of r.left_alone || []) L.push(`  ${leftAloneText(x)}`);
  }
  if (s.log) L.push(`  log: ${s.log}`);
  if (s.state === 'running') for (const l of s.tail) L.push(`    ${l}`);
  if (s.resumer) L.push(renderResumer(s.resumer));
  return L.join('\n');
}

const leftAloneText = (s) => `${short(s.id)}${s.title ? ` ${s.title}` : ''}: left alone: ${s.why}`;

function renderResumer(r) {
  const summary = r.skipped || r.failed?.why || renderSummary(r.resume_summary || resumeSummary(r.resumed || [], r.left_alone, r.held));
  const lines = [`resume watcher: its last look, at ${r.at}, was at app process ${r.key}: ${summary}`];
  for (const s of unheldResults(r.resumed || [], r.held)) if (!isDone(s.outcome)) lines.push(`  ${short(s.id)}: ${s.outcome}`);
  for (const s of r.left_alone || []) lines.push(`  ${leftAloneText(s)}`);
  for (const s of r.held || []) lines.push(`  ${short(s.id)}: held: ${s.why}`);
  return lines.join('\n');
}

// ---------- the launchd agent for the resume watcher ----------

export const KEEPER_LABEL = 'bot.ouro.housesitter.copilot-resume';

// Write (and, unless dry, load) the agent that runs `restart-copilot --resume-only --watch --open-at-login` at login and keeps it running.
// `before` runs once the agent is written and before it loads: installing it must not resume the app that is already up.
export const installKeeper = ({ node, bin, ...rest }) => installAgent({ label: KEEPER_LABEL, program: [node, bin, 'restart-copilot', '--resume-only', '--watch', '--open-at-login'], keepAlive: true, interactive: true, logName: 'housesitter-copilot-resume.log', ...rest });
