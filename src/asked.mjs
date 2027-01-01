// What the owner asked this Mac's agent for, how far each thing is and who has the rest, read from ouro-v2's own records for
// the app's "What you asked for". The check-in sends it to the KVMs that say this Mac is signed in as their owner.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ouroDb, PAGE_PORT, printable } from './check-in.mjs';
import { cardSessions } from './card-sessions.mjs';
import { readJson } from './recovery.mjs';

const WATCHED_MS = 10 * 60000; // looks further apart than this can't say when a part was finished, only by when
export const STEP_MS = 40000; // an overloaded Mac can need 25 s for one step, and one that is cut off starts again from nothing
const LIVE = ['active', 'running', 'watching'];
const GUESTS = ['acquaintance', 'stranger'];
// The most a KVM takes, and one long ask must not cost the others. A cut through an emoji leaves half of it, which the app can't read.
const short = (words) => String(words ?? '').slice(0, 8000).toWellFormed();

/** Optional producer-recorded state, never worked out from a job or from missing ownership. Null says that none is recorded, which
 *  an older Housesitter can't say; a record that can't be read is left out, as if by one. */
function waitOf(wait) {
  if (wait == null) return null;
  if (typeof wait.state !== 'string' || !wait.state.trim() || wait.state.length > 64 || typeof wait.reason !== 'string' || !wait.reason.trim() || !(wait.since == null || Number.isSafeInteger(wait.since) && wait.since >= 0)) {
    return undefined;
  }
  const reason = short(wait.reason);
  return reason.trim() ? { state: wait.state.toWellFormed(), reason, since: wait.since ?? null } : undefined;
}

/** The one person whose asks these are, by ouro's own rule: the only family member with an account on this Mac. */
export function ownerOf(friends) {
  const owners = friends.filter((f) => f?.trustLevel === 'family' && f.kind === 'human' && f.externalIds?.some?.((e) => e.provider === 'local'));
  return owners.length === 1 ? owners[0].id : null;
}

/** The parts a job says it does: only a line of its own counts, as in ouro (`step_refs`). */
export const partsOf = (prompt) => [...new Set(String(prompt ?? '').split('\n').flatMap((l) => {
  const m = /^Promise-Step: (\S+)#(\d+)$/.exec(l.trim());
  return m ? [`${m[1]}#${Number(m[2])}`] : [];
}))];

/** Whether a job is still going to do its work, as ouro decides it (`live_on_board` and `assigned_steps`). While the agent is paused, only one already running is. */
export function live(task, monitor, { paused = false, now = Date.now() } = {}) {
  if (!task.enabled || !LIVE.includes(task.status) || GUESTS.includes(task.trust) || (!task.trust && task.id.startsWith('refusal-'))) return false;
  if (task.status === 'active' && task.next_run_ms == null) return false;
  if (paused && task.status !== 'running') return false;
  if (!monitor) return task.status !== 'watching' || /^(wake-)?handoff-/.test(task.id);
  if (monitor.done) return false;
  if (monitor.wake) return monitor.wake.reason !== 'expired';
  return !monitor.ended && monitor.wakes < monitor.max_wakes && !(now >= monitor.expires_at_ms);
}

/** Whether the agent is paused. A pause chosen while its database was stuck is saved beside it, and the later choice stands. */
export function isPaused(saved, beside) {
  const last = beside && !(saved?.at >= beside.at_ms) ? beside : saved;
  return !!last?.paused;
}

// Not spawnSync: while it held the thread, another KVM's answer could wait unread until its own time ran out.
const reads = (file, args, opts) => new Promise((resolve) => {
  execFile(file, args, opts, (error, stdout, stderr) => resolve({ status: error ? error.code ?? null : 0, error, stdout, stderr }));
});

/** Every record needed, in one read. Rejects when it can't be read: no list is not the same as an empty one. */
export async function records(agent, { home = os.homedir(), run = reads } = {}) {
  const sql = `select json_object('t', 'ask', 'b', json(body)) from obligations where json_valid(body) and json_extract(body, '$.status') = 'asked'
union all select json_object('t', 'task', 'b', json(s.body), 'm', json(a.body)) from scheduled_tasks s left join arc_records a on a.kind = 'job_monitors' and a.id = s.id where s.body like '%Promise-Step: %' and json_valid(s.body) and json_extract(s.body, '$.enabled') and json_extract(s.body, '$.status') in ('active', 'running', 'watching')
union all select json_object('t', 'other', 'id', id, 'b', json(body)) from arc_records where kind = 'copies_parts' and json_valid(body)
union all select json_object('t', 'leave', 'b', json(body)) from approvals where json_valid(body)
union all select json_object('t', 'machine', 'b', json(body)) from runtime_blobs where key = 'machine' and json_valid(body)
union all select json_object('t', 'pause', 'b', json_object('paused', value = 1, 'at', changed_at_ms)) from control_flags where name = 'paused';`;
  const r = await run('/usr/bin/sqlite3', ['-readonly', ouroDb(agent, home), sql], { encoding: 'utf8', timeout: STEP_MS, killSignal: 'SIGKILL', maxBuffer: 1 << 26 });
  if (r.error?.killed) throw new Error(`its records were not read within ${STEP_MS / 1000} seconds`);
  if (r.status !== 0) throw new Error(String(r.stderr || r.error?.message || 'sqlite3 gave no answer').trim());
  const rows = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const of = (t) => rows.filter((x) => x.t === t);
  const dir = path.join(home, 'AgentBundles', `${agent}.ouro`, 'friends');
  const friends = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readJson(path.join(dir, f))) : [];
  return { asks: of('ask').map((x) => x.b), tasks: of('task').map((x) => ({ ...x.b, monitor: x.m })), leave: of('leave').map((x) => x.b), others: of('other').map((x) => ({ ...x.b, id: x.id })), machine: of('machine')[0]?.b ?? null, paused: isPaused(of('pause')[0]?.b, readJson(path.join(path.dirname(ouroDb(agent, home)), 'pause.json'))), friends };
}

/** The status of the desk card that keeps an ask, from whichever of the agent's desks has the card, the latest word when more than one does. */
export function cardStatus(card, desks) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(card ?? '') || card.split('/').includes('..')) return null;
  const found = desks.flatMap((desk) => {
    let text;
    try { text = fs.readFileSync(path.join(desk, card, 'task.md'), 'utf8'); } catch { return []; }
    const said = (k) => new RegExp(`^${k}:\\s*['"]?([^'"\\n]+)`, 'm').exec(text.split(/^---$/m)[1] ?? '')?.[1].trim();
    return [{ status: said('status'), at: Date.parse(said('updated')) || 0 }];
  });
  return found.sort((a, b) => b.at - a.at)[0]?.status ?? null;
}

/** Adds that a job has `part`, to what `has` already says of it. */
function hold(has, part, now, next) {
  const before = has.get(part);
  has.set(part, { now: now || !!before?.now, next: [next, before?.next].filter(Boolean).sort((a, b) => a - b)[0] ?? null });
}

/** The parts that the agent's other machines last said they have, and how long ago each was heard. The agent keeps their word itself,
 *  so one outside Tailscale, which no KVM hears, is told of too. An ouro that keeps none leaves this empty. */
function othersOf(others, machine, now) {
  return others.filter((o) => o.id !== machine && Number.isFinite(o.heard_ms) && Array.isArray(o.parts)).map((o) => {
    const has = new Map();
    for (const p of o.parts) if (/^[^#]+#[1-9]\d*$/.test(p?.step)) hold(has, p.step, p.now === true, p.next_ms ?? null);
    const parts = [...has].map(([step, who]) => ({ ask: step.split('#')[0], part: Number(step.split('#')[1]), ...who }));
    return { id: o.id, name: printable(String(o.name ?? '').replace(/\.local$/i, ''), 64) || 'A Mac with no name', ago: Math.max(0, now - o.heard_ms), parts };
  });
}

/** What to tell the KVMs, and what to remember for the next look. A part's finish has no time of its own in the records, only
 *  the ask's last change. So `at` is that change for a part seen to finish between two close looks, and `by`, the latest it
 *  can have been, for any other. `working` says that a session has the card that keeps
 *  the ask: for `this` one, or for one of the `several` open ones that card keeps. Which part it is on, nobody says. */
export function asked({ asks, tasks, leave, others = [], machine, paused, friends }, { was = null, now = Date.now(), status = () => null, working = new Set() } = {}) {
  const owner = ownerOf(friends);
  if (!owner) return { report: null, memory: was };
  const close = !!was && now - was.looked < WATCHED_MS;
  const has = new Map();
  for (const t of tasks) {
    // Another machine's job is told as that one last said it, unless it runs here now because that one went quiet.
    if ((t.machine_id && machine && t.machine_id !== machine && t.status !== 'running') || !live(t, t.monitor, { paused, now })) continue;
    for (const part of partsOf(t.prompt)) {
      hold(has, part, t.status === 'running', t.status === 'active' && t.next_run_ms > now ? t.next_run_ms : null);
    }
  }
  const memory = { looked: now, asks: {} };
  const theirs = asks.filter((a) => a.origin?.friendId === owner && a.words && Array.isArray(a.steps));
  const isOpen = (a) => a.steps.some((s) => !s.done);
  const sessionOn = (a) => !working.has(a.keptBy) || !isOpen(a) ? {} : { working: theirs.some((b) => b !== a && b.keptBy === a.keptBy && isOpen(b)) ? 'several' : 'this' };
  const list = theirs.map((a) => {
    const changed = Date.parse(a.updatedAt) || null, known = was?.asks?.[a.id], done = {};
    const parts = a.steps.map((s, i) => {
      const text = short(s.step) || 'A part with no words';
      if (!s.done) {
        const wait = waitOf(s.wait);
        return { text, done: false, ...(has.has(`${a.id}#${i + 1}`) ? { who: has.get(`${a.id}#${i + 1}`) } : {}), ...(wait === undefined ? {} : { wait }) };
      }
      done[text] = known?.[text] ?? (known && close ? { at: changed } : { by: changed });
      return { text, done: true, ...done[text] };
    });
    memory.asks[a.id] = done;
    return { id: a.id, words: short(a.words), asked: Date.parse(a.createdAt) || null, changed, waits: status(a.keptBy) === 'collaborating', ...sessionOn(a), parts };
  });
  const waiting = leave.filter((l) => (l.stage ?? 'pending') === 'pending' && l.expires_at_ms > now).map((l) => ({ id: l.id, tool: l.tool_call?.name ?? null, until: l.expires_at_ms }));
  return { report: { asks: list, leave: waiting, machine, others: othersOf(others, machine, now) }, memory };
}

/** Reads it all and remembers what it saw in `file`. Null without an owner or if the KVM withdrew permission. */
export async function askedOf(agent, file, { home = os.homedir(), run, now = Date.now(), allowed = () => true } = {}) {
  const bundle = path.join(home, 'AgentBundles', `${agent}.ouro`);
  const kept = Object.values(readJson(path.join(bundle, 'agent.json'))?.desks ?? {}).filter((d) => typeof d === 'string').map((d) => d.replace(/^~(?=\/|$)/, home));
  if (!allowed()) return null;
  const desks = [path.join(bundle, 'desk'), ...kept];
  const sessions = cardSessions(desks, file.replace(/(\.json)?$/, '-sessions.json'), { now }).catch((e) => {
    console.error(`Could not tell which cards have a session: ${e.message}`); // the list is worth more than this
    return new Set();
  });
  const [read, working] = await Promise.all([records(agent, { home, run }), sessions]);
  const { report, memory } = asked(read, { was: readJson(file), now, status: (card) => cardStatus(card, desks), working });
  if (memory) fs.writeFileSync(file, JSON.stringify(memory), { mode: 0o600 });
  return report;
}

/** Gives it to each KVM that said in its answer to the check-in that this Mac is signed in as its owner. No other gets a word of it. */
export async function tellAsked(answers, report, { fetchFn = fetch, allowed = () => true } = {}) {
  const ready = answers.filter((a) => a.ok && a.asked === true);
  if (!ready.length) return [];
  const body = JSON.stringify(report);
  if (!allowed()) return [];
  return Promise.all(ready.map(async ({ kvm }) => {
    try {
      const r = await fetchFn(`https://${kvm}:${PAGE_PORT}/api/asked`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(STEP_MS) });
      return r.ok ? { kvm, ok: true } : { kvm, ok: false, why: (await r.json().catch(() => ({}))).error || `HTTP ${r.status}` };
    } catch (e) { return { kvm, ok: false, why: e.cause?.code || e.message }; }
  }));
}

const missed = (e) => console.error(`what the owner asked for was not sent, so the app says since when: ${e.message}`);

/** One read per pass, only after the first KVM admits it. A later full check-in can admit an older KVM.
 *  Each call returns a row for every KVM it tried: { kvm, ok }. One that may not have the list has none. */
export function shareAsked(tell, agent, dir) {
  const sent = new Set();
  let report, reading;
  const read = async (allowed) => {
    while (reading && !report) await reading; // a KVM that refuses during its read leaves none, and the next one reads its own
    if (report) return report;
    reading = askedOf(tell, path.join(dir, 'check-in-asked.json'), { allowed });
    try { return report = await reading; } finally { reading = null; }
  };
  return async (answers, net, allowed = () => true) => {
    let ready = answers.filter((a) => a.ok && a.asked === true && !sent.has(a.kvm));
    if (!ready.length || !allowed()) return [];
    try {
      if (!await read(allowed) || !allowed()) return [];
      ready = ready.filter((a) => !sent.has(a.kvm)); // its other check-in may have sent it during the read
      for (const a of ready) sent.add(a.kvm);
      const told = await tellAsked(ready, { ...report, agent }, { fetchFn: net.fetchFn, allowed });
      for (const t of told) {
        if (!t.ok) {
          sent.delete(t.kvm);
          console.error(`${t.kvm} did not take what the owner asked for: ${t.why}`);
        }
      }
      return told;
    } catch (e) { missed(e); return ready.map(({ kvm }) => ({ kvm, ok: false })); }
  };
}

/** launchd starts no second check-in while this one is busy. Even synchronous Mac probes must leave the list a turn. */
export function keepAsked({ name, kind, tell, agent }, dir) {
  try {
    const worker = new Worker(new URL('./asked-worker.mjs', import.meta.url), { workerData: { fleet: { name, kind, tell, agent }, dir } });
    const ended = new Promise((resolve) => worker.once('exit', resolve));
    worker.on('error', missed);
    return {
      answer(kvm, asked, started, net) {
        worker.postMessage({ kvm, asked, at: asked ? started : process.hrtime.bigint(), via: net.via, tun: net.status?.TUN ?? net.tun });
      },
      stop() { worker.postMessage(null); return ended; },
    };
  } catch (e) { missed(e); return null; }
}
