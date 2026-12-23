// After every login, is everything that login should have started running? launchd holds all of it (RunAtLoad, KeepAlive and
// interval jobs, Housesitter's own among them) until macOS has finished logging the user in. That takes under a minute, or
// never: after the macOS 27.3.1 update of 23 December every job on one Mac sat loaded and unstarted for 7 minutes and more.
// Runs in the calendar-jobs job, whose calendar schedule launchd does not count among the starts it holds.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judgeAgent, parseAgent } from './agent-health.mjs';
import { atomicState, disabledMap, readPlist } from './calendar-jobs.mjs';
import { loadConfig } from './config.mjs';
import { hhmm, iso, readJson, recordIncident, run } from './recovery.mjs';

// A login is given this long, from when a pass first sees it, before anything counts as not started. (loginwindow also runs
// while the login screen waits, so its own start can be long before the login.)
export const SETTLE_MS = 3 * 60000;
const SAME_LOGIN_MS = 2 * 60000;
const NOT_LOADED = 113; // launchctl's "Could not find service"; any other failure is no answer, not a job that is gone
const TRIES = 3; // passes to wait for launchctl to answer about every job, and for launchd to finish starting it
export const fileOf = (state) => path.join(state, 'after-boot.json');

// What launchd starts by itself at login. `AfterInitialDemand` waits for a first use, and the other KeepAlive conditions
// (a path, another job) may rightly be unmet, so only an unconditional KeepAlive or SuccessfulExit counts without RunAtLoad.
export function startsAtLogin(p) {
  const session = p.LimitLoadToSessionType;
  if (session !== undefined && ![].concat(session).includes('Aqua')) return false;
  const k = p.KeepAlive;
  if (k && typeof k === 'object' && k.AfterInitialDemand && !p.RunAtLoad) return false;
  return p.RunAtLoad === true || k === true || Boolean(k && typeof k === 'object' && 'SuccessfulExit' in k);
}

// The plists that Login Items has switched off for this user, from `sfltool dumpbtm`, which only answers an administrator.
export function switchedOffIn(text, uid) {
  const mine = String(text).split(/^ *Records for UID /m).find((s) => s.startsWith(`${uid} `)) || '';
  return new Set(mine.split(/^ *#\d+:/m).filter((r) => /Disposition: \[.*\bdisallowed\b/.test(r)).map((r) => r.match(/^ *URL: (?:file:\/\/)?(\/.*\.plist)$/m)?.[1]).filter(Boolean));
}

// `ouro-v2 doctor` exits 3 when it ran and found something, which it reports itself.
const foundSomething = (p, a) => a.exit === 3 && Array.isArray(p.ProgramArguments) && /(^|\/)ouro(-v2)?$/.test(p.ProgramArguments[0]) && p.ProgramArguments[1] === 'doctor';

export function realDeps({ home = os.homedir(), uid = process.getuid(), loginStartedAt }) {
  return {
    uid, loginStartedAt,
    dirs: [path.join(home, 'Library', 'LaunchAgents'), '/Library/LaunchAgents'],
    launchctl: (a) => run('/bin/launchctl', a),
    plutil: (a) => run('/usr/bin/plutil', a),
    held: () => loadConfig().launchd_disabled,
    switchedOff: async () => { const r = await run('/usr/bin/sudo', ['-n', '/usr/bin/sfltool', 'dumpbtm']); return r.code === 0 ? switchedOffIn(r.stdout, uid) : null; },
    managed: async () => !/^MDM enrollment: No/m.test((await run('/usr/bin/profiles', ['status', '-type', 'enrollment'])).stdout),
    host: os.hostname().replace(/\.local$/, ''),
    setupAssistantOpen: async () => (await run('/usr/bin/pgrep', ['-x', '-U', String(uid), 'Setup Assistant'])).code === 0,
  };
}

// readPlist goes through JSON, which cannot hold a date or data: a plist with one is read key by key instead.
async function readJob(file, plutil) {
  try { return await readPlist(file, plutil); } catch (e) {
    if ((await plutil(['-lint', file])).code !== 0) throw e;
    const p = {};
    for (const k of ['Label', 'RunAtLoad', 'KeepAlive', 'StartInterval', 'LimitLoadToSessionType', 'Disabled', 'ProgramArguments']) {
      let r = await plutil(['-extract', k, 'json', '-o', '-', file]);
      if (r.code !== 0) r = await plutil(['-extract', k, 'raw', '-o', '-', file]);
      if (r.code !== 0) continue;
      const v = r.stdout.trim();
      try { p[k] = JSON.parse(v); } catch { p[k] = v; }
    }
    if (typeof p.Label !== 'string') throw e;
    return p;
  }
}

// Every job of this login that should have started: { label, file, state, why, waiting, held_start, no_answer, unproven }. `also` names
// the jobs Housesitter started: an interval job is no longer held then, and still has to be judged.
export async function lookAtJobs(d, also = []) {
  const held = new Set([].concat(d.held() || []));
  const off = await d.launchctl(['print-disabled', `gui/${d.uid}`]);
  if (off.code !== 0) throw new Error('launchctl print-disabled failed');
  const disabled = disabledMap(off.stdout);
  const jobs = new Map();
  let loginItems, managed;
  for (const dir of d.dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.plist')).sort()) {
      const file = path.join(dir, name);
      let p;
      try { p = await readJob(file, d.plutil); } catch (e) { if (!held.has(name.slice(0, -6)) && !disabled.get(name.slice(0, -6))) jobs.set(name, { label: name, file, state: 'failing', why: `launchd cannot load it: ${e.message}` }); continue; }
      const interval = Number.isInteger(p.StartInterval);
      if (jobs.has(p.Label) || !(startsAtLogin(p) || interval)) continue;
      const r = await d.launchctl(['print', `gui/${d.uid}/${p.Label}`]);
      if (r.code !== 0 && r.code !== NOT_LOADED) {
        // An interval job may not have been due, so not knowing is worth another try and not a report.
        jobs.set(p.Label, { label: p.Label, file, state: startsAtLogin(p) || also.includes(p.Label) ? 'failing' : 'unknown', why: `launchctl did not say how it is (exit ${r.code})`, no_answer: true });
        continue;
      }
      const a = r.code === 0 ? parseAgent(r.stdout) : { loaded: false };
      if (!startsAtLogin(p) && !a.held_start && !also.includes(p.Label)) continue; // an interval job is late only when launchd says it is holding a due start
      const row = judgeAgent({ label: p.Label, held: held.has(p.Label), disabled: disabled.get(p.Label) ?? p.Disabled === true, keepAlive: p.KeepAlive === true, a });
      // Running now is what matters here, however the run before it ended.
      if (row.state === 'failing' && a.running) Object.assign(row, { state: 'ok', why: `running (pid ${a.pid})`, unproven: true });
      const waiting = row.state === 'failing' && a.loaded && !a.runs && a.pid === null;
      if (row.state === 'failing' && foundSomething(p, a)) Object.assign(row, { state: 'ok', why: 'its last run found something, and reported it' });
      if (row.why === 'not loaded') {
        if (loginItems === undefined) loginItems = await d.switchedOff();
        if (loginItems?.has(file)) Object.assign(row, { state: 'off', why: 'Login Items' });
        // Where Login Items cannot be read: management's software installs its jobs for every user, and on a Mac that is not enrolled they stay unloaded.
        else if (!loginItems && dir !== d.dirs[0] && !(managed ??= await d.managed())) row.state = 'info';
      }
      jobs.set(p.Label, { ...row, file, waiting, held_start: Boolean(a.held_start) });
    }
  }
  return [...jobs.values()];
}

const jobsN = (n) => `${n} job${n === 1 ? '' : 's'}`;

// One pass. The first after a login has settled starts what login never started, once each; the next one judges and tells the
// agent, once per login and only when something had to be started or is not right. Later passes keep the list current for --status.
export async function pass({ state, now = Date.now(), dryRun = false, tell, deps: d, log = () => {} }) {
  const file = fileOf(state);
  let st = readJson(file, {});
  const save = () => { if (!dryRun) { fs.mkdirSync(state, { recursive: true }); atomicState(file, st); } };
  const send = async () => {
    if (dryRun) return;
    while (st.unsent?.length && (await tell(st.unsent[0])).ok) { st.unsent.shift(); save(); }
  };
  const login = await d.loginStartedAt();
  if (!login) return { action: 'no-login' };
  if (Math.abs(login - Date.parse(st.login_at || 0)) > SAME_LOGIN_MS) {
    st = { login_at: iso(login), seen_at: iso(now), stage: 'start', started: {}, reported: st.reported || [], unsent: st.unsent || [], jobs: [] };
  }
  if (dryRun ? now - login < SETTLE_MS : now - Date.parse(st.seen_at) < SETTLE_MS) { save(); await send(); return { action: 'settling' }; }

  const jobs = await lookAtJobs(d, Object.keys(st.started));
  const failing = jobs.filter((j) => j.state === 'failing').map((j) => j.label);
  // Mended, so that failing again is news: it ended well or stays up. Running again after a bad run is not that yet.
  st.reported = st.reported.filter((l) => failing.includes(l) || jobs.some((j) => j.label === l && j.unproven));
  const wait = jobs.some((j) => j.no_answer) && (st.tries = (st.tries || 0) + 1) < TRIES;
  if (st.stage === 'start') {
    const waiting = jobs.filter((j) => j.waiting && !st.started[j.label]);
    if (dryRun) { for (const j of waiting) log(`would start ${j.label}: ${j.why}`); return { action: 'would-start', labels: waiting.map((j) => j.label), jobs }; }
    if (waiting.length) st.setup_assistant = await d.setupAssistantOpen();
    for (const j of waiting) {
      st.started[j.label] = { at: iso(now), held: j.held_start }; // before the start: a crash here must not start it twice
      save();
      const r = await d.launchctl(['kickstart', `gui/${d.uid}/${j.label}`]);
      if (r.code !== 0) st.started[j.label].error = String(r.stderr || r.code).trim().slice(0, 200);
      log(`${r.code === 0 ? 'started' : 'could not start'} ${j.label}`);
    }
    if (!wait) Object.assign(st, { stage: 'judge', tries: 0 });
  } else if (st.stage === 'judge') {
    if (dryRun) return { action: 'would-judge', jobs };
    const text = wait ? null : report({ st, jobs, d });
    if (!wait) st.stage = 'done';
    if (text) {
      st.reported = [...new Set([...st.reported, ...jobs.filter((j) => j.state === 'failing' && !j.no_answer).map((j) => j.label)])];
      st.unsent.push(text);
      recordIncident(state, { at: iso(now), kind: 'after-login', evidence: text.split('\n')[0] });
    }
  } else if (dryRun) return { action: 'checked', jobs };
  st.checked_at = iso(now);
  st.jobs = jobs;
  save(); // before the message, which can take a minute
  await send();
  return { action: st.stage !== 'done' ? 'started' : 'checked', jobs };
}

// The one message for a login, or null when there is nothing to know.
export function report({ st, jobs, d }) {
  const started = Object.entries(st.started);
  const bad = jobs.filter((j) => j.state === 'failing');
  // One the agent was told about after an earlier login, failing ever since, is not news.
  const known = bad.filter((j) => st.reported.includes(j.label) && !st.started[j.label]);
  const news = bad.filter((j) => !known.includes(j));
  if (!started.length && !news.length) return null;
  const L = [];
  if (started.length) {
    const stateOf = (l) => jobs.find((j) => j.label === l)?.state;
    const up = started.filter(([l]) => stateOf(l) === 'ok').length;
    const gone = started.filter(([l]) => !['ok', 'failing'].includes(stateOf(l))).map(([l]) => l);
    const held = started.filter(([, s]) => s.held).length;
    L.push(`${d.host}: the login Housesitter saw at ${hhmm(Date.parse(st.seen_at))} had left ${jobsN(started.length)} unstarted by ${hhmm(Date.parse(started[0][1].at))}. Housesitter started ${up === started.length ? (up === 1 ? 'it, and it is' : 'them, and all are') + ' fine now' : `them; ${up} of ${started.length} are fine now`}.`);
    L.push(held ? `Cause: macOS had not finished logging in, and launchd said it was holding ${held === started.length ? 'them' : `${held} of them`}.${st.setup_assistant ? ' Setup Assistant was open at the time, which may be why.' : ''}` : 'Cause: not known; launchd gave no reason.');
    if (gone.length) L.push(`Switched off or removed since: ${gone.join(', ')}.`);
  } else L.push(`${d.host}: after the login Housesitter saw at ${hhmm(Date.parse(st.seen_at))}, ${jobsN(news.length)} that should be running ${news.length === 1 ? 'is' : 'are'} not right.`);
  for (const j of news) {
    const s = st.started[j.label];
    const why = s?.error ? `launchctl would not start it: ${s.error}` : j.waiting && s ? 'Housesitter asked launchd to start it, and it still has not started' : j.why;
    const fix = j.why === 'not loaded' ? `launchctl bootstrap gui/${d.uid} '${j.file}'` : !j.waiting && !j.no_answer && j.file.endsWith(`${j.label}.plist`) ? `read its log, at the path after StandardErrorPath in ${j.file}` : null;
    L.push(`- ${j.label}${s && !s.error ? ' (started by Housesitter)' : ''}: ${why}${j.why === 'not loaded' ? ', though launchctl does not have it switched off' : ''}${fix ? `. ${j.why === 'not loaded' ? 'To load it' : 'Next'}: ${fix}` : ''}`);
  }
  if (known.length) L.push(`Reported after an earlier login and still failing, so yours too: ${known.map((j) => `${j.label} (${j.why})`).join(', ')}.`);
  const info = jobs.filter((j) => j.state === 'info').map((j) => j.label);
  if (info.length) L.push(`For information only, leave these as they are: ${info.join(', ')}. They are not loaded; they were installed for every user of this Mac, which is not enrolled in management.`);
  L.push(news.length ? 'The jobs marked - are yours to fix, without asking a person. The list now (this only reads): housesitter restart-copilot --status' : 'Nothing is left to do.');
  return L.join('\n');
}

export function readAfterBoot(state) {
  const st = readJson(fileOf(state), null);
  return st && { login_at: st.seen_at, checked_at: st.checked_at || null, started: Object.keys(st.started || {}), failing: (st.jobs || []).filter((j) => j.state === 'failing').map(({ label, why }) => ({ label, why })), info: (st.jobs || []).filter((j) => j.state === 'info').map((j) => j.label), should_run: (st.jobs || []).filter((j) => ['ok', 'failing'].includes(j.state)).length, unsent: st.unsent?.length || 0 };
}

export function renderAfterBoot(r) {
  if (!r?.checked_at) return 'login jobs: not checked yet since the last login';
  const L = [`login jobs: ${r.should_run - r.failing.length} of ${r.should_run} fine at ${hhmm(Date.parse(r.checked_at))}${r.started.length ? `; Housesitter started ${r.started.length} that the ${hhmm(Date.parse(r.login_at))} login had not` : ''}${r.unsent ? '; the report has not reached the agent yet and is sent again each check' : ''}`];
  for (const f of r.failing) L.push(`  ✗ ${f.label}: ${f.why}`);
  if (r.info?.length) L.push(`  not loaded, for information: ${r.info.join(', ')}`);
  return L.join('\n');
}
