// The agent's reply to a message the owner sent it from the app (`handOver` in check-in.mjs): runs the turn, and puts what the
// agent wrote in the app. Housesitter posts it, because the shell of a turn that a program starts has no network
// (ouro-v2, tried 2026-12-27). A turn takes minutes and a check-in has seconds, so this runs on its own:
// node app-reply.mjs <folder> <id>. Each message has a note in the folder until its reply is in the app, so a Mac that restarts
// loses none: the next check-in finds the note and starts this again.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { answer, hasIt, tailnet } from './check-in.mjs';
import { readJson, realTell, startTurn } from './recovery.mjs';

export const PROGRAM = fileURLToPath(import.meta.url);
const DAY = 86400000, GIVE_UP = 10 * 60000, LONGEST = 8000; // LONGEST is the page's own limit
const noteFile = (dir, id) => path.join(dir, `${id}.json`);
const hash = (text) => createHash('sha256').update(text).digest('hex');

export function keep(dir, id, note) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = noteFile(dir, id);
  fs.writeFileSync(`${f}.${process.pid}`, JSON.stringify(note), { mode: 0o600 });
  fs.renameSync(`${f}.${process.pid}`, f);
}

/** How the turn ended; only `why` when ouro-v2 could not say, and null while it waits on a person. A key ouro-v2 has seen never runs the model again. */
function turn(id, { agent, session, letter }, home) {
  return new Promise((res) => {
    let said = '';
    const child = spawn(path.join(home, '.local', 'bin', 'ouro-v2'), ['run-turn', '--bundle', path.join(home, 'AgentBundles', `${agent}.ouro`), '--session', session, '--inbound-key', id, '--message', letter, '--json'], { cwd: home, stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.on('data', (d) => { said += d; });
    child.on('error', (e) => res({ why: e.message }));
    child.on('close', () => {
      let r;
      try { r = JSON.parse(said); } catch { return res({ why: 'ouro-v2 gave no result' }); }
      if (r.data?.status === 'awaiting_approval' || r.data?.status === 'in_progress') return res(null);
      const why = r.error?.problem;
      if (!r.data?.status) return res({ why });
      res({ at: Date.now(), status: r.data.status, text: String(r.data.text ?? '').trim(), steps: r.data.steps ?? 0, rest: !!r.data.rest, delivered: !!r.data.delivered?.length, why });
    });
  });
}

/** Why there is nothing to post, or null when the text is the agent's own reply. */
const nothing = (end) => end.status === 'duplicate' ? 'this Mac went down before Housesitter had your reply. Your words are in your conversation housesitter-app'
  : end.status !== 'completed' ? `the turn did not finish: ${end.why || end.status}`
    : end.rest || !end.text ? 'you ended the turn without a reply'
      : end.text.length > LONGEST ? `it has ${end.text.length} characters, and the app takes ${LONGEST}` : null;

/** Runs the turn of one message if it hasn't ended, and posts its reply once. Returns what became of it. */
export async function reply(dir, id, { home = os.homedir(), ask = turn, has = (agent) => hasIt(agent, id, { home }), post = async (...a) => answer(...a, tailnet()), tell = (agent, ...a) => realTell({ state: path.dirname(dir), home, agent, notice: null })(...a), now = Date.now } = {}) {
  const note = readJson(noteFile(dir, id));
  if (!note || note.done) return 'done';
  if (!note.end) {
    const end = await ask(id, note, home);
    if (!end || !has(note.agent)) return 'not yet'; // one it never took is still the KVM's to give
    if (!end.status) { // its daemon may only be starting, as after a restart
      note.since ??= now();
      if (now() - note.since < GIVE_UP) { keep(dir, id, note); return 'not yet'; }
      Object.assign(end, { at: now(), status: 'failed', text: '', steps: 0 });
    }
    note.end = end;
    keep(dir, id, note); // before the post, so a restart in between costs nobody the reply
  }
  const { end, kvm, agent, by, at } = note, said = hash(end.text);
  const done = (how) => { keep(dir, id, { done: how, kvm, at, end: { at: end.at, steps: end.steps }, said }); return how; }; // the words go once they are in the app
  // One turn can answer two messages sent close together, and ouro-v2 then gives each the same reply. The one whose turn ran posts it.
  if (end.status === 'completed' && !end.steps) {
    const near = others(dir, id).filter((o) => o.kvm === kvm && !(o.end?.at < at) && (o.end?.steps || o.at < at));
    if (near.some((o) => o.end && (o.said ?? hash(o.end.text)) === said)) return done('answered with another');
    if (near.some((o) => !o.end && now() - o.at < GIVE_UP)) return 'not yet';
  }
  let why = nothing(end);
  if (why && end.delivered) return done('sent another way');
  if (!why) {
    try { await post(kvm, id, end.text); return done('posted'); } catch (e) {
      if (!e.refused && now() - end.at < GIVE_UP) return 'not yet';
      why = `the KVM at ${kvm} did not take it: ${e.message}`;
    }
  }
  const told = await tell(agent, `${by} sent you a message from the Housesitter app, and your reply is not in the app: ${why}. ${by} sees only that you have the message. Reach ${by} the way you usually do.\n\n--- the message ---\n${note.text}\n--- your reply ---\n${end.status === 'completed' && end.text ? end.text : '(none)'}\n--- end ---`, { logged: `the reply to the owner's message ${id} is not in the app` });
  return told.ok ? done('told') : 'not yet';
}

/** `handOver`'s `give`: keeps the note, then starts the program and says when ouro-v2 has the message. */
export const giver = (dir, { agent, session = 'housesitter-app', waitMs = 20000, node = [process.execPath, PROGRAM] }) => ({ id, accepted, ...m }) => {
  keep(dir, id, { ...m, agent, session, at: Date.now() });
  return startTurn({ program: [...node, dir, id], accepted, state: path.dirname(dir), waitMs });
};

const others = (dir, id) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((f) => f.endsWith('.json') && f !== `${id}.json`).map((f) => ({ id: f.slice(0, -5), ...readJson(path.join(dir, f)) }));
const running = (id) => spawnSync('/usr/bin/pgrep', ['-f', `app-reply.mjs .*${id}`]).status === 0;
/** A program of its own, which no launchd job ends with itself. */
export const start = (dir, id) => { const fd = fs.openSync(path.join(path.dirname(dir), 'told-replies.log'), 'a'); spawn(process.execPath, [PROGRAM, dir, id], { detached: true, stdio: ['ignore', fd, fd] }).unref(); fs.closeSync(fd); };

/** At each check-in: goes on with every message its agent has whose reply is not in the app yet. */
export function goOn(dir, { has, going = running, begin = start, now = Date.now() }) {
  for (const o of others(dir)) {
    const taken = !o.done && has(o.id);
    if (taken && !going(o.id)) begin(dir, o.id);
    else if (!taken && !(now - o.at < DAY)) fs.rmSync(noteFile(dir, o.id), { force: true });
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === PROGRAM) {
  const [dir, id] = process.argv.slice(2);
  const how = await reply(dir, id);
  console.log(`${new Date().toISOString()} the owner's message ${id}: ${how}`);
  if (how === 'not yet') process.exitCode = 1;
}
