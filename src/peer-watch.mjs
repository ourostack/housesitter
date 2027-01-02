// `housesitter peer watch`: the Mac's counterpart of plugins/housesitter/watch.py. Each tick it peeks at
// Housesitter's gist (a conditional GET, cheap when nothing changed) and wakes the agent on the Mac with
// a keyed turn on ouro-v2 or `ouro msg --to <agent>` on v1; then it flushes the agent's queued sends if they're due. It marks
// nothing read (the agent does that with `peer inbox`). On v2 it also returns the keyed turn's final answer through
// the same durable peer outbox, without asking the turn to run the Housesitter CLI.
//
// It also keeps an eye on the agent's daemon for Housesitter: when the daemon's socket stops answering for two ticks it
// tells Housesitter (and again when it answers), and a message from Housesitter with "do": "ouro-up" (its
// peer_bring_back_ouroboros tool) makes it run `ouro up` and report the result back. That is the one action it takes.
//
// State, beside the peer log: peer-watch.json {etag, woken[], waking[], unconfirmed[], read_until, daemon, down_ticks,
// down_since, done[], replies{}}; peer-watch.log, one line per action.

import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { hasIt, ouroDb, turnEnding } from './check-in.mjs';
import { loadConfig } from './config.mjs';
import { DRILL_NOTE, drillLabel, KEEP_MS, SEEN_MAX } from './peer.mjs';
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
const wakeKey = (ids) => `housesitter-peer:${createHash('sha256').update(JSON.stringify(ids)).digest('hex')}`;
const silent = (text) => !text || /^NO_REPLY$/i.test(text);
// Ouro's prompts to go on after an output limit or an interruption; only the first follows a piece of the answer.
const CONTINUE = /^\[harness: cut off\] Your reply was cut off/m;
const CUT_OFF = /^\[(?:harness: cut off\] Your (?:reply was cut off|last step used)|You were cut off before you finished\.)/m;
const sessionOf = (key) => `peer-${key.slice('housesitter-peer:'.length)}`;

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
  execFile(file, argv, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => res({
    code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || err?.message || ''),
    uncertain: Boolean(err?.killed || err?.signal || err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'),
  }));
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

export const localV2 = (agent, home) => fs.existsSync(ouroDb(agent, home)) || fs.existsSync(path.join(home, 'AgentBundles', `${agent}.ouro`, 'state', 'daemon.json'))
  || fs.existsSync(path.join(home, 'Library', 'LaunchAgents', `bot.ouro.v2.${agent}.plist`));

export function peerWatch({ p, dir, agent = 'ouroboros', ouro, bin, node = stableNode(process.execPath), every = 30, exec = runFile, turn = startTurn, keepOpen = () => loadConfig().keep_app_open === true, clock = Date.now, bootedAt = () => Date.now() - os.uptime() * 1000, print = () => {},
  home = os.homedir(), has = (key) => hasIt(agent, key, { home }), ending = (key, session) => turnEnding(agent, key, session, { home }),
  socket = '/tmp/ouroboros-daemon.sock', probe = socketAnswers, host = os.hostname().replace(/\.local$/, ''),
  restartDir = path.join(home, 'Library', 'Caches', 'housesitter', 'restart-copilot') }) {
  const stateFile = path.join(dir, 'peer-watch.json');
  const logFile = path.join(dir, 'peer-watch.log');
  const replyDir = path.join(dir, 'peer-replies');
  const replyPath = (key, attempt) => path.join(replyDir, `${key.slice('housesitter-peer:'.length)}.${attempt}.json`);
  const log = (line) => {
    const l = `${iso(clock())} ${line}`;
    fs.mkdirSync(dir, { recursive: true });
    try { if (fs.statSync(logFile).size > LOG_MAX) fs.renameSync(logFile, `${logFile}.1`); } catch { /* no log yet */ }
    fs.appendFileSync(logFile, `${l}\n`);
    print(l);
  };

  const msg = (why, text) => exec(ouro, ['msg', '--to', agent, '--why', why, text]);
  // Current `ouro msg` starts an unkeyed turn itself. Recognise a local v2 bundle before sending anything.

  const wakeText = (fresh, deadSince, reply) => {
    const n = fresh.length, told = fresh.slice(-WAKE_SHOWN), left = n - told.length;
    const guidance = reply === undefined
      ? `To answer: '${node}' '${bin}' peer send <text> --why "who asked for this reply and what they asked"`
      : reply
        ? 'Write your reply to Housesitter as your final answer; it will be sent on the peer link. Put all answers in that one reply. Do not send it separately. For a notice or acknowledgement that needs no answer, finish with NO_REPLY.'
        : 'There is no peer reply to send from this turn.';
    // The messages themselves go in the wake: an agent's sandbox may not let it run this program to read them.
    return `${n} new message${n === 1 ? '' : 's'} from Housesitter on the peer link:\n\n`
      + told.map((m) => `[${m.at}, id ${m.id}] ${cut(m.text)}`).join('\n\n')
      + `\n\n${left ? `${left} older not shown; they are still in peer inbox. ` : ''}${guidance}`
      + ' If a message says tell-ari:, relay it to Ari on Teams.'
      + (deadSince ? ` These wakes had been failing since ${deadSince}, so some of the messages are old and may no longer matter: sort through them in your own time.` : '')
      + drillWake(fresh);
  };
  // A drill on this Mac (drill.json) or a message sent during one on the Comet: say so in the wake.
  const drillOf = (fresh) => drillLabel(dir, clock()) || fresh.map((m) => /^\[planned drill: ([^\]]+)\]/.exec(m.text || '')?.[1]).find(Boolean);
  const drillWake = (fresh) => {
    const label = drillOf(fresh);
    return label ? ` ${DRILL_NOTE(label)}` : '';
  };

  function forget(st, batch) {
    st.waking = st.waking.filter((b) => b !== batch);
  }

  function woke(st, batch) {
    const ids = batch.offered ?? batch.ids;
    st.woken = [...(st.woken || []), ...ids].slice(-SEEN_MAX);
    forget(st, batch);
    log(`woke ${agent} for ${ids.join(', ')}`);
  }

  function unconfirmed(st, batch) {
    const ids = batch.offered ?? batch.ids;
    st.unconfirmed = [...(st.unconfirmed || []), ...ids].slice(-SEEN_MAX);
    forget(st, batch);
    log(`wake unconfirmed for ${ids.join(', ')}: ouro msg was interrupted; not resending without a key. Check housesitter peer inbox --peek`);
  }

  async function relay(st, batch, messages) {
    const deadSince = clock() - Date.parse(batch.dead_since) >= WAKE_STALE_MS && batch.dead_since;
    // Keep the original IDs for the key, but don't acknowledge an ID omitted from a retry.
    if (messages.length !== batch.ids.length) batch.offered = messages.map((m) => m.id);
    else delete batch.offered;
    if (!batch.session && !localV2(agent, home)) {
      if (!ouro) { backoff(batch, 'ouro is not on PATH (use --ouro <path>)'); return; }
      batch.sending = true;
      writeJson(stateFile, st);
      const r = await msg(WHY_RELAY, wakeText(messages, deadSince));
      delete batch.sending;
      if (r.uncertain) { unconfirmed(st, batch); return; }
      if (!ON_V2(r)) {
        if (r.code === 0) woke(st, batch);
        else backoff(batch, `exit ${r.code}: ${oneLine(r.stderr || r.stdout, 300)}`);
        return;
      }
    }
    const inboundKey = wakeKey(batch.ids);
    // Keep an automatically relayed answer in its own conversation. Ouro can join waiting requests in
    // the same session after a restart; an ordinary CLI turn must not become part of a peer reply.
    let taken = false;
    const accepted = () => taken ||= has(inboundKey);
    if (accepted()) { woke(st, batch); return; }
    batch.session = sessionOf(inboundKey);
    const re = messages.slice(-WAKE_SHOWN).findLast((m) => m.do !== 'ouro-up')?.id ?? null;
    let replyFile;
    if (re) {
      fs.mkdirSync(replyDir, { recursive: true, mode: 0o700 });
      st.replies ??= {};
      const pending = st.replies[inboundKey] ??= { since: clock(), attempts: [] };
      replyFile = replyPath(inboundKey, pending.attempts.push({ re, drill: drillOf(messages) }));
    }
    writeJson(stateFile, st);
    const text = wakeText(messages, deadSince, re);
    const r = await turn({ agent, home, session: batch.session, text, state: dir, notice: null, why: WHY_RELAY, inboundKey, accepted, replyFile });
    if (accepted()) woke(st, batch);
    else backoff(batch, r.code && !r.timedOut ? `exit ${r.code}: ${oneLine(r.stderr || r.stdout, 300)}` : 'no receipt from ouro-v2');
  }

  function turnResult(file, re) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) {
      if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) log(`could not read peer turn result for ${re} (${e.code || 'read failed'})`);
      return null; // absent or still being written by the detached run-turn client
    }
  }

  // The answer Ouro saved, secrets hidden, for a turn whose run-turn client ended before it did. Ouro shows 2,000 characters
  // of each message, and saves an answer that hit the output limit in pieces with its own prompts between them.
  async function savedAnswer(session) {
    const r = await exec(path.join(home, '.local', 'bin', 'ouro-v2'), ['sessions', '--bundle', path.join(home, 'AgentBundles', `${agent}.ouro`), '--show', session, '--limit', '40', '--json']);
    let all;
    try { all = JSON.parse(r.stdout).data.messages; } catch { /* checked below */ }
    const last = all?.at?.(-1);
    if (r.code !== 0 || last?.role !== 'assistant' || typeof last.text !== 'string') { log(`could not read the saved answer in ${session}: exit ${r.code}`); return null; }
    const pieces = [last];
    let i = all.length - 2;
    for (; i >= 0 && all[i].role === 'user' && CUT_OFF.test(all[i].text); i--) {
      if (CONTINUE.test(all[i].text) && all[i - 1]?.role === 'assistant') pieces.unshift(all[--i]);
    }
    if (pieces.length > 1 && last.text === 'NO_REPLY') pieces.pop(); // how Ouro saves a last piece that added nothing
    else if (pieces.length === 1 && /^NO_REPLY(?!\w)/i.test(last.text.trim())) return 'NO_REPLY';
    const cut = pieces.some((m) => m.clipped) || (i < 0 && all[0].index > 0);
    return pieces.map((m) => m.text).join('').trim() + (cut ? `\n\n(Parts of this answer are cut; the whole of it is in ${agent}'s session ${session}.)` : '');
  }

  // {text, re, drill} once the turn has answered, {over} when it never will, else null.
  async function answerOf(key, pending, results) {
    if (!has(key)) return null;
    const i = results.findIndex((r) => r?.ax === 'outcome/1' && r.state === 'done'
      && r.data?.status === 'completed' && !r.data.approval && typeof r.data.text === 'string');
    if (i !== -1) return { ...pending.attempts[i], text: results[i].data.text };
    const last = pending.attempts.at(-1), end = ending(key, sessionOf(key));
    if (end === 'rested') return { ...last, text: 'NO_REPLY' };
    if (end === 'answered') {
      if (!pending.ended) { pending.ended = true; return null; } // a client still there writes the whole answer about now
      const text = await savedAnswer(sessionOf(key));
      return text === null ? null : { ...last, text };
    }
    if (['refused', 'abandoned', 'stopped'].includes(end)) return { over: `peer turn for ${last.re} was ${end}` };
    if (end === 'approval' && !pending.told) {
      pending.told = true;
      log(`peer turn for ${last.re} waits for an approval; its answer goes out after that. See ouro-v2 approvals --agent ${agent}`);
    }
    return null;
  }

  async function returnReplies(st) {
    for (const [key, pending] of Object.entries(st.replies || {})) {
      const files = pending.attempts.map((_, i) => replyPath(key, i + 1));
      if (!pending.delivery) {
        const answer = await answerOf(key, pending, files.map((file, i) => turnResult(file, pending.attempts[i].re)));
        const last = pending.attempts.at(-1).re;
        if (answer?.over) log(`${answer.over}; check ouro-v2 sessions --agent ${agent}`);
        else if (answer && silent(answer.text.trim())) log(`no peer reply needed for ${answer.re}`);
        else if (answer) {
          // Save the message and its whole gist file identity before sending. If the watcher dies after a write, a retry
          // still sends that same file, and flush() handles any retry already in the outbox.
          pending.delivery = { at: clock(), id: randomUUID().slice(0, 8), re: answer.re, text: answer.text.trim(), drill: drillOf([]) || answer.drill || null };
          writeJson(stateFile, st);
        } else if (clock() - pending.since < KEEP_MS) continue;
        else log(`no completed peer reply for ${last}; check ouro-v2 sessions --agent ${agent}`);
      }
      if (pending.delivery) {
        const { text, re, ...delivery } = pending.delivery;
        const r = await p.send(text, { re, delivery });
        log(`peer reply for ${re}: ${r.status}${r.error ? '; check housesitter peer flush <mac> --why "retry the queued reply"' : ''}`);
      }
      delete st.replies[key];
      writeJson(stateFile, st);
      for (const file of files) fs.rmSync(file, { force: true });
    }
  }

  async function read(st) {
    const now = clock();
    st.waking ??= [];
    for (const batch of st.waking) {
      if (batch.sending) unconfirmed(st, batch);
      else if (batch.session && has(wakeKey(batch.ids))) woke(st, batch);
    }
    if (now < (st.read_until || 0)) return;
    let r;
    try {
      r = await p.peek(st.waking.length ? null : st.etag || null);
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
    // A later arrival gets its own wake even if a previous receipt is still missing.
    const known = new Set([...(st.woken || []), ...(st.unconfirmed || []), ...st.waking.flatMap((b) => b.ids)]);
    const fresh = r.messages.filter((m) => !known.has(m.id));
    if (fresh.length) st.waking.push({ ids: fresh.map((m) => m.id), fails: st.wake_fails, until: st.wake_until, dead_since: st.wake_dead_since });
    delete st.wake_fails; delete st.wake_until; delete st.wake_dead_since; // previous watch versions backed off the whole inbox
    if (!st.waking.length) log(`tick: ${r.messages.length} unread, none new`);
    const results = await Promise.allSettled(st.waking.map(async (batch) => {
      const messages = r.messages.filter((m) => batch.ids.includes(m.id));
      if (!messages.length) { forget(st, batch); log(`no longer waking ${agent} for ${batch.ids.join(', ')}: read, or gone from the gist`); }
      else if (now >= (batch.until || 0)) await relay(st, batch, messages);
    }));
    // Don't release the tick claim on the first error while a different wake is still handing over.
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) { writeJson(stateFile, st); throw failed.reason; }
    if (!st.waking.length) st.etag = r.etag;
  }

  // Housesitter asked for the daemon back: `ouro up`, then say what happened.
  async function bringBack(st, m) {
    st.done = [...(st.done || []), m.id].slice(-SEEN_MAX);
    if (!ouro) { log(`ouro-up for ${m.id}: ouro is not on PATH`); await tell(`peer-watch on ${host}: can't run \`ouro up\` for your ${m.id}: ouro isn't on PATH here.`, m.id); return; }
    log(`ouro-up for ${m.id}: running ${ouro} up (${oneLine(m.text, 120)})`);
    const res = await exec(ouro, ['up'], { timeoutMs: 300000 });
    const back = await probe(socket);
    if (back) {
      st.daemon = 'up'; st.down_ticks = 0; delete st.down_since; delete st.wake_until; delete st.wake_fails;
      for (const batch of st.waking) { delete batch.until; delete batch.fails; }
    }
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
    // The restart that a hold waits for ends it before it can say so.
    const asPlanned = s.held_since && Date.parse(s.updated) < bootedAt();
    const stale = s.state === 'running' && !asPlanned && clock() - Date.parse(s.updated) > RESTART_STALE_MS;
    if (s.state !== 'failed' && !stale) return;
    st.restart_told = s.started;
    const what = stale ? `stopped updating at step "${s.step}" (the job may have died)` : `failed at ${s.failed?.stage}: ${oneLine(s.failed?.why || '', 200)}`;
    const not = s.not_resumed?.length ? ` Sessions not resumed: ${s.not_resumed.join(', ')}.` : '';
    log(`the Copilot app restart from ${s.started} ${what}; telling Housesitter and ${agent}`);
    await tell(`peer-watch on ${host}: the Copilot app restart that started ${s.started} ${what}.${not} If the app is not on the Mac's screen, look with sitter_look and say so.`);
    if (!ouro) return;
    let own = true; // a config that cannot be read counts as such a Mac, as in copilot-app's appRestores
    try { own = keepOpen(); } catch { /* stays true */ }
    const text = `The Copilot app restart that started ${s.started} on ${host} ${what}.${not} Read the report with: '${node}' '${bin}' restart-copilot --status. ${own ? 'This Mac keeps the app open and the app reopens its own sessions, so do not resume the others.' : 'Then check each session with app_sessions_list and send app_sessions_resume to any that is not running, at most 3 at a time.'}`;
    let res = await msg(WHY_RESTART, text);
    if (ON_V2(res)) res = await turn({ agent, home, text, state: dir, notice: null });
    if (res.code !== 0) log(`wake about the restart failed: exit ${res.code}`);
  }

  function backoff(batch, why) {
    batch.fails = (batch.fails || 0) + 1;
    batch.dead_since ||= iso(clock());
    const wait = Math.min(900, every * 2 ** batch.fails);
    batch.until = clock() + wait * 1000;
    log(`wake ${batch.session ? 'unconfirmed' : 'failed'}: ${why}; retry in ${wait} s`);
  }

  // A state file that can't be read (cut short by a power cut, say) can cost one more wake for each message still unread.
  // Stopping here instead would end every later wake, and the reports about the daemon too.
  function savedState() {
    if (!fs.existsSync(stateFile)) return {};
    try {
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (st && typeof st === 'object') return st;
    } catch { /* set aside below */ }
    fs.renameSync(stateFile, `${stateFile}.unreadable`);
    log(`could not read ${path.basename(stateFile)}: kept as ${path.basename(stateFile)}.unreadable, starting afresh`);
    return {};
  }

  async function check() {
    const st = savedState();
    await health(st);
    await read(st);
    await returnReplies(st);
    const restartTold = st.restart_told;
    writeJson(stateFile, st);
    await restartCheck(st).catch((e) => log(`restart check failed: ${oneLine(e.message, 300)}`));
    if (restartTold !== st.restart_told) writeJson(stateFile, st);
    try {
      const f = await p.flush();
      if (f.sent?.length) log(`flushed ${f.sent.length} queued message${f.sent.length === 1 ? '' : 's'}: ${f.sent.join(', ')}`);
      else if (f.rate_limited) log(`GitHub asked us to wait: ${f.queued} queued until ${f.retry_at}`);
    } catch (e) {
      log(`flush failed: ${oneLine(e.message, 300)}`);
    }
  }

  // A --once and the LaunchAgent could otherwise form two overlapping batches with different keys.
  // Publish our claim before looking for others. Two simultaneous contenders may both defer, never both send.
  async function tick() {
    fs.mkdirSync(dir, { recursive: true });
    const mine = `peer-watch.${process.pid}.${randomUUID()}.lock`;
    fs.writeFileSync(path.join(dir, mine), '', { flag: 'wx' });
    try {
      for (const file of fs.readdirSync(dir)) {
        const match = /^peer-watch\.([1-9]\d*)\.[0-9a-f-]{36}\.lock$/.exec(file);
        if (!match || file === mine) continue;
        const claim = path.join(dir, file);
        const stat = fs.statSync(claim, { throwIfNoEntry: false });
        if (!stat) continue;
        // A PID may have been reused since the watch died.
        const owner = spawnSync('/bin/ps', ['-p', match[1], '-o', 'lstart='], { encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 5000 });
        if (owner.error) throw owner.error;
        if (owner.status === 1 || Date.parse(owner.stdout.trim()) > stat.mtimeMs) {
          fs.rmSync(claim, { force: true });
          continue;
        }
        log('tick: another peer watch is checking the inbox');
        return;
      }
      await check();
    } finally {
      fs.unlinkSync(path.join(dir, mine));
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
