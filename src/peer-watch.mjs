// `housesitter peer watch`: the Mac's counterpart of plugins/housesitter/watch.py. Each tick it peeks at
// Housesitter's gist (a conditional GET, cheap when nothing changed) and wakes the agent on the Mac with
// `ouro msg --to <agent>` (or a turn, when the agent runs on ouro-v2) once per new message; then it flushes the agent's queued sends if they're due. It marks
// nothing read (the agent does that with `peer inbox`) and writes to GitHub only through flush().
//
// It also keeps an eye on the agent's daemon for Housesitter: when the daemon's socket stops answering for two ticks it
// tells Housesitter (and again when it answers), and a message from Housesitter with "do": "ouro-up" (its
// peer_bring_back_ouroboros tool) makes it run `ouro up` and report the result back. That is the one action it takes.
//
// State, beside the peer log: peer-watch.json {etag, woken[], wake_fails, wake_dead_since, wake_until, read_until, daemon, down_ticks,
// down_since, done[]}; peer-watch.log, one line per action.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { DRILL_NOTE, drillLabel, SEEN_MAX } from './peer.mjs';
import { ON_V2, startTurn } from './recovery.mjs';
import { stableNode } from './watch.mjs';

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { const t = `${f}.${process.pid}.tmp`; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, f); };
const WAKE_SHOWN = 10;
const cut = (t) => { const s = String(t).trim(); return s.length > 2000 ? `${s.slice(0, 2000)}… (cut; the whole message is in peer inbox)` : s; };
const oneLine = (t, n) => { const s = String(t).replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const LOG_MAX = 1 << 20;
const RESTART_STALE_MS = 20 * 60000;
const WAKE_STALE_MS = 60 * 60000; // after wakes have failed this long, the next one says the messages may be old

// The first executable called name on PATH, or null.
export function which(name, PATH = process.env.PATH || '') {
  if (name.includes('/')) return name;
  for (const d of PATH.split(':').filter(Boolean)) {
    const f = path.join(d, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* not here */ }
  }
  return null;
}

const runFile = (file, argv, { timeoutMs = 60000 } = {}) => new Promise((res) => {
  execFile(file, argv, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }));
});

// Does the daemon answer on its socket? A connection accepted within 3 s is enough.
export const socketAnswers = (sock) => new Promise((res) => {
  const c = net.createConnection(sock);
  const done = (ok) => { c.destroy(); res(ok); };
  c.setTimeout(3000, () => done(false));
  c.once('connect', () => done(true));
  c.once('error', () => done(false));
});

// p: a peer() from src/peer.mjs. ouro: the ouro executable (null: not found). bin: the housesitter CLI the wake names.
// exec, clock and print are for tests.
export const WHY_RELAY = 'Housesitter\'s peer watch on this Mac relays what Housesitter (the agent on the KVM) sent on the peer link';
export const WHY_RESTART = 'Housesitter\'s peer watch on this Mac reports a Copilot app restart problem on this Mac';

export function peerWatch({ p, dir, agent = 'ouroboros', ouro, bin, node = stableNode(process.execPath), every = 30, exec = runFile, turn = startTurn, keepOpen = () => loadConfig().keep_app_open === true, clock = Date.now, print = () => {},
  socket = '/tmp/ouroboros-daemon.sock', probe = socketAnswers, host = os.hostname().replace(/\.local$/, ''),
  restartDir = path.join(os.homedir(), 'Library', 'Caches', 'housesitter', 'restart-copilot') }) {
  const stateFile = path.join(dir, 'peer-watch.json');
  const logFile = path.join(dir, 'peer-watch.log');
  const log = (line) => {
    const l = `${iso(clock())} ${line}`;
    fs.mkdirSync(dir, { recursive: true });
    try { if (fs.statSync(logFile).size > LOG_MAX) fs.renameSync(logFile, `${logFile}.1`); } catch { /* no log yet */ }
    fs.appendFileSync(logFile, `${l}\n`);
    print(l);
  };

  // The agent decides what to do with a wake, so unlike a notice it does not end with "take no action".
  const wake = async (why, text) => {
    const r = await exec(ouro, ['msg', '--to', agent, '--why', why, text]);
    return ON_V2(r) ? turn({ agent, text, state: dir, notice: null }) : r;
  };

  const wakeText = (fresh, deadSince) => {
    const n = fresh.length, told = fresh.slice(-WAKE_SHOWN), left = n - told.length;
    // The messages themselves go in the wake: an agent's sandbox may not let it run this program to read them.
    return `${n} new message${n === 1 ? '' : 's'} from Housesitter on the peer link:\n\n`
      + told.map((m) => `[${m.at}, id ${m.id}] ${cut(m.text)}`).join('\n\n')
      + `\n\n${left ? `${left} older not shown: '${node}' '${bin}' peer inbox. ` : ''}To answer: '${node}' '${bin}' peer send <text> `
      + '(add --now only if urgent). If a message says tell-ari:, relay it to Ari on Teams.'
      + (deadSince ? ` These wakes had been failing since ${deadSince}, so some of the messages are old and may no longer matter: sort through them in your own time.` : '')
      + drillWake(fresh);
  };
  // A drill on this Mac (drill.json) or a message sent during one on the Comet: say so in the wake.
  const drillWake = (fresh) => {
    const label = drillLabel(dir, clock()) || fresh.map((m) => /^\[planned drill: ([^\]]+)\]/.exec(m.text || '')?.[1]).find(Boolean);
    return label ? ` ${DRILL_NOTE(label)}` : '';
  };

  async function read(st) {
    const now = clock();
    if (now < (st.read_until || 0)) return;
    let r;
    try {
      r = await p.peek(st.etag || null);
    } catch (e) {
      if (e.status === 403 || e.status === 429) {
        const until = e.reset ? e.reset * 1000 : now + (e.retryAfter ?? 60) * 1000;
        st.read_until = Math.max(until, now + 1000);
        log(`read rate-limited (HTTP ${e.status}); next read after ${iso(st.read_until)}`);
      } else {
        log(`read failed: ${oneLine(e.message, 300)}`);
      }
      return;
    }
    delete st.read_until;
    if (r.unchanged) { log('tick: unchanged'); return; }
    for (const m of r.messages) if (m.do === 'ouro-up' && !(st.done || []).includes(m.id)) await bringBack(st, m);
    const woken = new Set(st.woken || []);
    const fresh = r.messages.filter((m) => !woken.has(m.id));
    if (!fresh.length) { delete st.wake_fails; delete st.wake_until; delete st.wake_dead_since; st.etag = r.etag; log(`tick: ${r.messages.length} unread, none new`); return; }
    if (now < (st.wake_until || 0)) return; // the etag stays old, so the next read sees them again
    if (!ouro) { backoff(st, now, 'ouro is not on PATH (use --ouro <path>)'); return; }
    const res = await wake(WHY_RELAY, wakeText(fresh, now - Date.parse(st.wake_dead_since) >= WAKE_STALE_MS && st.wake_dead_since));
    if (res.code !== 0) { backoff(st, now, `exit ${res.code}: ${oneLine(res.stderr || res.stdout, 300)}`); return; }
    st.woken = [...(st.woken || []), ...fresh.map((m) => m.id)].slice(-SEEN_MAX);
    st.etag = r.etag;
    delete st.wake_fails; delete st.wake_until; delete st.wake_dead_since;
    log(`woke ${agent} for ${fresh.map((m) => m.id).join(', ')}`);
  }

  // Housesitter asked for the daemon back: `ouro up`, then say what happened.
  async function bringBack(st, m) {
    st.done = [...(st.done || []), m.id].slice(-SEEN_MAX);
    if (!ouro) { log(`ouro-up for ${m.id}: ouro is not on PATH`); await tell(`peer-watch on ${host}: can't run \`ouro up\` for your ${m.id}: ouro isn't on PATH here.`, m.id); return; }
    log(`ouro-up for ${m.id}: running ${ouro} up (${oneLine(m.text, 120)})`);
    const res = await exec(ouro, ['up'], { timeoutMs: 300000 });
    const back = await probe(socket);
    if (back) { st.daemon = 'up'; st.down_ticks = 0; delete st.down_since; delete st.wake_until; delete st.wake_fails; }
    log(`ouro-up for ${m.id}: exit ${res.code}; daemon ${back ? 'answering' : 'not answering'}`);
    await tell(`peer-watch on ${host}: ran \`ouro up\` for your ${m.id} at ${iso(clock())}: exit ${res.code}; ${agent}'s daemon is ${back ? 'answering again' : 'still not answering'}.`
      + (res.code !== 0 ? ` Output: ${oneLine(res.stderr || res.stdout, 300)}` : ''), m.id);
  }

  async function tell(text, re = null) {
    try { await p.send(text, { re, now: true }); } catch (e) { log(`tell Housesitter failed: ${oneLine(e.message, 300)}`); }
  }

  // The daemon's socket, every tick; Housesitter hears after two ticks without an answer, and again when it's back.
  async function health(st) {
    const alive = await probe(socket);
    if (alive) {
      if (st.daemon === 'down') { log(`${agent}'s daemon answers again`); await tell(`peer-watch on ${host}: ${agent}'s daemon answers again (down since ${st.down_since}).`); }
      st.daemon = 'up'; st.down_ticks = 0; delete st.down_since;
      return;
    }
    st.down_ticks = (st.down_ticks || 0) + 1;
    st.down_since = st.down_since || iso(clock());
    if (st.down_ticks >= 2 && st.daemon !== 'down') {
      st.daemon = 'down';
      log(`${agent}'s daemon isn't answering on ${socket} (since ${st.down_since}); telling Housesitter`);
      await tell(`peer-watch on ${host}: ${agent}'s Ouro daemon on this Mac isn't answering on ${socket} (since ${st.down_since}). If you want it back, peer_bring_back_ouroboros asks me to run \`ouro up\`.`);
    }
  }

  // `housesitter restart-copilot` keeps status.json. A restart that failed, or whose job stopped updating, is told once
  // to Housesitter (who can look at the Mac's screen) and to the agent (who can resume the sessions).
  async function restartCheck(st) {
    const s = readJson(path.join(restartDir, 'status.json'), null);
    if (!s || !s.started || st.restart_told === s.started) return;
    const stale = s.state === 'running' && clock() - Date.parse(s.updated) > RESTART_STALE_MS;
    if (s.state !== 'failed' && !stale) return;
    st.restart_told = s.started;
    const what = stale ? `stopped updating at step "${s.step}" (the job may have died)` : `failed at ${s.failed?.stage}: ${oneLine(s.failed?.why || '', 200)}`;
    const not = s.not_resumed?.length ? ` Sessions not resumed: ${s.not_resumed.join(', ')}.` : '';
    log(`the Copilot app restart from ${s.started} ${what}; telling Housesitter and ${agent}`);
    await tell(`peer-watch on ${host}: the Copilot app restart that started ${s.started} ${what}.${not} If the app is not on the Mac's screen, look with sitter_look and say so.`);
    if (!ouro) return;
    let own = true; // a config that cannot be read counts as such a Mac, as in copilot-app's appRestores
    try { own = keepOpen(); } catch { /* stays true */ }
    const res = await wake(WHY_RESTART, `The Copilot app restart that started ${s.started} on ${host} ${what}.${not} Read the report with: '${node}' '${bin}' restart-copilot --status. ${own ? 'This Mac keeps the app open and the app reopens its own sessions, so do not resume the others.' : 'Then check each session with app_sessions_list and send app_sessions_resume to any that is not running, at most 3 at a time.'}`);
    if (res.code !== 0) log(`wake about the restart failed: exit ${res.code}`);
  }

  function backoff(st, now, why) {
    st.wake_fails = (st.wake_fails || 0) + 1;
    st.wake_dead_since ||= iso(now);
    const wait = Math.min(900, every * 2 ** st.wake_fails);
    st.wake_until = now + wait * 1000;
    log(`wake failed: ${why}; retry in ${wait} s`);
  }

  async function tick() {
    fs.mkdirSync(dir, { recursive: true });
    const st = readJson(stateFile, {}) || {};
    await health(st);
    await read(st);
    await restartCheck(st).catch((e) => log(`restart check failed: ${oneLine(e.message, 300)}`));
    writeJson(stateFile, st);
    try {
      const f = await p.flush();
      if (f.sent?.length) log(`flushed ${f.sent.length} queued message${f.sent.length === 1 ? '' : 's'}: ${f.sent.join(', ')}`);
      else if (f.rate_limited) log(`GitHub asked us to wait: ${f.queued} queued until ${f.retry_at}`);
    } catch (e) {
      log(`flush failed: ${oneLine(e.message, 300)}`);
    }
  }

  return {
    tick,
    async run() {
      log(`watching for ${agent} every ${every} s (ouro: ${ouro || 'not found'})`);
      for (;;) {
        await tick().catch((e) => log(`tick failed: ${oneLine(e.message, 300)}`));
        await new Promise((r) => setTimeout(r, every * 1000));
      }
    },
  };
}
