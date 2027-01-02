// What the owner asked this Mac's agent for, how far each thing is and who has the rest, read from the cards on the agent's desks
// for the app's "What you asked for", with the approvals it waits for from ouro-v2's own records. The check-in sends it
// to the KVMs that say this Mac is signed in as their owner.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ouroDb, PAGE_PORT, printable } from './check-in.mjs';
import { asksOn, liveCards } from './card-asks.mjs';
import { cardSessions } from './card-sessions.mjs';
import { boxesOn } from './issue-claims.mjs';
import { readJson } from './recovery.mjs';

const WATCHED_MS = 10 * 60000; // looks further apart than this can't say when a part was finished, only by when
export const STEP_MS = 40000; // an overloaded Mac can need 25 s for one step, and one that is cut off starts again from nothing
const GUESTS = ['acquaintance', 'stranger'];
// The most a KVM takes, and one long ask must not cost the others. A cut through an emoji leaves half of it, which the app can't read.
const short = (words) => String(words ?? '').slice(0, 8000).toWellFormed();

/** The one person whose asks these are, by ouro's own rule: the only family member with an account on this Mac. */
export function ownerOf(friends) {
  const owners = friends.filter((f) => f?.trustLevel === 'family' && f.kind === 'human' && f.externalIds?.some?.((e) => e.provider === 'local'));
  return owners.length === 1 ? owners[0] : null;
}

/** The names a card can give the owner: all of it, or the first one, unless someone else the agent takes asks from has it too. */
export function namesOf(owner, friends) {
  const name = (f) => String(f?.name ?? '').trim().toLowerCase(), first = (f) => name(f).split(/\s+/)[0];
  const others = friends.filter((f) => f?.kind === 'human' && f.id !== owner.id && !GUESTS.includes(f.trustLevel)), full = name(owner);
  return new Set([full, ...(others.some((f) => first(f) === first(owner)) ? [] : [first(owner)])].filter((n) => n && !others.some((f) => name(f) === n)));
}

/** A machine as Desk's session records name it. The network it is on can add to that name, and the KVM compares it without spaces. */
const hostOf = (host) => printable(String(host ?? '').replace(/\..*$/, ''), 64);
const machineOf = (host) => hostOf(host).toLowerCase().replace(/ +/g, '-');

// Not spawnSync: while it held the thread, another KVM's answer could wait unread until its own time ran out.
const reads = (file, args, opts) => new Promise((resolve) => {
  execFile(file, args, opts, (error, stdout, stderr) => resolve({ status: error ? error.code ?? null : 0, error, stdout, stderr }));
});

/** The approvals the agent waits for, in one read, and its friends. Rejects when they can't be read: no list is not the same as an empty one. */
export async function records(agent, { home = os.homedir(), run = reads } = {}) {
  const sql = `select json(body) from approvals where json_valid(body);`;
  const r = await run('/usr/bin/sqlite3', ['-readonly', ouroDb(agent, home), sql], { encoding: 'utf8', timeout: STEP_MS, killSignal: 'SIGKILL', maxBuffer: 1 << 26 });
  if (r.error?.killed) throw new Error(`its records were not read within ${STEP_MS / 1000} seconds`);
  if (r.status !== 0) throw new Error(String(r.stderr || r.error?.message || 'sqlite3 gave no answer').trim());
  const leave = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const dir = path.join(home, 'AgentBundles', `${agent}.ouro`, 'friends');
  const friends = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readJson(path.join(dir, f))) : [];
  return { leave, friends };
}

/** What to tell the KVMs, and what to remember for the next look. A part's finish has no time of its own on a card, only
 *  the card's last change. So `at` is that change for a part seen to finish between two close looks, and `by`, the latest it
 *  can have been, for any other. `working` says that a session has the card that keeps the ask: for `this` one, or for one of
 *  the `several` open ones that card keeps. Which part it is on, Desk doesn't say. So a part is said to be held only when it is the
 *  one open part of its card, or when its step is done in an issue that somebody has. It is held by the machine of that session or
 *  claim: this one as `who`, any other in `others`, so that one outside Tailscale is told of too. */
export function asked({ cards, leave, friends, host }, { was = null, now = Date.now(), working = new Map() } = {}) {
  const owner = ownerOf(friends);
  if (!owner) return { report: null, memory: was };
  const names = namesOf(owner, friends), machine = machineOf(host), close = !!was && now - was.looked < WATCHED_MS;
  const memory = { looked: now, asks: {} }, list = [], others = new Map();
  const left = (a) => a.parts.length ? a.parts.filter((p) => !p.done).length : 1;
  const heldBy = ({ host: name, at }, part) => {
    const id = machineOf(name);
    if (!id || id === machine) return;
    const other = others.get(id) ?? { id, name: hostOf(name), ago: Infinity, parts: [] };
    other.ago = Math.min(other.ago, Math.max(0, now - at));
    if (!other.parts.some((p) => p.ask === part.ask && p.part === part.part)) other.parts.push({ ...part, now: true, next: null });
    others.set(id, other);
  };
  for (const one of cards) {
    const { status, changed, asks } = asksOn(one), sessions = working.get(one.card) ?? [], open = asks.filter(left);
    for (const a of asks) {
      if (!names.has(a.by.toLowerCase()) || !a.words || memory.asks[a.id]) continue;
      const known = was?.asks?.[a.id], done = {};
      const only = open.length === 1 && left(a) === 1 ? a.parts.findIndex((p) => !p.done) : -1; // the one open part of the whole card
      const parts = a.parts.map((p, i) => {
        const text = short(p.text) || 'A part with no words';
        if (!p.done) {
          const on = [...i === only ? sessions : [], ...(p.on ?? []).flatMap((issue) => working.get(issue) ?? [])];
          for (const s of on) heldBy(s, { ask: a.id, part: i + 1 });
          return { text, done: false, ...(on.some((s) => machine && machineOf(s.host) === machine) ? { who: { now: true, next: null } } : {}) };
        }
        done[text] = known?.[text] ?? (known && close ? { at: changed } : { by: changed });
        return { text, done: true, ...done[text] };
      });
      memory.asks[a.id] = done;
      list.push({
        id: a.id, words: short(a.words), asked: a.asked <= now ? a.asked : null, changed, waits: status === 'collaborating',
        ...(sessions.length && left(a) ? { working: open.length > 1 ? 'several' : 'this' } : {}), parts,
      });
    }
  }
  const waiting = leave.filter((l) => (l.stage ?? 'pending') === 'pending' && l.expires_at_ms > now).map((l) => ({ id: l.id, tool: l.tool_call?.name ?? null, until: l.expires_at_ms }));
  return { report: { asks: list, leave: waiting, machine, others: [...others.values()] }, memory };
}

/** Reads it all and remembers what it saw in `file`. Null without an owner or if the KVM withdrew permission. */
export async function askedOf(agent, file, { home = os.homedir(), host = os.hostname(), run, now = Date.now(), allowed = () => true } = {}) {
  const bundle = path.join(home, 'AgentBundles', `${agent}.ouro`);
  const kept = Object.values(readJson(path.join(bundle, 'agent.json'))?.desks ?? {}).filter((d) => typeof d === 'string').map((d) => d.replace(/^~(?=\/|$)/, home));
  if (!allowed()) return null;
  const desks = [path.join(bundle, 'desk'), ...kept];
  const beside = (what) => file.replace(/(\.json)?$/, `-${what}.json`);
  const sessions = cardSessions(desks, beside('sessions'), { now }).catch((e) => {
    console.error(`Could not tell which cards have a session: ${e.message}`); // the list is worth more than this
    return new Map();
  });
  // From its own look at the cards, so that it needn't wait for the records, and the list still gets the cards as they are after them.
  const issues = async () => liveCards(desks).flatMap((c) => asksOn(c).asks.flatMap((a) => a.parts.flatMap((p) => p.on ?? [])));
  const boxes = issues().then((on) => boxesOn(on, beside('claims'), { now })).catch((e) => {
    console.error(`Could not tell which issues a Dev Box has: ${e.message}`);
    return new Map();
  });
  const [read, working, claims] = await Promise.all([records(agent, { home, run }), sessions, boxes]);
  for (const [issue, has] of claims) working.set(issue, [...working.get(issue) ?? [], ...has]);
  const { report, memory } = asked({ ...read, cards: liveCards(desks), host }, { was: readJson(file), now, working });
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
