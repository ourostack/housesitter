// `housesitter fleet check-in`: this Mac tells every KVM on the tailnet that it's here, so it is on the fleet page they
// serve (device/page.py), KVM of its own or not. The KVMs are found through Tailscale, by their tag; nothing lists them.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Duplex, Writable } from 'node:stream';
import tls from 'node:tls';
import { problems } from './fleet.mjs';
import { readJson } from './recovery.mjs';

export const PAGE_PORT = 8443; // HTTPS_PORT in device/page.py; the KVM's own web page keeps 443
export const TAG = 'tag:kvm';
// Nonzero so scheduled health checks still report it; deploy can distinguish it from a broken release.
export const TAILNET_UNAVAILABLE_EXIT = 75;
export class TailnetUnavailable extends Error {}
const TAILSCALE = ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

/** This Mac's Tailscale, also one that runs as the user alone, with its socket in the user's own folder. `fetchFn` reaches
 *  the tailnet: that kind has no network interface (TUN is false), so connections there go through its own `nc`. */
export function tailnet({ run = spawnSync, bins = TAILSCALE, home = os.homedir(), pause = 2000 } = {}) {
  const own = path.join(home, '.local', 'state', 'tailscale', 'tailscaled.sock');
  const ways = [[], ...(fs.existsSync(own) ? [[`--socket=${own}`]] : [])].flatMap((socket) => bins.filter((f) => fs.existsSync(f)).map((bin) => [bin, ...socket]));
  let odd = null;
  for (const first of [true, false]) {
    let garbled = false;
    for (const [bin, ...socket] of ways) {
      const r = run(bin, [...socket, 'status', '--json'], { encoding: 'utf8', timeout: 10000, maxBuffer: 1 << 26 });
      if (r.status !== 0) continue;
      let status;
      // On a Mac short of memory it exits 0 with its own "The Tailscale CLI failed to start" where the JSON belongs.
      try { status = JSON.parse(r.stdout); } catch { garbled = true; odd = String(r.stdout).trim().split('\n')[0].slice(0, 300) || 'nothing'; continue; }
      return { status, odd, via: [bin, ...socket], fetchFn: through([bin, ...socket], status.TUN) };
    }
    if (!garbled) break;
    if (first) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
  }
  throw new TailnetUnavailable(odd ? `Tailscale answered "${odd}" instead of its status. Open Tailscale and check that it runs` : 'Tailscale is not answering on this Mac. Open Tailscale and sign in');
}

const through = (via, tun) => tun === false ? fetchThrough(via) : fetch;

/** What to save of a tailnet, so that a check-in whose Tailscale doesn't answer can go on with the KVMs of the last one. */
export const lastNet = ({ status, via }) => ({ via, tun: status.TUN, kvms: kvmsOf(status).map((k) => k.kvm) });

/** That tailnet again, or null. Whether a KVM is still on, only asking it can tell. */
export function netAgain(last) {
  if (!Array.isArray(last?.kvms) || !last.kvms.length || !Array.isArray(last.via)) return null;
  return { fetchFn: through(last.via, last.tun), kvms: last.kvms.map((kvm) => ({ kvm, online: true })), via: last.via, tun: last.tun };
}

/** The part of `fetch` used here, over `tailscale nc`. TLS runs inside it, so the KVM's certificate is still checked. */
export function fetchThrough([bin, ...args], tlsOptions = {}) {
  return (url, { method, headers, body, signal } = {}) => new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const nc = spawn(bin, [...args, 'nc', hostname, port], { stdio: ['pipe', 'pipe', 'ignore'] });
    const fail = (e) => { nc.kill(); reject(e); };
    nc.on('error', fail);
    // `nc` leaves as soon as the KVM has answered, so a last write can fail with the whole answer still waiting to be read.
    // Only the reading side says whether an answer came.
    nc.stdin.on('error', () => {});
    const writable = new Writable({ write: (d, _, next) => nc.stdin.write(d, () => next()), final: (next) => { nc.stdin.end(); next(); } });
    const createConnection = () => tls.connect({ ...tlsOptions, socket: Duplex.from({ readable: nc.stdout, writable }), servername: hostname });
    https.request(url, { method, headers, signal, createConnection }, async (r) => {
      try {
        const text = Buffer.concat(await r.toArray()).toString('utf8');
        nc.kill();
        resolve({ ok: r.statusCode < 300, status: r.statusCode, json: async () => JSON.parse(text) });
      } catch (e) { fail(e); }
    }).on('error', fail).end(body);
  });
}

/** The tailnet's KVMs, as this Mac sees them: { kvm: its address, online }. */
export const kvmsOf = (status) => Object.values(status.Peer || {}).filter((p) => p.Tags?.includes(TAG)).map((p) => ({ kvm: p.DNSName.replace(/\.$/, ''), online: !!p.Online })).sort((a, b) => a.kvm.localeCompare(b.kvm));

/** What each KVM's page says of its own Mac: { kvm, online, mac }, with mac null where no page answers. A KVM reaches no
 *  other device, so the Macs carry this from one to the next: that is how a KVM that joins the tailnet gets on every page.
 *  `silent` is the rows of the KVMs it has given up on. */
export async function heardFrom(kvms, { fetchFn = fetch } = {}) {
  return Promise.all(kvms.map(async (k) => {
    if (!k.online) return { ...k, mac: null };
    try {
      const { own, macs = [] } = await (await fetchFn(`https://${k.kvm}:${PAGE_PORT}/api/macs`, { signal: AbortSignal.timeout(20000) })).json();
      return { ...k, mac: own ?? null, silent: macs.filter((m) => m.silent) };
    } catch { return { ...k, mac: null }; }
  }));
}

/** Tells this Mac's agent once when a KVM goes silent, by another KVM's word, and once when it answers this Mac again.
 *  `told` is { its address: its Mac's name } as last saved; returns what to save. A message that fails is tried again. */
export async function tellOfSilence(kvms, told, tell, now = Date.now()) {
  const out = { ...told };
  const answers = new Set(kvms.filter((k) => k.mac).map((k) => k.kvm));
  for (const { kvm, mac } of kvms) {
    if (mac && !out[kvm] && await tell.receivedFor?.(['kvm-silence', kvm]) === true) out[kvm] = mac.name || kvm;
  }
  const ago = (at) => `${Math.round((now - at) / 60000)} minutes ago`;
  for (const { kvm: by, silent = [] } of kvms) {
    for (const { name, silent: { kvm, since, checked_in: seen } } of silent) {
      if (answers.has(kvm) || out[kvm]) continue;
      const mac = !seen ? `${name} doesn't check in with it, so nothing here says whether the Mac is up.`
        : now - seen <= 5 * 60000 ? `${name} itself still checks in, so only its KVM is out of reach.` : `${name} last checked in ${ago(seen)}, so both may be down.`;
      const text = `The KVM on ${name} (${kvm}) has gone silent: it last answered ${ago(since)}, and the KVM at ${by} still answers. ${mac} Until it is back, Housesitter can't see, unlock or restart ${name}. Check the KVM's power and network. You get one more message when it answers.`;
      if ((await tell(text, { noticeId: ['kvm-silence', kvm, since], noticeScope: ['kvm-silence', kvm] })).ok) out[kvm] = name;
    }
  }
  for (const [kvm, name] of Object.entries(out)) {
    if (answers.has(kvm) && (await tell(`The KVM on ${name} (${kvm}) answers again. Nothing to do.`)).ok) delete out[kvm];
  }
  return out;
}

// Only the other KVM's page can say that it watches this one. Display names need not be unique.
// A page link on its own (older KVMs) proves neither a current watch nor a phone registration.
export async function watchingKvms(target, { network = tailnet, now } = {}) {
  const dns = /^([a-z0-9-]+)\.([a-z0-9-]+\.ts\.net)$/;
  const tailnet = dns.exec(target)?.[2];
  if (!tailnet) return null;
  let kvms, net;
  try { net = network(); kvms = kvmsOf(net.status); } catch { return null; } // no tailnet inventory here
  if (!kvms.some((k) => k.kvm === target)) return null;
  const others = kvms.filter(({ kvm }) => kvm !== target && dns.exec(kvm)?.[2] === tailnet);
  const answers = await Promise.all(others.map(async ({ kvm, online }) => {
    if (!online) return null;
    try {
      const r = await net.fetchFn(`https://${kvm}:${PAGE_PORT}/api/macs`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
      if (!r.ok && r.status !== 503) return null; // a 503 is a KVM that couldn't check who asks: its Macs are still there
      const page = `https://${target}:${PAGE_PORT}/`;
      const name = target.split('.')[0];
      const row = (await r.json()).macs.find((m) => m.page ? m.page === page : m.silent ? m.silent.kvm === target : m.watch?.target === name);
      if (!row) return false;
      const { at, app, answered_at: answer, target: watched, check_in_at: here } = row.watch || {};
      const when = now ?? Date.now();
      const fresh = watched === name && Number.isSafeInteger(answer) && answer > 0 && answer <= at &&
        Number.isSafeInteger(at) && at <= when && when - at <= 150000;
      const checked = fresh && Number.isSafeInteger(here) && here > 0 && here <= when && when - here <= 150000;
      return { kvm: kvm.split('.')[0], at: fresh ? at : null, answered_at: fresh ? answer : null, app: fresh && typeof app === 'boolean' ? app : null,
        ...(checked ? { check_in_at: here } : {}), ...(fresh && row.silent?.kvm === target ? { silent: true } : {}) };
    } catch { return null; } // a missing page or invalid reply cannot rule out a watch
  }));
  const seen = answers.filter(Boolean);
  return !seen.length && answers.includes(null) ? null : seen;
}

/** Whose tailnet sign-in this Mac has, or null on a tagged one: the person who may control a KVM from their phone. */
export const ownerOf = (status) => { const u = status.User?.[status.Self?.UserID]; return status.Self?.Tags?.length ? null : u?.LoginName || null; };

// A KVM refuses a whole check-in over a line break or a line that is too long, and a program, a window or a Mac can have any
// name. One on an older release also refuses every invisible character, every space but the plain one, and any character
// newer than its Python (a new emoji), which this Mac can't tell: that one waits until the KVM has updated.
export const printable = (s, most) => [...String(s).replace(/\p{Cf}/gu, '').replace(/(?! )[\p{C}\p{Z}]+/gu, ' ')].slice(0, most).join('').trim();
// The same for a name that a KVM has to know again: one no KVM refuses goes as it is, with any space around it.
const known = (s, most) => { const p = printable(s ?? '', most); return p === String(s).replace(/^ +| +$/g, '') && [...String(s)].length <= most ? s : p; };

/** The same names on both check-ins, without waiting for the hardware description. */
export function checkInNames(fleet, hostname = os.hostname()) {
  const raw = { name: fleet.name || hostname.replace(/\.local$/, ''), agent: [fleet.agent, fleet.tell].find((a) => printable(a ?? '', 64)) };
  const agent = raw.agent ? known(raw.agent, 64) : null;
  const name = known([fleet.name, hostname.replace(/\.local$/, ''), agent && `${printable(agent, 58)}'s Mac`].find((n) => printable(n ?? '', 64)) || 'A Mac with no name', 64);
  // What the KVM may already know it by, where cleaning changed it.
  const full = Object.fromEntries(Object.entries(raw).filter(([k, v]) => v && v !== { name, agent }[k] && printable(v, 64)));
  return { name, agent, ...(Object.keys(full).length ? { full } : {}) };
}

/** What this Mac says about itself; `fleet` is the config's own words for it. */
export function record({ fleet = {}, hostname = os.hostname(), freeGb, sleeps = false, gone = false, spotlight = null, cleaner = null, prompts = [], run = spawnSync }) {
  // A KVM already knows this Mac by `name`. A better caption mustn't split its window from its warnings.
  const names = !fleet.name && printable(fleet.agent ?? '', 64) && !gone ? goodNames(fleet.agent, run) : [];
  const said = [...problems({ disk: { free_gb: freeGb } }), ...prompts, ...(cleaner?.problem ? [cleaner.problem] : []), ...(spotlight ? [spotlight] : [])];
  return { ...checkInNames(fleet, hostname), ...(names.length ? { display_names: names.map((n) => printable(n, 64)) } : {}), kind: fleet.kind || null,
    sleeps, gone, problems: said.map((p) => printable(p, 300)).filter(Boolean) };
}

/** A name a person would call this Mac, for one that was given none: the name in its own settings where that has words in it,
 *  not just a hostname, or else its agent's and what kind of Mac it is. */
export function goodName(agent, run = spawnSync) {
  return goodNames(agent, run)[0] ?? null;
}

// Two Macs may share the name in Settings. Only the phone sees the whole house and can tell.
function goodNames(agent, run) {
  const read = (...cmd) => String(run(cmd[0], cmd.slice(1), { encoding: 'utf8', timeout: 10000 }).stdout || '');
  const model = /Model Name: (.+)/.exec(read('/usr/sbin/system_profiler', 'SPHardwareDataType'))?.[1].trim() || null;
  const own = printable(read('/usr/sbin/scutil', '--get', 'ComputerName'), Infinity).replace(/ \(\d+\)$/, ''); // macOS numbers a name that is taken
  const names = own.includes(' ') && own !== model && own.length <= 64 ? [own] : [];
  if (model && agent) names.push(`${agent}'s ${model}`.slice(0, 64));
  return [...new Set(names)];
}

/** A laptop that is let sleep goes silent for good reasons; any other Mac's silence is something to look at. */
export function maySleep(run = spawnSync) {
  const pmset = (...args) => run('/usr/bin/pmset', ['-g', ...args], { encoding: 'utf8', timeout: 5000 }).stdout || '';
  return /InternalBattery/.test(pmset('batt')) && !/SleepDisabled\s+1/.test(pmset());
}

export const diskFreeGb = (dir = os.homedir()) => { const s = fs.statfsSync(dir); return Math.round((s.bavail * s.bsize) / 1e9); };

export const UNSAID = 'macOS would not say whether this Mac is managed';

/** Why this Mac may not say the house is there, or null. Asked every time: a Mac can be enrolled, or start to sleep, later. */
export function notForHouse({ kind } = {}, run = spawnSync) {
  if (kind !== 'personal') return 'it takes a Mac marked --kind personal';
  const [, managed] = /^MDM enrollment: (\w+)/m.exec(run('/usr/bin/profiles', ['status', '-type', 'enrollment'], { encoding: 'utf8', timeout: 5000 }).stdout || '') ?? [];
  if (managed !== 'No') return managed ? 'this Mac is managed' : UNSAID;
  return maySleep(run) ? 'this Mac sleeps, or goes elsewhere, where it would hide an outage' : null;
}

// A display name alone doesn't enroll an agent. A matching Ouro v2 status does, even
// when the daemon is down: status can report a ready bundle with no running daemon.
// `ready` is null when this Mac couldn't find out: that is not a "no", and the Worker sends no notice for it.
// `file` keeps the agent that last could answer here, because only for that one does a missing ouro-v2 mean it can't.
// Ouroboros takes only its own spelling, the agent's folder: "slugger", where the fleet's name for it may be "Slugger".
export function agentReport(name, { run = spawnSync, home = os.homedir(), file } = {}) {
  if (!name) return null;
  const agent = name.trim().toLowerCase();
  let folders = [];
  try { folders = fs.readdirSync(path.join(home, 'AgentBundles')); } catch { /* none here: ouro-v2 says so below */ }
  const own = folders.find((f) => f.toLowerCase() === `${agent}.ouro`)?.slice(0, -'.ouro'.length) ?? name;
  const r = run(path.join(home, '.local', 'bin', 'ouro-v2'), ['status', '--agent', own, '--json'], { encoding: 'utf8', timeout: 10000 });
  let data;
  if (r.status === 0) {
    try { data = JSON.parse(r.stdout)?.data; } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  }
  if (typeof data?.agent !== 'string' || data.agent.toLowerCase() !== agent) {
    const folder = folders.some((f) => f.toLowerCase() === `${agent}.ouro`), missing = r.error?.code === 'ENOENT', here = folder && !missing;
    const check = `Check ouro-v2 status --agent ${own} --json.`;
    if (file && missing && folder && readJson(file)?.agent === agent) {
      console.error(`${new Date().toISOString()} ${own} answered on this Mac before, and ouro-v2 is gone from ~/.local/bin, so the Worker is told it can't answer here.`);
      return { agent, ready: false };
    }
    console.error(here ? `${new Date().toISOString()} Couldn't find out whether ${own} can answer${r.error?.code === 'ETIMEDOUT' ? ': its status took over 10 seconds' : ''}. The Worker is told that, not that it can't. ${check}`
      : `No matching agent status, so the Worker isn't told whether ${own} can answer. ${check}`);
    return here ? { agent, ready: null } : null;
  }
  // Ouroboros says the same `ready: false` for a daemon that is starting, or runs and was too slow to answer it.
  if (['starting', 'not_answering'].includes(data.status)) return { agent, ready: null };
  if (data.daemon_running !== true || data.ready !== true) return { agent, ready: false };
  if (data.can_answer === null) return { agent, ready: null };
  if (data.can_answer === false) {
    const { reason, last_ms_ago: age } = data.cannot_answer ?? {};
    // A refusal can outlive the problem; a waiting message retries about once a minute.
    if (reason === 'sign_in' && !(typeof age === 'number' && age >= 0 && age < 5 * 60000)) return { agent, ready: null };
    return { agent, ready: false };
  }
  if (file && readJson(file)?.agent !== agent) {
    try { fs.writeFileSync(file, JSON.stringify({ agent }), { mode: 0o600 }); } catch (e) { console.error(`Couldn't save ${file}: ${e.message}`); }
  }
  // A pause is the person's own choice, and stops only what the agent sends unprompted, never its replies.
  return { agent, ready: true };
}

// Upgrade a hash from an older KVM once. Keep the same copy even if its tailnet address changes.
export function housePhones(known, answers) {
  const phones = new Map();
  for (const key of [...known, ...answers.flatMap((a) => a.house ?? [])]) {
    const [id, copy] = key.split('.');
    if (!phones.has(id) || (copy && phones.get(id) === id)) phones.set(id, key);
  }
  return [...phones.values()];
}

/** Keep phones through transient failures, but only confirm what the Worker actually accepted. */
export async function stillHere(ids, { fetchFn = fetch, report } = {}) {
  const results = await Promise.all(ids.map(async (key) => {
    const [id, copy, proof] = key.split('.');
    const headers = { 'user-agent': 'housesitter-mac' };
    let body;
    if (report && proof) {
      const agent = createHash('sha256').update(JSON.stringify([id, report.agent])).digest('hex').slice(0, 32);
      headers['content-type'] = 'application/json';
      body = JSON.stringify({ agent, copy, proof, ready: report.ready, gone: report.gone });
    }
    const r = await fetchFn(`https://housesitter-push.mendelow-studio.workers.dev/here/${id}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(20000) }).catch(() => null);
    if (r?.status === 404 || (report?.gone && r?.status === 200)) return { known: false };
    if (body && r?.status !== 200) console.error(`Agent check-in failed (${r ? `HTTP ${r.status}` : 'no connection'}). ${report.gone ? 'The phone may still warn about this copy.' : 'The next check-in will try again.'}`);
    const said = body && !report.gone && r?.status === 200 ? await r.json().catch(() => ({})) : {};
    return { known: true, received: r?.status === 200, watched: said.watched === true, held: said.held };
  }));
  const held = results.flatMap((r) => r.held ? [r.held] : []); // a list, even an empty one, says the Worker sends no notice about an agent yet
  return { known: ids.filter((_, i) => results[i].known), received: results.some((r) => r.received), watched: results.some((r) => r.watched), held: held.length ? held.flat() : null };
}

/** Keeps, on this Mac, the notices about an agent that the Worker wrote down in place of sending, for comparing with what happened. */
export function keepHeld(file, held) {
  if (!held?.length) return;
  const text = JSON.stringify(held.map((h) => ({ ...h, at: new Date(h.at).toISOString() })), null, 1);
  let was; try { was = fs.readFileSync(file, 'utf8'); } catch { /* the first */ }
  if (text === was) return;
  try { fs.writeFileSync(file, text, { mode: 0o600 }); } catch (e) { console.error(`Couldn't save ${file}: ${e.message}`); } // a full disk must not stop the check-in
}

// Retirement isn't a check-in: it doesn't say the house is online, even if the Mac now sleeps.
async function retireCopies(pending, fetchFn) {
  const left = [];
  for (const { agent, phones } of pending) {
    const { known } = await stillHere(phones, { fetchFn, report: { agent, gone: true } });
    if (known.length) left.push({ agent, phones: known });
  }
  return left;
}

/** Notes in `file` which agent this Mac now reports, or none, and tells the Worker that the one it reported before is gone
 *  from here. It is noted before it is sent, so a Mac that goes down in between still does it. False while some wait. */
export async function watching(file, name, phones, { fetchFn = fetch } = {}) {
  const was = readJson(file, {}), on = name?.trim().toLowerCase() || null;
  // With nothing to remember and nothing remembered, there may not even be a folder to write in.
  const none = !on && !fs.lstatSync(file, { throwIfNoEntry: false });
  const keep = (retiring) => { const now = { on, retiring }; if (!(none && !retiring.length) && JSON.stringify(now) !== JSON.stringify(readJson(file))) fs.writeFileSync(file, JSON.stringify(now), { mode: 0o600 }); return retiring; };
  const ended = was.on && was.on !== on ? [{ agent: was.on, phones: phones.filter((key) => key.includes('.')) }] : [];
  const retiring = keep([...(was.retiring ?? []).filter((p) => p.agent !== was.on), ...ended].filter((p) => p.agent !== on && p.phones.length));
  return !retiring.length || !keep(await retireCopies(retiring, fetchFn)).length;
}

/** Tells each KVM that is online; one row each: { kvm, ok, why }, with `house` when `rec.house` asked for it and, when `rec.takes`, `asked`, whether it is this Mac's owner's and takes what they asked its agent for (src/asked.mjs). One that fails never keeps the others from hearing. */
export async function checkIn(rec, kvms, { fetchFn = fetch, onAsked, wait = 20000, home = os.homedir() } = {}) {
  if (!kvms.some((k) => k.online)) return [];
  let mac_id;
  try { mac_id = macId(home); } catch (e) {
    if (!['EACCES', 'EPERM', 'ENOSPC', 'EDQUOT', 'EROFS', 'EIO', 'ENOENT', 'ENOTDIR', 'EMFILE', 'ENFILE'].includes(e.code)) throw e;
    console.error(`Could not keep this Mac's identity: ${e.message}. Checking in without it; run housesitter fleet check-in again once that filesystem error is fixed.`);
  }
  return Promise.all(kvms.filter((k) => k.online).map(async ({ kvm }) => {
    try {
      const body = { ...rec, mac_id, ...(!rec.asked_from && { kvms: kvms.map(({ silent, ...k }) => k) }) };
      const started = process.hrtime.bigint();
      const r = await fetchFn(`https://${kvm}:${PAGE_PORT}/api/check-in`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(wait) });
      if (r.ok && (rec.house || rec.takes)) {
        const { house, asked } = await r.json();
        if (rec.takes && typeof asked === 'boolean') onAsked?.(kvm, asked, started);
        return { kvm, ok: true, ...(rec.house ? { house } : {}), ...(rec.takes && asked === true ? { asked } : {}) };
      }
      if (r.ok) return { kvm, ok: true };
      if (rec.takes && [401, 403].includes(r.status)) onAsked?.(kvm, false, started);
      const why = (await r.json().catch(() => ({})))?.error || `HTTP ${r.status}`;
      const older = r.status === 400 && /^name:/.test(why); // it knows only the full check-in, so asking again is no use
      return { kvm, ok: false, why, ...(rec.asked_from && (r.status >= 500 || older) ? { unanswered: true, older } : {}) };
    } catch (e) { return { kvm, ok: false, why: e.cause?.code || e.message, ...(rec.asked_from ? { unanswered: true } : {}) }; }
  }));
}

/** An installation's anonymous identity, shared by health and list check-ins and independent of its address or name. */
export function macId(home = os.homedir()) {
  const file = path.join(home, '.local', 'state', 'housesitter', 'mac-id');
  const read = () => {
    const id = fs.readFileSync(file, 'utf8').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) throw new Error(`Invalid Mac identity in ${file}. Restore that file from this Mac's backup.`);
    return id;
  };
  try { return read(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, `${randomUUID()}\n`); } finally { fs.closeSync(fd); }
    try { fs.linkSync(temporary, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    return read();
  } finally { fs.unlinkSync(temporary); }
}

export const ouroDb = (agent, home = os.homedir()) => path.join(home, 'AgentBundles', `${agent}.ouro`, 'state', 'ouro.db');

/** Is this Mac's agent on ouro-v2, whose records say what it was asked for? */
export const takes = (agent, home = os.homedir()) => !!agent && fs.existsSync(path.join(home, '.local', 'bin', 'ouro-v2')) && fs.existsSync(ouroDb(agent, home));

/** Has ouro-v2 this message? Asked of its own journal, which it writes before the turn: a list kept here could miss one if this Mac went down in between. */
export function hasIt(agent, id, { home = os.homedir(), run = spawnSync } = {}) {
  const r = run('/usr/bin/sqlite3', ['-readonly', ouroDb(agent, home), `select 1 from inbound_journal where idempotency_key = '${id}'`], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 && String(r.stdout || '').trim() === '1';
}

/**
 * How the turn for this message stands, for a caller whose own `run-turn` ended first (a restart, or a pause for approval):
 * 'answered' (its session's last saved message ends its answer), 'rested' (it chose silence), 'approval', 'refused', 'abandoned', 'stopped', 'running', or null when
 * that can't be read. The session must hold no other turn.
 */
export function turnEnding(agent, id, session, { home = os.homedir(), run = spawnSync } = {}) {
  const sql = `select case
    when exists (select 1 from control_flags where name = 'turn-refused:' || t.inbound_key and value = 1) then 'refused'
    when t.status = 'abandoned' then 'abandoned'
    when t.status = 'completed' and t.last_error is not null then 'stopped'
    when exists (select 1 from approvals where session_id = '${session}') then 'approval'
    when t.status = 'completed' and exists (select 1 from runtime_blobs b where b.key = 'session_history:${session}'
      and json_extract(b.body, '$[#-1].role') = 'assistant'
      and not exists (select 1 from json_each(b.body, '$[#-1].content') c where json_extract(c.value, '$.type') = 'tool_use')) then 'answered'
    when t.status = 'completed' and exists (select 1 from runtime_blobs b, json_each(b.body, '$[#-1].content') r, json_each(b.body, '$[#-2].content') c
      where b.key = 'session_history:${session}' and json_extract(r.value, '$.type') = 'tool_result' and not coalesce(json_extract(r.value, '$.is_error'), 0)
      and json_extract(c.value, '$.name') = 'rest' and json_extract(c.value, '$.id') = json_extract(r.value, '$.tool_use_id')) then 'rested'
    else 'running' end from turn_attempts t where t.inbound_key = '${id}'`;
  const r = run('/usr/bin/sqlite3', ['-readonly', ouroDb(agent, home), sql], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 && String(r.stdout || '').trim() || null;
}

/** Acceptance order, not turn completion order. An incomplete or unreadable journal gives no ordering. */
export function receiptOrder(agent, ids, { home = os.homedir(), run = spawnSync } = {}) {
  const keys = ids.map((id) => `'${id.replace(/'/g, "''")}'`).join(',');
  const r = run('/usr/bin/sqlite3', ['-readonly', ouroDb(agent, home), `select idempotency_key from inbound_journal where idempotency_key in (${keys}) order by seq`], { encoding: 'utf8', timeout: 5000 });
  const rows = String(r.stdout || '').trim().split('\n');
  return r.status === 0 && rows.length === ids.length && new Set(rows).size === ids.length && rows.every((id) => ids.includes(id)) ? rows : null;
}
