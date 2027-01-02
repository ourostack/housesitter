// What the recovery jobs share: where they keep their state, the incident record, telling the agent once after the fact,
// and the launchd agents that run them. No model turns are spent here: each job is a plain program that launchd runs on a
// timer, and the agent hears only when there is something to say.

import { execFile, spawn as spawnChild } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localV2, which } from './peer-watch.mjs';
import { loadConfig } from './config.mjs';
import { hasIt, receiptOrder } from './check-in.mjs';
import { authorizedPromptTell, promptDelivery } from './prompt-delivery.mjs';

export const incidentsDir = (home = os.homedir()) => path.join(home, 'Library', 'Logs', 'housesitter', 'incidents');

export const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
export const hhmm = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
export const short = (id) => String(id).slice(0, 8);

export const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
export const writeJson = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2)); };

export const run = (file, argv, { timeoutMs = 30000, env } = {}) => new Promise((res) => {
  execFile(file, argv, { timeout: timeoutMs, env, maxBuffer: 64 << 20 }, (err, stdout, stderr) => res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, timedOut: Boolean(err?.killed), stdout: String(stdout || ''), stderr: String(stderr || ''),
    ...(['ENOENT', 'EACCES', 'ENOEXEC'].includes(err?.code) ? { notSent: true } : {}) }));
});

// ---------- the incident record: one JSON line each, in the state folder ----------

export const incidentFile = (state) => path.join(state, 'incidents.jsonl');

export function recordIncident(state, rec) {
  fs.mkdirSync(state, { recursive: true });
  fs.appendFileSync(incidentFile(state), `${JSON.stringify(rec)}\n`);
}

export function readIncidents(state) {
  try { return fs.readFileSync(incidentFile(state), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

// The incidents of these kinds in the last `withinMs`, oldest first.
export const recentIncidents = (state, kinds, withinMs, now) => readIncidents(state).filter((r) => kinds.includes(r.kind) && now - Date.parse(r.at) <= withinMs);

// ---------- telling the agent ----------

// The agent's CLI: named, on PATH, or where its installer puts it (launchd's PATH is short).
export function findOuro(home = os.homedir(), env = process.env) {
  return env.HOUSESITTER_OURO || which('ouro', env.PATH || '') || [path.join(home, '.ouro-cli', 'bin', 'ouro')].find((p) => fs.existsSync(p)) || null;
}

// One message to the agent, which tells the person. Every message is also appended to told.log in the state folder.
// Ouro's CLI asks who wanted a message sent: this is Housesitter's standing job, set up by the operator.
export const WHY = 'Housesitter is the operator\'s standing Mac-keeping job; it reports what it did without being asked';

// A turn takes minutes and a launchd job has seconds, so the turn is left running on its own (its own process group, or
// launchd ends it with the job) and its reply goes to told-replies.log. One still running after the wait counts as sent, and the log says so.
// With a receipt (peer-watch.mjs), wait only for ouro-v2 to take the message, not for a reply.
// With `quiet`, nothing the turn prints is kept or given back: the agent may repeat what it was told.
// A turn can act, so a notice ends by saying it asks for nothing; one that asks for work passes `notice: null`.
export const NOTICE = 'This is a notice: reply in one line, take no action.';

export function startTurn({ agent, text, state, notice = NOTICE, home = os.homedir(), bin = path.join(home, '.local', 'bin', 'ouro-v2'), waitMs = 60000,
  session = 'housesitter', program = null, accepted = null, inboundKey, why, quiet = false, replyFile = null, spawn = spawnChild }) {
  return new Promise((res) => {
    const log = path.join(state, 'told-replies.log');
    fs.mkdirSync(state, { recursive: true });
    const fd = replyFile ? fs.openSync(replyFile, 'wx', 0o600) : quiet ? null : fs.openSync(log, 'a');
    const from = quiet || replyFile ? 0 : fs.fstatSync(fd).size;
    const [cmd, ...args] = program ?? [bin, 'run-turn', '--bundle', path.join(home, 'AgentBundles', `${agent}.ouro`), '--session', session, '--message', notice ? `${text}\n\n${notice}` : text];
    if (inboundKey) args.push('--inbound-key', inboundKey);
    if (why) args.push('--why', why);
    if (replyFile) args.push('--json');
    let child;
    try { child = spawn(cmd, args, { cwd: home, detached: true, stdio: ['ignore', fd ?? 'ignore', replyFile ? 'ignore' : fd ?? 'ignore'] }); }
    finally { if (fd !== null) fs.closeSync(fd); }
    const said = () => (quiet || replyFile ? '' : fs.readFileSync(log).subarray(from).toString().trim());
    let over = false;
    function done(code, stderr = '', timedOut = false, notSent = false) {
      over = true;
      clearTimeout(timer);
      clearInterval(look);
      child.unref();
      res({ code, stderr, ...(timedOut ? { timedOut } : {}), ...(notSent ? { notSent } : {}) });
    }
    const look = accepted ? setInterval(() => { if (accepted()) done(0); }, 500) : null;
    const timer = setTimeout(() => {
      if (!accepted) done(0, 'the turn was still running');
      else if (accepted()) done(0);
      else done(1, inboundKey ? 'no receipt from ouro-v2' : 'ouro-v2 has not taken it yet', true);
    }, waitMs);
    child.on('error', (e) => done(1, e.message, false, child.pid === undefined));
    child.on('exit', (code) => (over ? null : accepted?.() ? done(0) : done(code ?? 1, code === 0 ? '' : said() || `ouro-v2 run-turn exited ${code}`)));
  });
}

/** A process list without the messages on its command lines: one under way is an argument of `ouro msg` or a turn, and can be private. */
export const withoutMessages = (ps) => {
  let cut = false; // a message's own line breaks may start new lines
  return String(ps).split('\n').filter((l) => { const row = /^\s*(?:\d+\s+\d+|PID)\s/.test(l); if (row) cut = /\s(?:msg --to|run-turn --bundle)\s/.test(l); return row || !cut; })
    .map((l) => l.replace(/(\s(?:msg --to|run-turn --bundle)\s).*$/, '$1(not kept here)')).join('\n');
};

export const ON_V2 = (r) => r.code !== 0 && /runs on ouro-v2/.test(r.stderr);

// The agent this Mac's messages go to. A config that cannot be read must not stop the job that has something to say.
function configuredAgent() {
  try { return loadConfig().agent; } catch { return null; }
}

// An unknown send can still arrive later. Keep its identity until a receipt, without retaining its words.
const noticeHash = (identity) => createHash('sha256').update(JSON.stringify(identity)).digest('hex');
const noticeDirectory = (state, scope) => path.join(state, 'pending-notices', noticeHash(scope));
function savedNotice(file) {
  const key = fs.readFileSync(file, 'utf8');
  if (!/^housesitter-notice:[0-9a-f-]{36}$/.test(key)) throw new Error('invalid pending notice identity');
  return { key, received: () => { try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } } };
}
function pendingNotice(state, scope, identity) {
  const dir = noticeDirectory(state, scope);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, noticeHash(identity));
  if (!fs.existsSync(file)) {
    const tmp = `${file}.${randomUUID()}.new`;
    const key = `housesitter-notice:${randomUUID()}`;
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, key); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    } finally { fs.unlinkSync(tmp); }
  }
  return savedNotice(file);
}

export function realTell(options = {}) {
  const { state, home = os.homedir(), agent = process.env.HOUSESITTER_AGENT || configuredAgent() || 'ouroboros', notice,
    recipient, promptExecute, messageRun = run, turn = startTurn, has = (key) => hasIt(agent, key, { home }), order = (keys) => receiptOrder(agent, keys, { home }) } = options;
  const log = (row) => {
    try { fs.mkdirSync(state, { recursive: true }); fs.appendFileSync(path.join(state, 'told.log'), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`); } catch { /* the log is a courtesy */ }
  };
  // `logged` is what told.log keeps in place of a text with something private in it. The answer to such a text, and an error
  // that came with it, can repeat it, so neither is kept in any log: only whether it was sent, and the exit code. Its turn is
  // a conversation of its own, or the reply to a later, ordinary message could repeat it too.
  const scopeOf = (scope, quiet) => [agent, scope, quiet, notice === undefined ? NOTICE : notice];
  const tell = async (text, { logged = text, quiet = logged !== text, inboundKey, noticeId = text, noticeScope = noticeId,
    actionable = false, informational = false, promptGuard } = {}) => {
    if (actionable) {
      let route = recipient;
      if (route === undefined) {
        try { route = loadConfig().prompt_delivery; } catch { return { ok: false, blocked: true, error: 'Prompt delivery held: configuration could not be read; no trust was changed' }; }
      }
      const r = await authorizedPromptTell({ recipient: route, agent, execute: promptExecute,
        reserve: (program, refused) => promptDelivery({ state, causes: [] }).commitRoute(inboundKey, createHash('sha256').update(JSON.stringify([agent, program])).digest('hex'), promptGuard, refused),
      })(text, { inboundKey });
      try {
        fs.mkdirSync(state, { recursive: true, mode: 0o700 });
        fs.appendFileSync(path.join(state, 'told.log'), `${JSON.stringify({ at: new Date().toISOString(), ok: r.ok, text: logged === text ? 'Prompt episode notice (content not kept)' : logged, error: r.error, inboundKey })}\n`, { mode: 0o600 });
      } catch { /* the log is a courtesy: failing here would lose the result, and with it the ordinary notice */ }
      if (!r.ok) console.error(r.error);
      return r;
    }
    if (informational) { // sent without NOTICE: this one asks to be passed on
      // Under the prompt's own key, this would make the agent drop a later request to act on it as a repeat.
      inboundKey = inboundKey && `housesitter-prompt-information:${noticeHash(inboundKey)}`;
    }
    const ouro = findOuro(home);
    let r = { code: 1, stderr: 'the ouro CLI was not found', notSent: true };
    let deliveryKey;
    // The CLI starts `node` by name, and a launchd job's PATH may not have it: this program's own node will do.
    const v2 = localV2(agent, home);
    if (ouro && !v2) r = await messageRun(ouro, ['msg', '--to', agent, '--why', WHY, text], { timeoutMs: 60000, env: { ...process.env, PATH: `${process.env.PATH || '/usr/bin:/bin'}:${path.dirname(process.execPath)}` } });
    // An agent on ouro-v2 does not read that queue, and the CLI says so. Its door is a turn.
    const usingV2 = v2 || (!r.timedOut && ON_V2(r));
    if (usingV2) {
      try {
        const pending = inboundKey ? null : pendingNotice(state, scopeOf(noticeScope, quiet), noticeId);
        const key = inboundKey || pending.key;
        deliveryKey = key;
        let taken = false, unreadable = false;
        const accepted = () => {
          try { taken ||= has(key) === true; } catch { unreadable = true; }
          return taken;
        };
        r = accepted() ? { code: 0 } : await turn({ agent, text, state, notice: informational ? null : notice, home, quiet, inboundKey: key, accepted, why: WHY, ...(quiet ? { session: 'housesitter-private' } : {}) });
        if (accepted()) {
          r = { code: 0 };
          pending?.received();
        } else r = { ...r, code: r.code || 1, stderr: unreadable ? 'could not read the notice receipt' : r.stderr || 'no receipt from ouro-v2', ...(unreadable ? { notSent: false } : {}) };
      } catch {
        // Receipt and filesystem failures can contain private paths or message text.
        r = { code: 1, stderr: 'could not confirm the notice receipt; check ouro-v2 status --agent <agent> --json' };
      }
    } else if (r.code !== 0) r.stderr = r.timedOut ? 'ouro msg took too long' : quiet ? `ouro msg exited ${r.code}` : r.stderr;
    if (quiet && r.code === 0) r.stderr = '';
    if (quiet && usingV2 && r.code !== 0) r.stderr = r.timedOut ? 'no receipt from ouro-v2 before the wait ended' : `no receipt from ouro-v2 (exit ${r.code})`;
    const detail = String(r.stderr || '').trim().slice(0, 200) || (usingV2 ? 'no receipt from ouro-v2' : `ouro msg exited ${r.code}`);
    const error = r.code === 0 ? null : detail;
    log({ ok: r.code === 0, text: logged, ...(deliveryKey ? { inboundKey: deliveryKey } : {}), note: r.code === 0 && r.stderr ? detail : undefined, error: error ?? undefined });
    return { ok: r.code === 0, error, ...(informational && r.code !== 0 && r.timedOut ? { timedOut: true } : {}),
      ...(informational && r.code !== 0 && r.notSent === true ? { notSent: true } : {}) }; // Any other failure may have arrived.
  };
  // A retired failure can be accepted late. Observe it without sending obsolete news again.
  tell.received = (inboundKey) => {
    let received;
    try { received = has(inboundKey) === true; } catch { return false; }
    if (received) log({ ok: true, text: 'An earlier notice was accepted', inboundKey });
    return received;
  };
  tell.orderReceived = (keys) => {
    try {
      const received = order(keys);
      if (received) return received;
    } catch { /* Do not guess which accepted notice was last. */ }
    log({ ok: false, text: 'Notice receipt check', error: 'could not establish receipt order; check ouro-v2 status --agent <agent> --json' });
    return null;
  };
  tell.receivedFor = (scope) => {
    const dir = noticeDirectory(state, scopeOf(scope, false));
    let files;
    try { files = fs.readdirSync(dir); } catch (e) {
      if (e.code !== 'ENOENT') log({ ok: false, text: 'Notice receipt check', error: 'could not read pending notice identities' });
      return false;
    }
    let received = false;
    for (const file of files.filter((f) => /^[0-9a-f]{64}$/.test(f))) {
      try {
        const pending = savedNotice(path.join(dir, file));
        if (tell.received(pending.key)) { pending.received(); received = true; }
      } catch {
        log({ ok: false, text: 'Notice receipt check', error: 'could not confirm a pending notice receipt' });
      }
    }
    return received;
  };
  tell.recipient = agent;
  tell.forRecipient = (recipient) => realTell({ ...options, state, home, agent: recipient, notice, messageRun, turn });
  return tell;
}

// ---------- launchd agents ----------

const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');

export function agentPlist({ label, program, env = {}, log, every = null, minutes = null, watch = null, session = 'Aqua', keepAlive = false, interactive = false }) {
  const envs = Object.entries(env).map(([k, v]) => `    <key>${esc(k)}</key><string>${esc(v)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(label)}</string>
  <key>ProgramArguments</key>
  <array>
${program.map((a) => `    <string>${esc(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
${watch ? `  <key>WatchPaths</key><array><string>${esc(watch)}</string></array>\n` : ''}${every ? `  <key>StartInterval</key><integer>${every}</integer>\n` : ''}${minutes ? `  <key>StartCalendarInterval</key>\n  <array>\n${minutes.map((m) => `    <dict><key>Minute</key><integer>${m}</integer></dict>`).join('\n')}\n  </array>\n` : ''}${keepAlive ? '  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>10</integer>\n' : ''}${interactive ? '  <key>ProcessType</key><string>Interactive</string>\n' : ''}  <key>LimitLoadToSessionType</key><string>${session}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envs}
  </dict>
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict>
</plist>
`;
}

export const agentPath = (label, home = os.homedir()) => path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);

export const agentLoaded = async (label, launchctl = (a) => run('/bin/launchctl', a)) => (await launchctl(['list', label])).code === 0;

/** 'loaded', 'none', or 'unknown' when launchd didn't say. It answers 113 for no such job, and 112 when nobody is logged in at
 *  the screen, as over SSH: then no job of theirs is loaded at all. */
export const agentState = async (label, { launchctl = (a) => run('/bin/launchctl', a), uid = process.getuid() } = {}) => ({ 0: 'loaded', 112: 'none', 113: 'none' })[(await launchctl(['print', `gui/${uid}/${label}`])).code] ?? 'unknown';

// Is a job switched off on purpose? In the config's launchd_disabled list, or with launchctl.
export async function jobOff(label, { launchctl, uid, held = loadConfig().launchd_disabled }) {
  if (Array.isArray(held) && held.includes(label)) return 'config';
  return String((await launchctl(['print-disabled', `gui/${uid}`])).stdout || '').includes(`"${label}" => disabled`) ? 'launchctl' : null;
}

// Write (and, unless dry, load) one agent. Loading replaces a running copy of the same label. Every installer comes through here,
// so none loads a job that is off on purpose. `before` runs once the agent is written and before it loads.
export async function installAgent({ label, program, env, every, minutes, keepAlive, interactive, logName, before = async () => {}, home = os.homedir(), dry = false, launchctl = (a) => run('/bin/launchctl', a), uid = process.getuid(), held, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const off = await jobOff(label, { launchctl, uid, held });
  if (off) return { ok: true, held: true, label, plist: agentPath(label, home), skipped: `${label} is off on purpose (${off === 'config' ? 'launchd_disabled' : 'launchctl disable'})` };
  const file = agentPath(label, home);
  const log = path.join(home, 'Library', 'Logs', logName);
  const text = agentPlist({ label, program, env, log, every, minutes, keepAlive, interactive });
  if (dry) return { ok: true, dry_run: true, label, plist: file, log, text };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(file, text);
  await before();
  await launchctl(['bootout', `gui/${uid}/${label}`]);
  // One that was mid-run is let go only once it has ended, and until then launchd refuses to load it again.
  let r;
  for (let i = 0; i < 15 && (r = await launchctl(['bootstrap', `gui/${uid}`, file])).code !== 0; i++) await sleep(1000);
  return { ok: r.code === 0, label, plist: file, log, error: r.stderr.trim() };
}

export async function uninstallAgent({ label, home = os.homedir(), launchctl = (a) => run('/bin/launchctl', a), uid = process.getuid() }) {
  await launchctl(['bootout', `gui/${uid}/${label}`]);
  fs.rmSync(agentPath(label, home), { force: true });
  return { ok: true, label, plist: agentPath(label, home) };
}

// The jobs, each a plain program on a timer. --install-recovery loads them all.
export const AGENTS = {
  heartbeat: { label: 'bot.ouro.housesitter.heartbeat', args: ['restart-copilot', '--heartbeat', '--quiet'], every: 30, logName: 'housesitter-heartbeat.launchd.log' },
  os: { label: 'bot.ouro.housesitter.os-updates', args: ['restart-copilot', '--os-updates', '--quiet'], every: 300, logName: 'housesitter-os-updates.launchd.log' },
  steer: { label: 'bot.ouro.housesitter.steer', args: ['steer', '--repair', '--no-sessions', '--quiet'], every: 120, logName: 'housesitter-steer.launchd.log' },
  disk: { label: 'bot.ouro.housesitter.disk-prune', args: ['restart-copilot', '--disk-prune', '--quiet'], every: 600, interactive: true, logName: 'housesitter-disk-prune.launchd.log' },
  fleet: { label: 'bot.ouro.housesitter.fleet-run', args: ['fleet', 'run', '--serve', '--quiet'], every: 60, logName: 'housesitter-fleet-run.launchd.log' },
  hold: { label: 'bot.ouro.housesitter.hold', args: ['hold', '--quiet'], every: 3600, logName: 'housesitter-hold.launchd.log' },
  // By the clock, not every so often: launchd holds interval jobs until a login finishes, and this one checks for that (after-boot.mjs).
  calendar: { label: 'bot.ouro.housesitter.calendar-jobs', args: ['restart-copilot', '--calendar-jobs', '--quiet'], minutes: [2, 7, 12, 17, 22, 27, 32, 37, 42, 47, 52, 57], logName: 'housesitter-calendar-jobs.launchd.log' },
};
export const SWEEP = 'bot.ouro.housesitter.build-sweep';
export const PLUGIN_UPDATES = 'bot.ouro.housesitter.plugin-update-restart';
/** Timed jobs that got hardly any time on a busy Mac until they were Interactive. An update gives an older install the class too. */
export const BUSY_MAC_JOBS = [AGENTS.disk.label, SWEEP, PLUGIN_UPDATES];
/** Jobs that delete files. Somebody may have unloaded one to keep them, so only whoever looks after that Mac loads it again. */
export const CLEANERS = [AGENTS.disk.label, SWEEP];

// Jobs an older version installed and this one retired (the health watch is Shepherd's; load-shed is gone): unloaded and removed, so no
// launchd job keeps calling a flag that is gone.
export const RETIRED = ['bot.ouro.housesitter.health-watch', 'bot.ouro.housesitter.load-shed'];

export async function retireAgents({ home = os.homedir(), dry = false, launchctl = (a) => run('/bin/launchctl', a), uid = process.getuid() } = {}) {
  const out = [];
  for (const label of RETIRED) {
    const plist = agentPath(label, home);
    if (!fs.existsSync(plist)) continue;
    out.push(dry ? { ok: true, dry_run: true, label, plist } : await uninstallAgent({ label, home, launchctl, uid }));
  }
  return out;
}

// A schedule can miss its first run after last.json and the incident have already been written.
export function verificationFailure(dir, restartedAt) {
  if (!restartedAt) return null;
  const state = readJson(path.join(dir, 'restart-verified.json'));
  if (state?.lastRestartAt !== Date.parse(restartedAt) || state.verified?.ok !== false) return null;
  return state.verified.problems?.length ? { stage: 'verify', why: problemsText(state.verified.problems) } : null;
}

/** Every problem a check found, in one line. */
export const problemsText = (problems) => (problems.length > 1 ? `${problems.length} problems: ` : '') + problems.map((p) => p.why).join('; ');

// What --status shows of the recovery jobs: the heartbeat's last run and the last incidents. The six-hour health watch is Shepherd's.
export function readRecovery(dir, now = Date.now()) {
  const b = readJson(path.join(dir, 'heartbeat.json'), {});
  const incidents = readIncidents(dir).slice(-5).map((i) => {
    const failed = verificationFailure(dir, i.restarted_at);
    return failed ? { ...i, ok: false, failed } : i;
  });
  const file = path.join(dir, 'calendar-jobs', 'decisions.jsonl');
  let calendar = [];
  try {
    const fd = fs.openSync(file, 'r');
    let text;
    try {
      const size = fs.fstatSync(fd).size, offset = Math.max(0, size - 131072), buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      text = buf.toString('utf8');
      if (offset) text = text.slice(text.indexOf('\n') + 1);
    } finally { fs.closeSync(fd); }
    const decisions = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    calendar = decisions.filter((d, i) => {
      if (d.action === 'attempting') return !decisions.slice(i + 1).some((later) =>
        ['kicked', 'kick-failed'].includes(later.action) && later.label === d.label &&
        later.fire_at === d.fire_at && later.evidence_at === d.evidence_at);
      return ['report', 'kicked', 'kick-failed', 'error', 'invalid', 'scan-error'].includes(d.action);
    }).slice(-5);
  } catch (e) {
    if (e.code !== 'ENOENT') calendar = [{ action: 'error', reason: `cannot read ${file}: ${e.message}` }];
  }
  return { beat_at: b.beat_at || null, beat_age_s: b.beat_at ? Math.round((now - Date.parse(b.beat_at)) / 1000) : null, app: b.app || null, bad: b.bad || null, incidents, calendar };
}

export function renderRecovery(r, { alive = null } = {}) {
  const L = [];
  if (r.beat_at) L.push(`heartbeat: last run ${r.beat_age_s} s ago${r.beat_age_s > 180 ? ' (STALE: the job may not be running)' : ''}${r.bad ? `; the app is failing its probe since ${r.bad.since} (${r.bad.failures.join(', ')})` : alive === false ? '; the app is not running' : '; no probe is failing'}`);
  else L.push('heartbeat: not running yet (restart-copilot --install-recovery)');
  L.push('health watch: Shepherd\'s; `shepherd watch --status` shows the resumed sessions it follows');
  for (const i of r.incidents) {
    const reason = i.failed?.why ? `: ${i.failed.why}` : '';
    const missing = i.not_resumed?.length ? `; not resumed: ${i.not_resumed.map(short).join(', ')}` : '';
    L.push(`  ${i.at} ${i.kind}${i.cause ? ` (${i.cause})` : ''}${i.ok === false ? ' FAILED' : ''}${reason}${missing}${i.evidence ? `: ${i.evidence}` : ''}`);
  }
  for (const d of r.calendar || []) L.push(`  calendar jobs: ${d.at || 'unknown time'} ${d.label || d.file || 'check'}: ${d.reason}`);
  return L.join('\n');
}

// One honest status line per recovery agent after an install/uninstall pass.
// A job that is off on purpose is skipped by installAgent (it returns { held: true }),
// so the line must say it was held off, not claim it was installed and loaded.
export function recoveryLine(r, { uninstall = false } = {}) {
  if (uninstall) return `removed ${r.plist}`;
  if (r.held) return `held off: ${r.skipped}, so it was not written or loaded`;
  if (r.dry_run) return `would write ${r.plist} and load it`;
  if (r.ok) return `installed ${r.plist} and loaded it (${r.label})`;
  return `✗ ${r.label}: launchctl would not load it: ${r.error}`;
}

// The Mac must not sleep while agents work on it: a user-level caffeinate held by launchd (no password needed). A few lines of
// shell in the job itself, so no release has to work for the Mac to stay awake. Listed as off, it says so and unloads itself,
// because launchd would start it again every ten seconds. A list that can't be read stops nothing, as in bin's listedOff.
const AWAKE = 'bot.ouro.housesitter.keep-awake';
export const KEEP_AWAKE = { label: AWAKE, program: ['/bin/sh', '-c', `list="\${HOUSESITTER_CONFIG:-$HOME/.config/housesitter/config.json}"
if plutil -extract launchd_disabled json -o - "$list" 2>/dev/null | grep -qF '"${AWAKE}"'; then
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) ${AWAKE} is listed under launchd_disabled in $list, so it did nothing"
  exec launchctl bootout "gui/$(id -u)/${AWAKE}"
fi
exec caffeinate -imsu`], keepAlive: true, logName: 'housesitter-keep-awake.log' };
