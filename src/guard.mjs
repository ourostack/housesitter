// `housesitter guard`: every Mac in the `buddies` list runs one, and each watches itself and all the others, so no Mac is the only
// thing keeping another alive. On 2026-12-21 the mini's memory guard ran only on ouroboros-host, and that Mac going down would have
// left the mini with none.
//
// Every tick, for each Mac (itself by running src/guard-probe.sh, a buddy by piping it over SSH):
//   memory   the GitHub Copilot app is closed when it is what fills memory. Its own guard goes by memory pressure alone; the guards
//            outside also go by sustained pageouts. Free memory is only logged: macOS fills it with file cache on a healthy Mac. A webview that alone is over the limit is ended first.
//   alive    does the buddy answer, is its guard still writing its beat, are its Housesitter jobs healthy? A stopped guard is
//            restarted from outside, twice at most. A macOS update on its way there is told too: a restart can wait at the login window.
// It acts only on a complete reading taken in the same tick: a Mac it can't see is reported, never acted on.
// Config, the same list on every Mac (top level of config.json):
//   "buddies": [{ "host": "<name ssh reaches, and its own name>", "agent": "<the agent there>",
//                 "watch_only": true  /* a person works there: never close anything */, "sleeps": true  /* being away is not news */ }]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { iso, readJson, writeJson } from './recovery.mjs';

export const LABEL = 'bot.ouro.housesitter.guard';
export const G = {
  tickMs: 12000,
  pressure: 2, pressureCopilotMB: 4096,
  pageoutRise: 1000, pageoutTicks: 3, pageoutCopilotMB: 8192,
  balloonMB: 32768, // whatever pressure and pageouts say: a runaway the compressor hides
  webviewMB: 4096, webviewEveryS: 600,
  beatS: 120, jobsS: 1200, unseenMs: 180000, kickEveryMs: 180000, kicks: 2,
  alertEveryMs: 1800000,
};
const PROBE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'guard-probe.sh'), 'utf8');
const NUMBERS = ['at', 'app_installed', 'raw_mb', 'pressure', 'pageouts', 'copilot_mb', 'webview_mb', 'webview_ended_at', 'shed_at', 'guard_beat', 'jobs_at'];

// A reading, or null when it is cut short or a number is missing: half a reading never counts.
export function parseReading(text) {
  const lines = String(text || '').trim().split('\n');
  if (lines.at(-1) !== 'end') return null;
  const r = Object.fromEntries(lines.slice(0, -1).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
  for (const k of NUMBERS) { if (!/^\d+$/.test(r[k] ?? '')) return null; r[k] = Number(r[k]); }
  return r;
}

// What one Mac's memory calls for: { act: 'shed' | 'webview' | null, alert, why }. `rising`: ticks in a row its pageouts rose.
export const risen = (r, prev) => Boolean(prev && r.pageouts > prev.pageouts + G.pageoutRise);
export function judgeMemory(r, rising, { self = false, watchOnly = false } = {}) {
  let why = null;
  let copilot = 0;
  if (r.pressure >= G.pressure) { why = `memory pressure is ${r.pressure}`; copilot = G.pressureCopilotMB; }
  else if (!self && rising >= G.pageoutTicks) { why = `memory has been written out to disk for ${rising} looks in a row`; copilot = G.pageoutCopilotMB; }
  else if (!self && r.copilot_mb > G.balloonMB) { why = `the GitHub Copilot app has grown to ${r.copilot_mb} MB`; copilot = G.balloonMB; }
  if (!why) return { act: null, alert: false, why };
  // Closing the app helps only when the app is what fills memory.
  if (watchOnly || r.copilot_mb <= copilot) return { act: null, alert: true, why };
  const webview = r.webview_mb > G.webviewMB && r.at - r.webview_ended_at >= G.webviewEveryS;
  return { act: webview ? 'webview' : 'shed', alert: true, why };
}

// What is wrong with a Mac as a buddy: { unseen, guard, jobs }, each null or the words for it.
export function judgeAlive(r, { unseenSince = null, now, self = false, sleeps = false } = {}) {
  if (!r) return { unseen: !sleeps && unseenSince != null && now - unseenSince >= G.unseenMs ? `has not answered for ${Math.round((now - unseenSince) / 60000)} min` : null, guard: null, jobs: null, update: null };
  const beat = r.at - r.guard_beat;
  const jobs = r.at - r.jobs_at;
  return {
    unseen: null,
    guard: self || beat <= G.beatS ? null : r.guard_beat ? `its guard stopped ${Math.round(beat / 60)} min ago` : 'its guard has never run',
    jobs: self ? null : r.jobs_failing ? `these Housesitter jobs are failing: ${r.jobs_failing}` : jobs > G.jobsS ? 'nothing there has checked its Housesitter jobs for over 20 min' : null,
    update: !self && r.update ? `${r.update}. When it installs, that Mac restarts and can wait at the login window` : null,
  };
}

const BACK = { unseen: 'it answers again', guard: 'its guard is running again', jobs: 'its Housesitter jobs are healthy again' };

// One tick over every Mac. `mem` is this guard's memory between ticks: { [host]: { prev, unseenSince, kicks, kickedAt, told: { [problem]: at } } }.
export async function tick({ me, buddies, mem, deps, log }) {
  const say = [];
  const seen = {};
  await Promise.all(buddies.map(async (b) => {
    const self = b.host === me;
    const m = (mem[b.host] ??= { told: {} });
    const r = parseReading(await deps.probe(b.host, self, ['read']));
    const now = deps.now();
    m.unseenSince = r ? null : m.unseenSince ?? now;
    const problems = judgeAlive(r, { unseenSince: m.unseenSince, now, self, sleeps: b.sleeps });
    let did = '';
    if (r) {
      m.rising = risen(r, m.prev) ? (m.rising ?? 0) + 1 : 0;
      const v = judgeMemory(r, m.rising, { self, watchOnly: b.watch_only });
      m.prev = r;
      if (v.act) did = String(await deps.probe(b.host, self, [v.act, String(r.at), me])).trim().split('\n').at(-1) || 'none: no answer';
      const done = did.startsWith('done');
      log(`${b.host} raw=${r.raw_mb} copilot=${r.copilot_mb} webview=${r.webview_mb} pressure=${r.pressure} pageouts=${r.pageouts}${v.why ? `; ${v.why}` : ''}${did ? `; ${v.act}: ${did}` : ''}`);
      // Another guard having acted on it first is not news: that one says so.
      if (v.alert && (done || !v.act)) problems.memory = `${v.why}. ${done ? did.replace(/^done: e/, 'I e') : b.watch_only ? 'I close nothing on this Mac' : `The GitHub Copilot app uses only ${r.copilot_mb} MB, so I did not close it`}. Using the most: ${r.top}`;
      if (done) delete m.told.memory;
      // Outside, and it is the guard itself that has stopped: restart it, and say how that went.
      if (problems.guard && r.guard_beat && (m.kicks ?? 0) < G.kicks && now - (m.kickedAt ?? 0) >= G.kickEveryMs) {
        m.kicks = (m.kicks ?? 0) + 1; m.kickedAt = now;
        const k = String(await deps.probe(b.host, self, ['kick'])).trim().split('\n').at(-1);
        log(`${b.host} ${problems.guard}; kick ${m.kicks}: ${k}`);
        problems.guard += k.startsWith('done') ? `. I restarted it (try ${m.kicks} of ${G.kicks})` : `. I could not restart it: ${k.slice(0, 160) || 'no answer'}`;
        if (m.kicks === G.kicks) delete m.told.guard;
      } else if (problems.guard && m.kicks === G.kicks && now - m.kickedAt >= G.kickEveryMs) {
        problems.guard += `. ${G.kicks} restarts did not help, so I have stopped trying`;
        if (!m.gaveUp) { m.gaveUp = true; delete m.told.guard; }
      }
      if (!problems.guard) { if (m.kicks && now - m.kickedAt < G.kickEveryMs && !m.told.guard) m.told.guard = now; m.kicks = 0; m.gaveUp = false; }
    } else { m.prev = null; m.rising = 0; log(`${b.host} can't be seen`); }
    seen[b.host] = { seen: Boolean(r), ...Object.fromEntries(Object.entries(problems).filter(([, w]) => w)) };
    for (const [k, words] of Object.entries(problems)) {
      // Memory comes and goes tick by tick: told once, and again only after a quiet half hour, or when something was closed.
      const fresh = k === 'memory' ? now - (m.told[k] ?? -Infinity) >= G.alertEveryMs : k === 'update' ? m.updateTold !== words : !m.told[k];
      if (words) {
        m.told[k] = now;
        if (k === 'update') m.updateTold = words;
        if (fresh) say.push({ about: b, up: Boolean(r), text: `${b.host}: ${words}.` });
      } else if (m.told[k] && BACK[k] && (r || k === 'unseen')) { delete m.told[k]; say.push({ about: b, up: Boolean(r), text: `${b.host}: ${BACK[k]}.` }); }
    }
  }));
  return { say, seen };
}

// ---------- the real thing ----------

// Runs the probe here or over SSH and gives its output, '' when it did not finish in time. Nothing here waits longer than `ms`.
export function realProbe({ ms = 15000 } = {}) {
  return (host, self, args) => new Promise((res) => {
    const c = self ? spawn('/bin/bash', ['-s', '--', ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn('/usr/bin/ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'LogLevel=ERROR', host, `bash -s -- ${args.map((a) => `'${a.replace(/'/g, '')}'`).join(' ')}`], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => { c.kill('SIGKILL'); res(''); }, ms);
    c.stdout.on('data', (d) => { out += d; });
    c.on('error', () => { clearTimeout(timer); res(''); });
    c.on('close', () => { clearTimeout(timer); res(out); });
    c.stdin.on('error', () => {});
    c.stdin.end(PROBE);
  });
}

// Tells this Mac's own agent, and the agent on the Mac it is about when that is another one. Each is tried once.
export function realSay({ me, buddies, tellHere, log, run = spawn }) {
  return async ({ about, up, text }) => {
    const mine = await tellHere(text).catch((e) => ({ ok: false, error: e.message }));
    log(`told ${buddies.find((b) => b.host === me)?.agent}: ${mine.ok ? 'yes' : `NO (${mine.error})`}: ${text}`);
    if (!up || about.host === me || !about.agent) return;
    const c = run('/usr/bin/ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', about.host, `cd; "$HOME/.local/bin/ouro-v2" run-turn --bundle "$HOME/AgentBundles/${about.agent}.ouro" --session housesitter --message "$(cat)"`], { stdio: ['pipe', 'ignore', 'ignore'], timeout: 300000 });
    c.on('error', () => {});
    c.on('exit', (code) => log(`told ${about.agent} on ${about.host}: ${code === 0 ? 'yes' : `NO (exit ${code})`}`));
    c.stdin.on('error', () => {});
    c.stdin.end(`${text} (From ${me}'s guard.)\n\nThis is a notice: reply in one line, take no action.`);
  };
}

const beatFile = (state) => path.join(state, 'guard.json');
export const readGuard = (state) => readJson(beatFile(state));

// Until it is stopped. The beat is written after each tick, so a guard that hangs stops writing it, and its buddies see that.
export async function loop({ me, buddies, state, deps, log, once = false }) {
  const mem = readGuard(state)?.mem || {};
  for (const m of Object.values(mem)) { delete m.prev; delete m.rising; }
  for (;;) {
    const { say, seen } = await tick({ me, buddies, mem, deps, log });
    writeJson(beatFile(state), { at: iso(deps.now()), pid: process.pid, me, seen, mem });
    for (const s of say) deps.say(s).catch((e) => log(`could not tell: ${e.message}`));
    if (deps.jobs) await deps.jobs().catch((e) => log(`could not check this Mac's jobs: ${e.message}`));
    if (once) return { seen, say };
    await deps.sleep(G.tickMs);
  }
}

export const LOG = path.join(os.homedir(), 'Library', 'Logs', 'housesitter-guard.log');
export function renderGuard(g, { now, buddies }) {
  if (!buddies?.length) return 'guard: no "buddies" in the config, so this Mac watches no other and none watches it';
  if (!g) return 'guard: it has never run on this Mac. Start it: housesitter guard --install';
  const age = Math.round((now - Date.parse(g.at)) / 1000);
  return [`guard on ${g.me}: ${age <= G.beatS ? 'running' : 'STOPPED'}, last looked ${age} s ago`, ...Object.entries(g.seen).map(([h, s]) => {
    const bad = Object.entries(s).filter(([k]) => k !== 'seen').map(([, w]) => w);
    return `  ${s.seen && !bad.length ? '✓' : s.seen ? '✗' : '?'} ${h}: ${bad.join('; ') || (s.seen ? 'fine' : 'does not answer')}`;
  }), `  log: ${LOG}`].join('\n');
}
