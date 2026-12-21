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
//   4. After: every session that was working, was interrupted by the quit, or was named with --also (and is not named with --skip) gets one resume
//      message through the app's socket, unless something already continued it. Each one must then take a turn. Shepherd's resume() sends and checks them and keeps the record its six-hour health watch follows.
//
// A session is left out when it is named with --skip or in ~/.config/housesitter/restart-copilot.json ({ "skip": ["<session id or its first 8+ characters>"] }),
// which the planned restart and the crash resume share; and a session whose last turn was over 24 h before the stop is never resumed.
//
// `--resume-only` runs just step 4 for an app that stopped some other way (a crash, an update, a login, a reboot), and
// `--resume-only --watch` does it for every new app process, as a launchd agent that `--install-keeper` writes.
//
// Everything that touches the Mac goes through `deps`, so tests run the whole sequence against a pretend Mac.

import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFER, READY, RESUME_T, ShepherdError, appReady, coldHandoff, deps as shepherdDeps, lastReply, pickTargets, readViaWatch, resume, resumeText, retireConfig, retireFile, sendTo, snapshot, stageCatchUp, stateDir as shepherdStateDir, tookTurnSince } from '@ouro.bot/shepherd';
import { Refusal } from './hands.mjs';
import { loadConfig } from './config.mjs';
import { which } from './peer-watch.mjs';
import { parseFootprints, recordRestart } from './app-bloat.mjs';
import { parsePressure } from './admission.mjs';
import { readJson, recordIncident, verificationFailure, writeJson } from './recovery.mjs';

// The app's sessions (the socket, the database, the histories) and the resume (its messages, its checks, its record) are Shepherd's; these are re-exported for the callers here.
export { MAX_HISTORY_BYTES, appReady, lastReply, pickTargets, readWakeStates, resumeText, sendTo, snapshot, tookTurnSince, unansweredWakes } from '@ouro.bot/shepherd';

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

export const settleText = ({ by, stallSec, why, what = 'the GitHub Copilot app restarts', own = false }) => `Heads up: ${what}${why ? ` for ${why}` : ''}, as soon as every working session is ready and no later than about ${hhmm(by)}. Keep working normally; do not stop, drop background watches, or sit idle waiting for other sessions. Save a checkpoint soon (commit and push, or save to your task notes, anything not yet in git or your session), then put a line of its own that is exactly ${READY} in a message and keep going, committing and pushing incrementally until the restart happens. If stopping your background lanes (subagents, shell jobs) right now would lose work you cannot redo from pushed state, put instead a line of its own, ${DEFER}: <n> lanes running, about <m> min, and keep working; the restart waits for you and asks again when your estimate is up. A session that has not deferred and goes ${stallSec < 120 ? `${stallSec} seconds` : `${Math.round(stallSec / 60)} minutes`} without a step is not waited for. ${own ? 'The app reopens its own sessions afterwards, and no message to resume is sent.' : 'You will be sent a message to resume once the app is back.'}`;
export const recheckText = ({ by, why }) => `Recheck for the restart${why ? ` for ${why}` : ''}: have you saved a checkpoint yet? Put a line of its own, ${READY} or ${DEFER}: <n> lanes running, about <m> min again, and keep working normally until the restart happens; do not sit idle waiting. The restart goes ahead at about ${hhmm(by)} whatever the answers.`;
export const cancelText = ({ why }) => `The restart${why ? ` for ${why}` : ''} was called off: the app did not quit and is still running, so nothing was stopped. Carry on with what you were doing; there is nothing to resume.`;

// The job was stopped from outside (SIGTERM, SIGINT, `restart-copilot --cancel`). Before the quit nothing was touched, so the
// sessions it asked to reach a safe point are told to carry on, as when the quit itself fails. The status keeps when the job
// started and which sessions it asked.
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
  let told = [];
  if (beforeQuit && asked.length) {
    let timeout;
    told = await Promise.race([
      Promise.all(asked.map((id) => sendTo(deps, id, cancelText({ why: opts.why }), 15000).then((r) => ({ id, ok: Boolean(r.ok) }), () => ({ id, ok: false })))),
      new Promise((res) => { timeout = setTimeout(() => res(null), 60000); }),
    ]).finally(() => clearTimeout(timeout));
    log(told ? `restart called off: told ${told.filter((r) => r.ok).length} of ${asked.length} asked sessions to carry on` : 'restart called off: the sessions did not all answer in time');
  }
  const o = {
    started: run?.started || at, updated: at, state: 'failed', step: `stopped by ${sig}`,
    ...(run?.intent ? { intent: run.intent } : {}),
    ...(asked.length ? { asked } : {}),
    ...(beforeQuit && asked.length ? { told_to_carry_on: (told || []).filter((r) => r.ok).map((r) => r.id) } : {}),
    failed: { stage: 'stopped', why: beforeQuit ? `the job received ${sig} before it quit the app: the app was not touched${asked.length ? `, and the ${asked.length} sessions it asked were told to carry on` : ''}` : `the job received ${sig} after it sent the quit; the app may be half restarted: read the run log` },
  };
  try { deps.status?.(o); } catch { /* the log has it */ }
  return o;
}

// Call off a restart that is running: stopping its launchd job sends it SIGTERM, which `stopped` answers. Waits for the status.
export async function cancelRun({ stateDir: dir = stateDir(), launchctl = (a) => run('/bin/launchctl', a), uid = process.getuid(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 90 } = {}) {
  const r = await launchctl(['bootout', `gui/${uid}/${LABEL}`]);
  if (r.code !== 0 && !runInProgress(dir)) return { ok: true, state: readState(dir) };
  for (let i = 0; i < tries; i++) {
    const s = readState(dir);
    if (s.state !== 'running') return { ok: true, state: s };
    await sleep(1000);
  }
  return { ok: false, why: `the job was told to stop but its status still says running; read it with restart-copilot --status${r.code !== 0 ? ` (launchctl: ${r.stderr.trim()})` : ''}` };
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
function bundledHackamore() {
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
  return {
    home: copilotHome,
    selfPid: process.pid,
    restartDir: state,
    lastWrite: (o) => writeJson(path.join(state, 'last.json'), o),
    status: (o) => {
      const file = path.join(state, 'status.json');
      writeJson(`${file}.${process.pid}`, o);
      fs.renameSync(`${file}.${process.pid}`, file);
    },
    // Shepherd's record of a resume (the health watch reads it): its own state folder, under this home.
    shepherdState: shepherdStateDir(home),
    hackamore: cmd,
    skipList: () => readSkipConfig(config, warn),
    keepOpen: () => loadConfig().keep_app_open === true,
    now: () => Date.now(),
    sleep: sleepReal,
    ps: async () => parsePs((await run('/bin/ps', ['-axo', 'pid=,ppid=,command='])).stdout),
    // Raw free memory (MB) from vm_stat. On this Mac swap barely grows, so raw free — not memory_pressure's
    // reclaimable "free percentage" — is what predicts the freeze of a mass resume. null if it cannot be read (never holds a resume).
    freeMB: async () => {
      if (process.platform !== 'darwin') return null;
      try {
        const out = (await run('/usr/bin/vm_stat', [])).stdout;
        const free = out.match(/Pages free:\s*(\d+)/);
        const page = out.match(/page size of (\d+)/);
        return free ? Math.round(Number(free[1]) * (page ? Number(page[1]) : 16384) / 1048576) : null;
      } catch { return null; }
    },
    // What the gate asks before an open: see openMemory.
    memory: async () => {
      const [vm, level] = await Promise.all([run('/usr/bin/vm_stat', []), run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'])]);
      return openMemory(vm.stdout, level.stdout);
    },
    appHold: () => readAppHold(state),
    setAppHold: (why, extra) => setAppHold(why, state, extra),
    opens: { list: () => readJson(opensFile(state), []), add: (o) => writeJson(opensFile(state), [...readJson(opensFile(state), []), o].slice(-20)) },
    // An open the gate refused: the heartbeat does it when the gate allows.
    openWanted: { get: () => fs.existsSync(path.join(state, 'open-wanted.json')), set: (o) => writeJson(path.join(state, 'open-wanted.json'), o), clear: () => fs.rmSync(path.join(state, 'open-wanted.json'), { force: true }) },
    footprintMb: async (pids) => { const m = parseFootprints((await run('/usr/bin/footprint', [...pids.flatMap((p) => ['-p', String(p)]), '--noCategories'])).stdout); return m.size ? Math.round([...m.values()].reduce((a, b) => a + b, 0)) : null; },
    startedAt: async (pid) => Date.parse((await run('/bin/ps', ['-o', 'lstart=', '-p', String(pid)])).stdout.trim()),
    // The app's database, histories and socket: Shepherd's.
    sql: guard(app.sql),
    capacity: app.capacity,
    admissionDir: app.admissionDir,
    stageCatchUp: async () => {
      if (!app.capacity) return;
      const watch = await readViaWatch(copilotHome, 'catch-up-ready', {}, { waitMs: 3000 });
      return stageCatchUp(app, { ready: watch?.ready === true, resume: watch?.resume === true });
    },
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
    // Sessions owed a resume that a job could not finish (it died, the Mac restarted): the resume watcher sends them.
    owed: {
      get: () => { try { const o = JSON.parse(fs.readFileSync(path.join(state, 'owed-resume.json'), 'utf8')); return Date.now() - Date.parse(o.at) < 6 * 3600000 ? o.ids || [] : []; } catch { return []; } },
      set: (ids, why) => { fs.mkdirSync(state, { recursive: true }); if (ids.length) fs.writeFileSync(path.join(state, 'owed-resume.json'), JSON.stringify({ ids, why, at: new Date().toISOString() })); },
      clear: () => { try { fs.rmSync(path.join(state, 'owed-resume.json'), { force: true }); } catch { /* none */ } },
    },
    restartState: () => readJson(path.join(state, 'status.json')),
    // Every pass is recorded. Shepherd keeps the resume record (resume-last.json) when a resume sent anything, so a later "already resumed" pass never replaces it.
    heldBack: (list) => { try { fs.mkdirSync(state, { recursive: true }); fs.appendFileSync(path.join(state, 'held-back.log'), list.map((x) => `${JSON.stringify({ at: new Date().toISOString(), ...x })}\n`).join('')); } catch { /* a courtesy */ } },
    autoHandoff: () => { try { return retireConfig(retireFile(process.env, home)).autoHandoff; } catch { return false; } },
    handoff: (tg, why) => coldHandoff(app, tg.id, { why, name: tg.title, bytes: tg.oversize }),
    recorded: (o) => { try { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(path.join(state, 'resume-only.json'), JSON.stringify(o)); } catch { /* a courtesy */ } },
    appDir: (name) => ['/Applications', '/System/Applications', path.join(os.homedir(), 'Applications')].map((d) => path.join(d, `${name}.app`)).find((p) => fs.existsSync(p)) || null,
  };
}

// ---------- the steps ----------

// Hackamore's others-see actions need --why. A restart someone asked for forwards their words; a scheduled one names its job.
export const hackamoreWhy = (why) => String(why || '').trim() || "Housesitter's scheduled restart-copilot job, which Ari installed on this Mac to restart the app after plugin or macOS updates";

async function hackamoreQuit(deps, app, { personWaitMs, log, why, run }) {
  const ls = await deps.hk(['ls', app]);
  if (ls.code !== 0 || !ls.json) return { ok: false, why: `hackamore ls ${app} failed: ${ls.text || `exit ${ls.code}`}` };
  const item = quitItem(ls.json);
  if (!item) return { ok: false, why: `hackamore sees no Quit menu item in ${app} (it may be protected or have no menu bar)` };
  const input = JSON.stringify({ item, app });
  for (const end = deps.now() + personWaitMs; ;) {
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

export async function plan(opts, deps) {
  const app = opts.app || DEFAULT_APP;
  const dir = deps.appDir(app);
  if (!dir) throw new Refusal('input-invalid', `no app called ${app} in /Applications, /System/Applications or ~/Applications: pass --app with the app's name`);
  const procs = await deps.ps();
  const main = findMain(procs, dir, await deps.appExe?.(dir));
  const skip = skipOf(opts, deps);
  const sessions = opts.stand_in ? [] : liveSessions(deps, await snapshot(deps, undefined, skip), main && await deps.startedAt(main.pid));
  const busy = sessions.filter((s) => s.state === 'busy');
  const also = (opts.also || []).filter((id) => !skip.some((p) => id.startsWith(p))).map((id) => sessions.find((s) => s.id.startsWith(id))?.id || id);
  const targets = pickTargets({ before: sessions, after: [], also }).filter((x) => !appRestores(deps) || also.includes(x.id));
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
    resume: targets.map(({ id, title, why }) => ({ id, title, why })),
    quit,
    relaunch: `open -a "${app}"`,
    resume_enabled: Boolean(opts.resume),
    steps: [
      `ask ${busy.length} working session(s) to save a checkpoint and keep working (ready, or defer with the lanes they have running); wait until all are ready, up to ${Math.round(((opts.t?.settleMax) ?? T.settleMax) / 60000)} min`,
      quit.method === 'menu' ? `quit with hackamore: do menu "${quit.item}"` : quit.method === 'sigterm' ? `quit with SIGTERM to pid ${quit.pid}${quit.fallback ? ` (${quit.fallback})` : ''}` : `cannot quit: ${quit.why}`,
      `wait until all ${main ? family(procs, main.pid, dir).length : 0} process(es) of ${app} have exited`,
      `relaunch: open -a "${app}", wait for its socket`,
      opts.resume && appRestores(deps) ? `the app reopens its own sessions (keep_app_open); resume only the ${also.length} named with --also` : opts.resume ? `resume ${targets.length} session(s) (more if the restart interrupts others), then verify each took a turn` : 'no resume (add --resume)',
    ],
  };
}

// Status is a progress report, not a lock: two launchd jobs can read it before either has written a step.
export function claimRestart(deps, name = 'restart') {
  if (!deps.restartDir) return () => {};
  const lock = path.join(deps.restartDir, `${name}.lock`);
  const pid = String(deps.selfPid ?? process.pid);
  const candidate = `${lock}.${pid}`;
  // A rename cannot replace a nonempty directory. A stale reaper can only unlink the PID it saw.
  const drop = (dir, owner) => {
    try { fs.unlinkSync(path.join(dir, owner)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    try { fs.rmdirSync(dir); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
  };
  fs.mkdirSync(candidate, { recursive: true });
  fs.writeFileSync(path.join(candidate, pid), '');
  for (;;) {
    try {
      fs.renameSync(candidate, lock);
      return () => drop(lock, pid);
    } catch (e) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(e.code)) throw e;
    }
    try {
      const [owner] = fs.readdirSync(lock);
      if (!owner) continue;
      if (owner === pid || !/^\d+$/.test(owner) || deps.alive(Number(owner))) { drop(candidate, pid); return null; }
      drop(lock, owner);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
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

// Runs the sequence and keeps status.json current (state running|done|failed, the step, when), which the Mac's peer
// watch reads: a job that dies mid-way leaves "running" with an old time, and that is how someone learns of it.
// `run` is filled in as the job goes (who it asked, whether it has sent the quit) so that a job stopped from outside can say
// what it left behind and tell the sessions it asked to carry on.
export async function restart(opts, deps, log = () => {}, run = {}) {
  const release = claimRestart(deps);
  if (!release) {
    if (opts.takeover) return { retry: true };
    throw new Refusal('action-unavailable', 'a restart or resume is already running; read it with housesitter restart-copilot --status');
  }
  try {
    if (opts.takeover && pendingRestart(deps, opts.app)?.started !== opts.takeover.started) return { retry: true };
    return await runRestart(opts, deps, log, run);
  } finally {
    // The CLI exits when restart returns, even if signal handling is still notifying sessions.
    if (run.stopping) await run.stopping;
    release();
  }
}

async function runRestart(opts, deps, log, run) {
  const started = opts.takeover?.started || new Date(deps.now()).toISOString();
  run.started = started;
  const write = (o) => { try { deps.status?.({ started, updated: new Date(deps.now()).toISOString(), ...(run.asked?.length ? { asked: run.asked } : {}), ...(o.state === 'running' && run.intent ? { intent: run.intent } : {}), ...o }); } catch { /* the status file is a courtesy */ } };
  run.write = write;
  const r = await restartSteps({ ...opts, run }, deps, (m) => { log(m); if (!run.stopped) write({ state: 'running', step: m.split(' {')[0] }); });
  if (run.stopped) return r;
  if (r.restarted_at && !r.failed) {
    // The app can restart itself right after a relaunch (an update): mark the process that is up now too.
    try {
      const dir = deps.appDir(r.app), m = findMain(await deps.ps(), dir, await deps.appExe?.(dir));
      if (m) deps.generation?.set(`${m.pid}:${(await deps.startedAt(m.pid)) || ''}`, 'restart-copilot');
    } catch { /* the marker only stops a second resumer */ }
    if (deps.restartSnapshot && !opts.stand_in) {
      try {
        const v = await recordRestart(deps, started, r);
        if (!v.ok && v.problems.length) r.failed = { stage: 'verify', why: v.problems[0].why };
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
      resumed: (r.resume || []).filter((s) => isDone(s.outcome) && !isGone(s.outcome)).length, not_resumed: not });
  }
  return r;
}

async function restartSteps(opts, deps, log) {
  const t = { ...T, ...Object.fromEntries(Object.entries(opts.t || {})) };
  const app = opts.app || DEFAULT_APP;
  const report = { ok: false, app, started_at: new Date(deps.now()).toISOString(), steps: [] };
  const step = (name, extra = {}) => { report.steps.push({ step: name, at: new Date(deps.now()).toISOString(), ...extra }); log(`${name}${Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : ''}`); };
  const fail = (stage, why) => { report.failed = { stage, why }; step(`FAILED at ${stage}`, { why }); return report; };

  if (opts.takeover) {
    const intent = opts.takeover;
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
  // Never quit a running app that the gate would not let back up.
  if (!opts.safe_point && !opts.while_down) {
    const v = await openVerdict(deps, app, { memory: false });
    if (!v.allow) return fail('before', `${v.why}; the app was left running`);
  }
  const procs0 = p.running ? await deps.ps() : [];
  const mainBefore = findMain(procs0, dir, await deps.appExe?.(dir)) || { pid: null };
  const oldStart = mainBefore.pid ? await deps.startedAt(mainBefore.pid) : null;
  const before = opts.stand_in || !p.running ? [] : liveSessions(deps, await snapshot(deps, undefined, skipOf(opts, deps)), oldStart);
  report.before = before.map(({ id, title, mode, state, why, interrupted }) => ({ id, title, mode, state, why, interrupted }));
  step('snapshot', { sessions: before.length, busy: before.filter((s) => s.state === 'busy').length, pid: mainBefore.pid });
  const asked = before.filter((s) => s.state === 'busy');
  if (opts.run) opts.run.asked = asked.map((s) => s.id);
  if (asked.length) log(`asked sessions: ${asked.map((s) => s.id).join(' ')}`);

  // 1. Ask the working sessions to reach a safe point. Each answers ready or defer (with its lanes); a deferring session is asked
  // again when its estimate is up. The wait ends when every session is ready, its turn ended or it went quiet, or at the ceiling.
  const lanes = new Map();
  if (asked.length) {
    const firstAskedAt = deps.now();
    const by = firstAskedAt + t.settleMax;
    const askAll = () => Promise.all(asked.map((s) => sendTo(deps, s.id, settleText({ by, stallSec: Math.round(t.settle / 1000), why: opts.why, what: opts.what, own: appRestores(deps) }), 30000).then((r) => ({ id: s.id, ...r }))));
    let sent = await askAll();
    // A busy laptop can be slow to take a message while its menu still answers: that is a slow app, not a frozen one, and quitting it
    // would stop every working session without a safe point. Ask again a few times, then call the restart off with nothing touched.
    for (let n = 2; !sent.some((r) => r.ok) && p.quit.method === 'menu' && n <= t.sendTries; n++) {
      step(`no session took the message but the app's menu answers: it is slow, not frozen; asking again in ${Math.round(t.sendPause / 1000)} s`, { try: n - 1, of: t.sendTries });
      await deps.sleep(t.sendPause);
      sent = await askAll();
    }
    if (!sent.some((r) => r.ok) && p.quit.method === 'menu') return fail('settle', `none of the ${asked.length} working sessions took the message in ${t.sendTries} tries, though the app's menu answers; nothing was quit, so the sessions carry on. It will try again later`);
    step('asked to reach a safe point', { asked: asked.length, accepted: sent.filter((r) => r.ok).length, refused: sent.filter((r) => !r.ok).map((r) => `${short(r.id)}: ${r.error || r.reply}`), ceiling: new Date(by).toISOString() });
    // A session that did not take the message has nothing to answer: it counts from the ask like the rest. When none took it,
    // the app is not answering (a frozen app refuses every send): nobody can reach a safe point, so waiting only delays the fix.
    const unreachable = !sent.some((r) => r.ok);
    if (unreachable) step('no session took the message: the app is not answering, so the restart does not wait', { refused: sent.length });
    const st = new Map(asked.map((s) => [s.id, { askedAt: firstAskedAt, outcome: unreachable ? 'unreachable' : null, deferred: null, next: null }]));
    let beat = deps.now();
    for (let open = asked.map((s) => s.id); open.length; open = open.filter((id) => !st.get(id).outcome)) {
      await deps.sleep(Math.min(5000, Math.max(250, t.recheckMin / 4)));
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
    report.interrupted_at_quit = of('stalled', 'capped', 'unreachable');
    for (const s of asked) if (st.get(s.id).deferred && st.get(s.id).outcome !== 'ready') lanes.set(s.id, { lanes: st.get(s.id).deferred.lanes, minutes: st.get(s.id).deferred.minutes });
    report.deferred_at_quit = [...lanes].map(([id, l]) => ({ id, ...l }));
    step('settle ended', { settled: report.settled.length, said_ready: report.said_ready.length, went_quiet: of('stalled').map(short), ...(of('unreachable').length ? { unreachable: of('unreachable').map(short) } : {}), out_of_time: of('capped').map(short), still_deferring: report.deferred_at_quit.map((d) => `${short(d.id)}: ${d.lanes} lanes`) });
  }

  if (opts.safe_point) {
    const a = await opts.safe_point({ before, asked, lanes, report });
    step(a?.what || 'sessions are at a safe point; the app is left running');
    report.ok = true;
    report.safe_point = true;
    return report;
  }

  // 2. Quit, then wait for every process of the app.
  // The state to verify against is the one right before the quit, not the one from when the restart was scheduled.
  if (deps.restartSnapshot) {
    try { writeJson(path.join(deps.restartDir, 'restart-quit-state.json'), { ...await deps.restartSnapshot(), started: opts.run.started }); } catch { /* reported at verification */ }
  }
  const psAtQuit = await deps.ps();
  if (!mainBefore.pid || mainBefore.pid === deps.selfPid || !psAtQuit.some((x) => x.pid === mainBefore.pid && x.command === mainBefore.command) ||
      (oldStart && oldStart !== await deps.startedAt(mainBefore.pid))) return fail('quit', 'the app changed while sessions settled; nothing was quit');
  const familyPids = family(psAtQuit, mainBefore.pid, dir, deps.selfPid);
  const cmdAt = new Map(psAtQuit.map((x) => [x.pid, x.command]));
  if (opts.run.stopped) return fail('stopped', 'restart cancelled');
  opts.run.quitPending = (async () => {
    let q;
    // Again now: settling can take hours, and a hold set meanwhile counts.
    const v = opts.while_down ? { allow: true } : await openVerdict(deps, app, { memory: false });
    if (!v.allow) return { ok: false, why: `${v.why}; the app was left running` };
    if (p.quit.method === 'sigterm') {
      q = deps.kill(mainBefore.pid, 'SIGTERM') === false ? { ok: false, why: 'could not send SIGTERM to the app' } : { ok: true, method: 'sigterm', pid: mainBefore.pid, ...(p.quit.fallback ? { fallback: p.quit.fallback } : {}) };
    } else q = await hackamoreQuit(deps, app, { personWaitMs: t.person, log, why: opts.why, run: opts.run });
    if (!q.ok) return q;
    opts.run.quitting = true;
    if (oldStart && !opts.stand_in && !opts.while_down) {
      opts.run.intent = {
        started: opts.run.started, at: deps.now(), app, pid: mainBefore.pid, from: `${mainBefore.pid}:${oldStart}`,
        before: before.filter((s) => s.state === 'busy' || s.interrupted).map(({ id, state, interrupted, stale, why }) => ({ id, state, interrupted, stale, why })), lanes: [...lanes],
        options: { resume: Boolean(opts.resume), why: opts.why, skip: skipOf(opts, deps), also: opts.also || [] },
      };
    }
    return q;
  })();
  const q = await opts.run.quitPending;
  if (opts.run.stopped) return fail('stopped', 'restart cancelled');
  if (!q.ok) {
    // The app is untouched: tell the sessions that were asked to stop that nothing happened.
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

async function relaunch({ opts, deps, log, report, step, fail, t, app, dir, mainBefore, before, lanes }) {
  // 3. Relaunch, and do not stop until the app's socket answers and a window is open: retried, and a person is told only
  // when it still will not come back.
  const tries = Math.max(1, t.relaunchTries || 3);
  let main = null, ready = false, startedAt, lastWhy = '';
  for (let n = 1; n <= tries && !ready; n++) {
    main = findMain(await deps.ps(), dir, await deps.appExe?.(dir));
    if (!main) {
      const opened = await openApp(deps, app, { background: opts.background !== false, by: 'restart' });
      if (opened.refused) {
        step(`not relaunched: ${opened.stderr}`);
        report.not_relaunched = { reason: opened.refused, why: opened.stderr };
        report.not_resumed = before.filter((s) => s.state === 'busy').map((s) => s.id);
        if (opened.refused === 'ceiling') return fail('relaunch', opened.stderr);
        report.ok = true; // waiting for a hold or for memory is not a failure
        return report;
      }
      if (opened.code !== 0) { lastWhy = `open -a "${app}" failed: ${opened.stderr.trim().slice(0, 200)}`; step(`relaunch try ${n} of ${tries}: ${lastWhy}`); await deps.sleep(t.relaunchPause ?? 5000); continue; }
      for (const end = deps.now() + t.up; !main && deps.now() < end;) { main = findMain(await deps.ps(), dir, await deps.appExe?.(dir)); if (!main) await deps.sleep(1000); }
      if (!main) { lastWhy = `${app} did not start within ${Math.round(t.up / 1000)} s`; step(`relaunch try ${n} of ${tries}: ${lastWhy}`); continue; }
    }
    startedAt = (await deps.startedAt(main.pid)) || deps.now();
    if (opts.run.intent) opts.run.intent.to = `${main.pid}:${startedAt}`;
    report.restarted_at = new Date(startedAt).toISOString();
    step('relaunched', { pid: main.pid, from: mainBefore.pid, try: n });
    if (opts.stand_in) { report.ok = true; return report; }
    for (const end = deps.now() + t.up; !ready && deps.now() < end;) { ready = await appReady(deps); if (!ready) await deps.sleep(2000); }
    if (!ready) { lastWhy = `${app} is running but its socket did not answer within ${Math.round(t.up / 1000)} s`; step(`relaunch try ${n} of ${tries}: ${lastWhy}`); 
      // Never stop a slow app that the gate would not let back up.
      if (n < tries && !(await openVerdict(deps, app, { memory: false })).allow) break;
      if (n < tries) { deps.kill(main.pid, 'SIGTERM'); await deps.sleep(t.relaunchPause ?? 5000); } }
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
  if (win === null) { await openApp(deps, app, { background: false, by: 'restart' }); step('could not read whether the app has a window; asked it to open one'); }
  else if (win === false) {
    let seen = false;
    for (let n = 1; n <= tries && !seen; n++) {
      await openApp(deps, app, { background: false, by: 'restart' });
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
    step(sr.ok ? 'Agency Hub still tracks every session (the laptop can see and drive them)' : `Agency Hub's route is not intact: ${sr.why}`);
  }
  return finishResumes({ opts, deps, log, report, step, t, before, lanes, startedAt });
}

async function finishResumes({ opts, deps, log, report, step, t, before, lanes, startedAt }) {
  if (!opts.resume) { report.ok = true; return report; }
  // 4. Resume and verify.
  const res = await resumeAfter({ before, opts, startedAt, restartedAt: deps.now(), t, lanes, includeHeld: true }, deps, log);
  report.resume = res;
  report.ok = res.every((r) => isDone(r.outcome));
  if (report.ok) deps.owed?.clear?.();
  step(!res.length && appRestores(deps) ? 'the app reopens its own sessions' : report.ok ? 'every session resumed' : 'some sessions did not resume', { not: res.filter((r) => !isDone(r.outcome)).map((r) => `${short(r.id)}: ${r.outcome}`) });
  return report;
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

// A blanket resume — more than `blanketMax` sessions brought back at once — is what froze the mini: each Copilot
// runtime takes a few GB and they balloon within ~90 s, and this Mac's swap barely grows, so raw free crashes
// before macOS can react. So `restart-copilot --resume` refuses a blanket resume unless there is clearly enough
// free memory for every lane (perLaneMB each, plus reserveMB left for the OS). A small resume (<= blanketMax) always
// goes; a larger one goes only when the memory is there. freeMB null (it could not be read) never holds a resume
// back — the external memory guard is the backstop. The factory resumes more than this by staggering, a few at a
// time, which lets memory settle between batches.
export const RESUME_ADMISSION = { blanketMax: 3, perLaneMB: 4096, reserveMB: 12288 };
export function resumeAdmission({ targetCount, freeMB, cfg = RESUME_ADMISSION } = {}) {
  const c = { ...RESUME_ADMISSION, ...(cfg || {}) };
  const needMB = targetCount * c.perLaneMB + c.reserveMB;
  if (targetCount <= c.blanketMax) return { allow: true, blanket: false };
  if (freeMB == null) return { allow: true, blanket: true, unmeasured: true };
  if (freeMB >= needMB) return { allow: true, blanket: true, needMB, freeMB };
  return { allow: false, blanket: true, needMB, freeMB, blanketMax: c.blanketMax,
    why: `refusing to resume ${targetCount} sessions at once: ${freeMB} MB free, about ${needMB} MB needed for ${targetCount} lanes (${c.perLaneMB} MB each plus ${c.reserveMB} MB reserve). A mass resume at low headroom froze the mini. Resume at most ${c.blanketMax} at a time (--skip the rest) or free memory first.` };
}

export async function resumeAfter({ before, opts, startedAt, restartedAt, t, lanes = new Map(), includeHeld = false }, deps, log = () => {}) {
  await deps.sleep(t.grace);
  const skip = skipOf(opts, deps);
  const after = await snapshot(deps, undefined, skip);
  const also = (opts.also || []).filter((id) => !skip.some((p) => id.startsWith(p))).map((id) => after.find((s) => s.id.startsWith(id))?.id || id);
  const targets = pickTargets({ before, after, also }).filter((x) => !appRestores(deps) || also.includes(x.id));
  // Refuse a blanket resume that memory cannot hold (the mini's freeze), before any resume is sent.
  const admit = resumeAdmission({ targetCount: targets.length, freeMB: deps.freeMB ? await deps.freeMB() : null, cfg: deps.resumeAdmissionCfg });
  if (!admit.allow) {
    log(`blanket resume refused {${admit.why}}`);
    return targets.map(({ id, title, why }) => ({ id, title, why, outcome: `NOT RESUMED (blanket resume refused: ${admit.freeMB} MB free, needed about ${admit.needMB} MB for ${targets.length} lanes; resume at most ${admit.blanketMax} at a time)` }));
  }
  // Shepherd sends each resume, automatically hands off over-cap histories when enabled (or holds them otherwise), checks each turn and writes the record its health watch follows.
  const useHandoff = Boolean(deps.handoff) && (deps.autoHandoff ? deps.autoHandoff() : true);
  const handoff = useHandoff ? (tg) => deps.handoff(tg, opts.why) : null;
  const results = await resume({ ...deps, handoff, state: deps.shepherdState }, { targets, startedAt, restartedAt, why: opts.why, lanes, t, log, handoff });
  // Without auto-handoff Shepherd logs held histories but omits them from its results.
  if (includeHeld && !handoff) for (const { id, title, why, oversize } of targets) {
    if (oversize && !results.some((x) => x.id === id)) results.push({ id, title, why, outcome: 'NOT RESUMED (history over the cap; needs a hand-off)' });
  }
  return results;
}

export const stateDir = (home = os.homedir()) => path.join(home, 'Library', 'Caches', 'housesitter', 'restart-copilot');

// A deliberate hold on reopening the GitHub Copilot app. While it is set, restart-copilot refuses to RELAUNCH the app
// from any path — the heartbeat, an OS-update restart, a login, or a manual restart — leaving it down on purpose so it
// cannot reopen its own session set and balloon memory to the freeze point (the mini, 2026-12-21, housesitter#1343).
// Resume is already memory-capped (resumeAdmission); this closes the other door: the relaunch itself. The marker lives
// in the same state dir as the rest of restart-copilot's state, so it is isolated in tests and survives a reboot.
const opensFile = (dir) => path.join(dir, 'app-opens.json');
export const appHoldFile = (dir = stateDir()) => path.join(dir, 'app-hold.json');
export function readAppHold(dir = stateDir()) {
  const h = readJson(appHoldFile(dir), null);
  return h && h.held ? { ...h, why: h.why || '', since: h.since || null } : { held: false };
}
export function setAppHold(why, dir = stateDir(), extra = {}) {
  const rec = { held: true, why: String(why || '').trim(), since: new Date().toISOString(), ...extra };
  writeJson(appHoldFile(dir), rec);
  return rec;
}
export function clearAppHold(dir = stateDir()) {
  // The count goes too: releasing the hold gives the app a fresh set of tries.
  for (const f of [appHoldFile(dir), opensFile(dir)]) fs.rmSync(f, { force: true });
  return { held: false };
}

// Whether to open the app now. held: a deliberate hold is set. low-memory: the app reopens its own sessions on launch, so
// opening it without room walks straight into the freeze; memory that cannot be read counts as low, since a Mac out of
// memory is one that cannot start vm_stat. ceiling: this many opens in the window already did not hold.
// Room is macOS's own pressure level at normal, and the floor in free plus inactive memory. Free memory alone is the wrong
// measure: macOS fills it with file cache it gives back on demand, so it read 0.1 GB on 2026-12-21 with 31 GB inactive and
// pressure normal, and a gate on it would have kept a crashed app down.
export const RELAUNCH_FLOOR_MB = 8192;
export function openMemory(vmStat, pressure) {
  const pages = (name) => Number((String(vmStat ?? '').match(new RegExp(`Pages ${name}:\\s*(\\d+)`)) || [])[1] ?? NaN);
  const page = Number((String(vmStat ?? '').match(/page size of (\d+)/) || [])[1] ?? 16384);
  const mb = Math.round((pages('free') + pages('inactive')) * page / 1048576);
  return { availableMB: Number.isFinite(mb) ? mb : null, pressure: parsePressure(pressure) };
}
export const RELAUNCH_CEILING = 2;
export const RELAUNCH_WINDOW_MS = 3600000;
export function relaunchAdmission({ held = false, why = '', availableMB = null, pressure = null, floorMB = RELAUNCH_FLOOR_MB, opens = 0, ceiling = RELAUNCH_CEILING } = {}) {
  if (held) return { allow: false, reason: 'held', why: `the app is held down${why ? ` (${why})` : ''}; not relaunching it until the hold is released (housesitter restart-copilot --release-app)` };
  if (opens >= ceiling) return { allow: false, reason: 'ceiling', opens, ceiling, why: `the app was already opened ${opens} times in the last hour (the ceiling is ${ceiling}) and did not stay up` };
  const low = (why) => ({ allow: false, reason: 'low-memory', availableMB, pressure, floorMB, why });
  if (availableMB == null || pressure == null) return low('memory could not be read, so there may be no room for the app');
  if (pressure >= 2) return low(`macOS reports memory pressure (level ${pressure}; 1 is normal); the app reopens its own sessions on launch and would make it worse`);
  if (availableMB < floorMB) return low(`${availableMB} MB available (free plus inactive) is below the ${floorMB} MB relaunch floor; the app reopens its own sessions on launch and would balloon memory toward the freeze point`);
  return { allow: true };
}

// Is the app up? Only its own process and the memory that process holds say so, never a file a job wrote and never a match on
// a command line (a watcher that names the app matches too). `alive` is null when the memory could not be read.
export async function appLiveness(deps, app = DEFAULT_APP) {
  const g = deps.appDir(app) ? await appGeneration({ app }, deps) : {};
  if (!g.main) return { app, alive: false, pid: null, footprint_mb: null };
  const mb = await deps.footprintMb(family(await deps.ps(), g.main.pid, g.dir, process.pid));
  return { app, alive: mb == null ? null : mb > 0, pid: g.main.pid, started_at: g.startedAt ? new Date(g.startedAt).toISOString() : null, footprint_mb: mb };
}

// The verdict for this Mac now; changes nothing. Before a quit, pass memory: false: the app's own memory is still in use.
export async function openVerdict(deps, app = DEFAULT_APP, { memory = true } = {}) {
  const now = deps.now(), h = deps.appHold(), hold = h.app && h.app !== app ? {} : h;
  const opens = deps.opens.list().filter((o) => o.app === app && now - Date.parse(o.at) < RELAUNCH_WINDOW_MS).length;
  const room = memory ? await deps.memory() : { availableMB: Infinity, pressure: 1 };
  return { ...relaunchAdmission({ held: hold.held, why: hold.why, ...room, opens }), opens, ceiling: RELAUNCH_CEILING, ...(memory ? room : {}) };
}

export const renderGate = (v) => `app: ${v.pid ? `running (pid ${v.pid}, ${v.footprint_mb == null ? 'its memory could not be read' : `${v.footprint_mb} MB of memory`})` : 'NOT RUNNING'}; ${v.keep_open ? 'the heartbeat keeps it open' : 'not kept open (config keep_app_open)'}\nopening it: ${v.allow ? 'allowed' : `refused (${v.reason}): ${v.why}`}; opened ${v.opens} of ${v.ceiling} times in the last hour, ${v.availableMB ?? 'unknown'} MB available, memory pressure ${v.pressure ?? 'unknown'} (1 is normal)`;

// At the ceiling the app is held down, and the hold carries its message until the agent has taken it: the heartbeat tries
// again every five minutes, so a hold is never silent.
export async function holdAtCeiling(deps, app, v) {
  if (v.reason !== 'ceiling') return;
  deps.setAppHold(v.why, { app, untold: `I stopped reopening ${app}: ${v.why}. It is held down so it cannot loop. Find out why it goes down, then let it open again with: housesitter restart-copilot --release-app` });
  await tellHold(deps);
}
export async function tellHold(deps) {
  const { held, why, untold, tried = 0, ...rest } = deps.appHold();
  if (!untold || !deps.tell || deps.now() - tried < 300000) return;
  const r = await Promise.resolve(deps.tell(untold)).catch(() => ({ ok: false }));
  deps.setAppHold(why, r?.ok === false ? { ...rest, untold, tried: deps.now() } : rest);
}

// The only way housesitter opens the app. Starting it passes the gate and counts against the ceiling; bringing up the window
// of an app that is already running does neither. Returns { code, stderr, refused }.
export async function openApp(deps, app, { background = true, by } = {}) {
  const dir = deps.appDir(app);
  if (!findMain(await deps.ps(), dir, await deps.appExe?.(dir))) {
    const v = await openVerdict(deps, app);
    if (!v.allow) { deps.openWanted.set({ app, by }); await holdAtCeiling(deps, app, v); return { code: 1, stderr: v.why, refused: v.reason }; }
    if (app === DEFAULT_APP) {
      try { await deps.stageCatchUp?.(); }
      catch (error) {
        deps.openWanted.set({ app, by });
        return { code: 1, refused: 'automation-catch-up', stderr: `Cannot stage overdue sessions before opening: ${error.message}` };
      }
    }
    deps.opens.add({ app, by, at: new Date(deps.now()).toISOString() });
  }
  const r = await deps.open(app, { background });
  if (r.code === 0) deps.openWanted.clear();
  return r;
}

export function render(r) {
  const L = [];
  L.push(`${r.dry_run ? 'DRY RUN: nothing is changed. ' : ''}${r.app}${r.running ? ` is running (pid ${r.pid}, ${r.family} process(es))` : ' is not running'}`);
  L.push(`sessions: ${r.sessions.total} local, ${r.sessions.busy} working, ${r.sessions.idle} idle; modes ${Object.entries(r.sessions.by_mode).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  r.steps.forEach((s, i) => L.push(`  ${i + 1}. ${s}`));
  L.push(`would ask to settle (${r.ask_to_settle.length}): ${r.ask_to_settle.map((s) => `${short(s.id)} ${s.title || ''}`.trim()).join('; ') || 'none'}`);
  L.push(`would resume (${r.resume.length}): ${r.resume.map((s) => `${short(s.id)} ${s.title || ''}`.trim()).join('; ') || 'none'}`);
  return L.join('\n');
}

// Start the real restart as a launchd job that owns it, so it survives the app (and the session that asked) quitting.
export async function detach({ node, bin, args, env, home = os.homedir(), launchctl = (a) => run(process.env.HOUSESITTER_LAUNCHCTL || '/bin/launchctl', a), uid = process.getuid() }) {
  const d = stateDir(home);
  const release = claimRestart({ restartDir: d, alive: pidAlive }, 'detach');
  const busy = { ok: false, error: 'a restart is already running; read it with housesitter restart-copilot --status' };
  if (!release) return busy;
  try {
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
  } finally { release(); }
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

// A restart job that is running resumes the sessions itself.
const restartRunning = (deps, now) => { const s = deps.restartState?.(); return Boolean(s && s.state === 'running' && now - Date.parse(s.updated || s.started || 0) < 15 * 60000); };

// Resume what the app's last stop left unfinished: every session whose own history says it was working, that nothing
// has continued since this app process started. Restarts nothing. Idempotent per app process.
export async function resumeOnly(opts, deps, log = () => {}) {
  if (opts.dry_run) return resumeCurrent(opts, deps, log);
  const release = claimRestart(deps);
  if (!release) return { ok: true, skipped: 'a restart is running', resume: [], retry: true };
  try { return await resumeCurrent(opts, deps, log); } finally { release(); }
}

async function resumeCurrent(opts, deps, log) {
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
  // An owed session that is gone (archived) or has taken a turn since this app process started is not owed anything.
  const owed = (appRestores(deps) ? [] : deps.owed?.get?.() || []).filter((id) => !skip.some((p) => id.startsWith(p)) && sessions.some((s) => s.id === id) && !tookTurnSince(deps.history(id).lines, startedAt));
  opts = { ...opts, also: [...new Set([...(opts.also || []), ...owed])] };
  // Working now because something started a turn after the app came up: not left over from the stop.
  const before = sessions.map((s) => (s.state === 'busy' && tookTurnSince(deps.history(s.id).lines, startedAt) ? { ...s, state: 'idle', why: 'took a turn since the app started' } : s));
  log(`app process ${g.key}: ${before.filter((s) => s.state === 'busy').length} of ${sessions.length} session(s) were working when the app stopped`);
  if (opts.dry_run) {
    const also = (opts.also || []).filter((id) => !skip.some((p) => id.startsWith(p))).map((id) => sessions.find((s) => s.id.startsWith(id))?.id || id);
    const picked = pickTargets({ before, after: sessions, also }).filter((x) => !appRestores(deps) || also.includes(x.id));
    const heldOf = (tg) => sessions.find((s) => s.id === tg.id)?.oversize;
    const held = picked.filter((tg) => tg.known && heldOf(tg));
    for (const tg of held) log(`${short(tg.id)}${tg.title ? ` "${tg.title}"` : ''}: would NOT resume: history over the cap`);
    return { ok: true, dry_run: true, key: g.key, resume: picked.filter((tg) => tg.known && !heldOf(tg)).map(({ id, title, why }) => ({ id, title, why })), held: held.map(({ id, title }) => ({ id, title, bytes: heldOf({ id }) })), gone: picked.filter((tg) => !tg.known).map(({ id }) => id) };
  }
  deps.generation?.set(g.key, 'resume-only');
  const res = await resumeAfter({ before, opts: { ...opts, also: opts.also || [] }, startedAt, restartedAt: startedAt, t }, deps, log);
  const not = res.filter((r) => !isDone(r.outcome));
  if (!not.length) deps.owed?.clear?.();
  log(not.length ? `some sessions did not resume ${JSON.stringify(not.map((r) => `${short(r.id)}: ${r.outcome}`))}` : `resumed ${res.length} session(s)`);
  return { ok: not.length === 0, key: g.key, resume: res };
}

// Resume-only for every new app process, for as long as this runs (launchd keeps it up; see installKeeper).
export async function watch(opts, deps, log = () => {}, { every = 5000, stop = () => false } = {}) {
  let last = null;
  // The first pass after a login opens a closed app, so its sessions come back after a reboot (once per login: an app the person quit later stays quit).
  while (opts.open_at_login && !stop()) {
    const release = claimRestart(deps);
    if (!release) { await deps.sleep(every); continue; }
    const app = opts.app || DEFAULT_APP;
    try {
      if (deps.loginClaim?.() && !restartRunning(deps, deps.now()) && !pendingRestart(deps, app) && !(await appGeneration(opts, deps)).main) {
        const o = await openApp(deps, app, { by: 'login' });
        log(o.code === 0 ? `${app} was closed at login: opened it in the background` : `${app} was closed at login and would not open: ${o.stderr.trim().slice(0, 200)}`);
      }
    } finally { release(); }
    break;
  }
  while (!stop()) {
    try {
      const g = await appGeneration(opts, deps);
      const key = g.main ? g.key : null;
      if (key && key !== last) {
        const r = await resumeOnly(opts, deps, log);
        if (!r.retry) last = key;
        deps.recorded?.({ at: new Date(deps.now()).toISOString(), key, ok: r.ok, skipped: r.skipped || null, resumed: (r.resume || []).map((x) => ({ id: x.id, title: x.title, outcome: x.outcome })), failed: r.failed || null });
      }
      if (!key) last = null;
    } catch (e) { log(`watch: ${e.message || e}`); }
    await deps.sleep(every);
  }
}

// ---------- reading the state ----------

// What --status tells: the run in progress or the last one, from status.json (written at every step), last.json (the
// finished report) and the newest run log.
export function readState(dir = stateDir(), now = Date.now()) {
  const json = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } };
  const st = json('status.json'), last = json('last.json'), resumer = json('resume-only.json');
  let log = null, tail = [];
  try {
    log = fs.readdirSync(dir).filter((f) => /^run-.*\.log$/.test(f)).sort().at(-1) || null;
    if (log) tail = fs.readFileSync(path.join(dir, log), 'utf8').trim().split('\n').slice(-4);
  } catch { /* no folder yet */ }
  const base = { dir, log: log ? path.join(dir, log) : null, tail, resumer };
  if (!st && !last) return { ...base, state: 'none' };
  if (!st) return { ...base, state: last.ok ? 'done' : 'failed', step: last.failed ? `failed at ${last.failed.stage}` : 'finished', started: last.started_at, result: last };
  const age = Math.max(0, Math.round((now - Date.parse(st.updated || st.started)) / 1000));
  // last.json is the report of the run that wrote status.json only once that run has finished.
  const result = st.state !== 'running' && last && Math.abs(Date.parse(last.started_at) - Date.parse(st.started)) < 10000 ? last : null;
  const failed = st.state !== 'running' && verificationFailure(dir, st.restarted_at);
  if (failed) {
    Object.assign(st, { state: 'failed', step: 'failed at verify', failed });
    if (result) Object.assign(result, { ok: false, failed });
  }
  return { ...base, state: st.state, step: st.step, started: st.started, updated: st.updated, age_s: age, stale: st.state === 'running' && age > 600, ...(st.failed ? { failed: st.failed } : {}), ...(st.not_resumed ? { not_resumed: st.not_resumed } : {}), ...(st.archived ? { archived: st.archived } : {}), result };
}

// A restart job that is running now (its last step under ten minutes ago): starting another would end it mid-way.
export const runInProgress = (dir = stateDir(), now = Date.now()) => { const s = readState(dir, now); return s.state === 'running' && !s.stale ? s : null; };

export function renderState(s) {
  if (s.state === 'none') return `no restart has run on this Mac yet${s.resumer ? `\n${renderResumer(s.resumer)}` : ''}`;
  const L = [];
  const head = { running: `RUNNING: ${s.step || 'starting'}`, done: 'DONE', failed: `FAILED: ${s.step || ''}` }[s.state] || s.state;
  L.push(`restart-copilot ${head}`);
  L.push(`  started ${s.started}${s.updated ? `, last step ${s.age_s} s ago (${s.updated})` : ''}`);
  if (s.stale) L.push(`  no step for ${Math.round(s.age_s / 60)} min: the job may have died; read the log below`);
  if (s.failed) L.push(`  failed at ${s.failed.stage}: ${s.failed.why}`);
  if (s.not_resumed?.length) L.push(`  not resumed: ${s.not_resumed.map((id) => id.slice(0, 8)).join(', ')}`);
  if (s.archived?.length) L.push(`  archived, not resumed: ${s.archived.map((id) => id.slice(0, 8)).join(', ')}`);
  const r = s.result;
  if (r) {
    L.push(`  steps: ${r.steps.map((x) => x.step.split(' {')[0]).join(' → ')}`);
    for (const x of r.resume || []) L.push(`  ${x.id.slice(0, 8)} ${x.title || ''}: ${x.outcome}`);
  }
  if (s.log) L.push(`  log: ${s.log}`);
  if (s.state === 'running') for (const l of s.tail) L.push(`    ${l}`);
  if (s.resumer) L.push(renderResumer(s.resumer));
  return L.join('\n');
}

const renderResumer = (r) => `resume watcher: its last look, at ${r.at}, was at app process ${r.key}: ${r.skipped ? r.skipped : r.ok ? `resumed ${r.resumed.length}` : `NOT everything resumed (${(r.resumed || []).filter((x) => !/^(resumed|already continued|gone)/.test(x.outcome)).map((x) => `${short(x.id)}: ${x.outcome}`).join('; ') || r.failed?.why})`}`;

// ---------- the launchd agent for the resume watcher ----------

export const KEEPER_LABEL = 'bot.ouro.housesitter.copilot-resume';

export function keeperPlist({ node, bin, env = {}, log }) {
  const x = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const envs = Object.entries(env).map(([k, v]) => `    <key>${x(k)}</key><string>${x(v)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${KEEPER_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${[node, bin, 'restart-copilot', '--resume-only', '--watch', '--open-at-login'].map((a) => `    <string>${x(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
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

// Write (and, unless dry, load) the agent that runs `restart-copilot --resume-only --watch --open-at-login` at login and keeps it running.
// `before` runs once the agent is written and before it loads: installing it must not resume the app that is already up.
export async function installKeeper({ node, bin, env, home = os.homedir(), dry = false, before = async () => {}, launchctl = (a) => run('/bin/launchctl', a), uid = process.getuid() }) {
  const file = path.join(home, 'Library', 'LaunchAgents', `${KEEPER_LABEL}.plist`);
  const log = path.join(home, 'Library', 'Logs', 'housesitter-copilot-resume.log');
  const text = keeperPlist({ node, bin, env, log });
  if (dry) return { ok: true, dry_run: true, plist: file, log, text };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(file, text);
  await before();
  await launchctl(['bootout', `gui/${uid}/${KEEPER_LABEL}`]);
  const r = await launchctl(['bootstrap', `gui/${uid}`, file]);
  return { ok: r.code === 0, plist: file, log, error: r.stderr.trim() };
}
