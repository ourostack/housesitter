import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseAgent } from './agent-health.mjs';
import { loadConfig } from './config.mjs';
import { run } from './recovery.mjs';

const WINDOW = 26 * 60 * 60 * 1000;
const GRACE = 2 * 60 * 1000;
const CHECK_CADENCE = 15 * 60 * 1000;
const LABEL = /^[^/\p{Cc}\p{Cs}]+$/u;
const FIELDS = { Minute: [0, 59], Hour: [0, 23], Day: [1, 31], Weekday: [0, 7], Month: [1, 12] };
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Iterate actual instants, not constructed local dates: skipped and repeated DST minutes are handled naturally.
function calendarFire(schedule, now) {
  const entries = Array.isArray(schedule) ? schedule : [schedule];
  if (!entries.length || entries.some((e) => !e || typeof e !== 'object' || Array.isArray(e) ||
      Object.keys(e).some((k) => !own(FIELDS, k)) ||
      Object.entries(e).some(([k, v]) => !Number.isInteger(v) || v < FIELDS[k][0] || v > FIELDS[k][1]))) {
    throw new Error('invalid StartCalendarInterval');
  }
  const ms = Number(now);
  if (!Number.isFinite(ms)) throw new Error('invalid clock');
  const matches = (t) => {
    const d = new Date(t);
    return entries.some((e) => Object.entries(e).every(([k, v]) => ({
      Minute: () => d.getMinutes() === v,
      Hour: () => d.getHours() === v,
      Day: () => d.getDate() === v,
      Weekday: () => d.getDay() === (v === 7 ? 0 : v),
      Month: () => d.getMonth() + 1 === v,
    })[k]()));
  };
  for (let t = Math.floor(ms / 60000) * 60000; t >= ms - WINDOW; t -= 60000) {
    if (matches(t)) {
      // Checks run every 5 minutes and can slip; grace would starve a job that is about as frequent.
      for (let gap = 60000; gap <= CHECK_CADENCE; gap += 60000) {
        if (matches(t - gap)) return { fire: t, grace: 0 };
      }
      return { fire: t, grace: GRACE };
    }
  }
  return { fire: null, grace: GRACE };
}

export function mostRecentCalendarFire(schedule, now) {
  return calendarFire(schedule, now).fire;
}

export function disabledMap(text) {
  const s = String(text).trim();
  if (!/^[^{]*\{[\s\S]*\}\s*$/.test(s)) throw new Error('unrecognized print-disabled output');
  const body = s.slice(s.indexOf('{') + 1, s.lastIndexOf('}'));
  const map = new Map();
  for (const line of body.split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^\s*"([^"]+)"\s*=>\s*(true|false|enabled|disabled)\s*;?\s*$/);
    if (!m || map.has(m[1])) throw new Error('unrecognized print-disabled entry');
    map.set(m[1], m[2] === 'true' || m[2] === 'disabled');
  }
  return map;
}

export function atomicState(file, state) {
  const tmp = `${file}.${randomUUID()}.new`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(state));
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
    if (process.platform !== 'win32') {
      const dir = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

export async function readPlist(file, plutil) {
  const r = await plutil(['-convert', 'json', '-o', '-', file]);
  if (r.code !== 0) throw new Error(`plutil failed: ${r.stderr || r.code}`);
  const plist = JSON.parse(r.stdout);
  if (!plist || typeof plist !== 'object' || Array.isArray(plist) || typeof plist.Label !== 'string' || !LABEL.test(plist.Label)) throw new Error('invalid Label or plist');
  return plist;
}

function readState(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { version: 1, calendar: Object.create(null), interval: Object.create(null) }; throw e; }
  const s = JSON.parse(text);
  if (!s || s.version !== 1 || !s.calendar || !s.interval ||
      Array.isArray(s.calendar) || Array.isArray(s.interval) ||
      typeof s.calendar !== 'object' || typeof s.interval !== 'object' ||
      [...Object.values(s.calendar), ...Object.values(s.interval)].some((v) => !Number.isFinite(v))) throw new Error('invalid calendar jobs state');
  return { version: 1, calendar: Object.assign(Object.create(null), s.calendar), interval: Object.assign(Object.create(null), s.interval) };
}

function evidence(plist, now, print) {
  let latest = null;
  for (const key of ['StandardOutPath', 'StandardErrorPath']) {
    if (!own(plist, key)) continue;
    const p = plist[key];
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error(`${key} is not an absolute path`);
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || !Number.isFinite(st.mtimeMs) || st.mtimeMs > now) throw new Error(`${key} has unusable mtime`);
      latest = Math.max(latest ?? -Infinity, st.mtimeMs);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  if (latest !== null) return { at: latest, source: 'output mtime (not proof of a run)' };
  // launchctl normally gives a run count but no timestamp. Never infer a time from that count.
  const m = String(print).match(/^\s*last run = (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s*$/m);
  if (m) {
    const t = Date.parse(m[1]);
    if (Number.isFinite(t) && t <= now) return { at: t, source: 'launchctl timestamp' };
    throw new Error('unusable launchctl last run timestamp');
  }
  return null;
}

// Returns logged decision rows; actionable rows contain a message suitable for realTell.
// dryRun only reads, and cannot reserve a kick. Two checks at once are fine: each reads what was already attempted just before
// it kicks, and a kickstart of a job that is running does nothing.
export async function checkCalendarJobs({
  home = os.homedir(), uid = process.getuid(), now = Date.now(),
  stateDir = path.join(home, 'Library', 'Application Support', 'housesitter', 'calendar-jobs'),
  dryRun = false,
  held = loadConfig().launchd_disabled, // off on purpose; a restart clears launchctl's own disable, so this list decides
  launchctl = (args) => run('/bin/launchctl', args),
  plutil = (args) => run('/usr/bin/plutil', args),
} = {}) {
  now = Number(now);
  if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime()) || !Number.isInteger(uid) || uid < 0) throw new Error('invalid clock or uid');
  if (!dryRun) fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const rows = [];
  const log = (row) => {
    const actionable = ['report', 'kicked', 'kick-failed', 'error', 'invalid', 'scan-error', 'would-kick'].includes(row.action);
    const result = { at: new Date(now).toISOString(), ...row, ...(dryRun ? { dry_run: true } : {}),
      ...(actionable ? { message: `LaunchAgent ${row.label || row.file || 'scan'}: ${row.reason}.${row.evidence_source ? ` Evidence: ${row.evidence_source}.` : ''} Inspect with launchctl print gui/${uid}/${row.label || '<label>'}.` } : {}) };
    if (!dryRun) fs.appendFileSync(path.join(stateDir, 'decisions.jsonl'), `${JSON.stringify(result)}\n`, { mode: 0o600 });
    rows.push(result);
  };
  const stateFile = path.join(stateDir, 'state.json');
  let state;
  try { state = readState(stateFile); }
  catch (e) { log({ action: 'error', reason: `cannot read state ${stateFile}: ${e.message}; no jobs were kicked` }); return rows; }
  const dir = path.join(home, 'Library', 'LaunchAgents');
  let files;
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.plist')).sort(); }
  catch (e) { log({ action: 'scan-error', reason: `${dir}: ${e.message}` }); return rows; }
  const jobs = [];
  for (const file of files) {
    try {
      jobs.push({ file, plist: await readPlist(path.join(dir, file), plutil) });
    } catch (e) { log({ file, action: 'invalid', reason: String(e.message) }); }
  }
  const counts = new Map();
  for (const { plist } of jobs) counts.set(plist.Label, (counts.get(plist.Label) || 0) + 1);
  for (const { file, plist } of jobs) {
    const label = plist.Label;
    const row = (action, reason, extra = {}) => log({ file, label, action, reason, ...extra });
    try {
      if (counts.get(label) > 1) { row('skipped', 'duplicate label'); continue; }
      if (Array.isArray(held) && held.includes(label)) { row('skipped', 'kept off by launchd_disabled in the config'); continue; }
      if (/["\\]/.test(label)) { row('skipped', 'cannot reliably parse this label in print-disabled output'); continue; }
      if (plist.Disabled !== undefined && typeof plist.Disabled !== 'boolean') throw new Error('invalid Disabled');
      if (plist.RunAtLoad !== undefined && typeof plist.RunAtLoad !== 'boolean') throw new Error('invalid RunAtLoad');
      const hasCalendar = own(plist, 'StartCalendarInterval');
      const hasInterval = own(plist, 'StartInterval');
      if (!hasCalendar && !hasInterval) { row('skipped', 'no calendar or interval schedule'); continue; }
      if (hasCalendar && hasInterval) { row('skipped', 'both schedules: cannot attribute a run to either'); continue; }
      const calendar = hasCalendar ? calendarFire(plist.StartCalendarInterval, now) : null;
      const fire = calendar?.fire ?? null;
      const interval = hasInterval ? plist.StartInterval * 1000 : null;
      if (hasInterval && (!Number.isSafeInteger(plist.StartInterval) || plist.StartInterval <= 0 || !Number.isSafeInteger(interval))) throw new Error('invalid StartInterval');
      if (hasCalendar && fire === null) { row('skipped', 'no calendar fire within 26 hours'); continue; }
      const target = `gui/${uid}/${label}`;
      const status = async () => {
        const off = await launchctl(['print-disabled', `gui/${uid}`]);
        if (off.code !== 0) throw new Error('print-disabled failed');
        const disabled = disabledMap(off.stdout);
        if (disabled.get(label) ?? plist.Disabled ?? false) return { why: 'disabled' };
        const r = await launchctl(['print', target]);
        if (r.code !== 0) return { why: 'not loaded or launchctl print failed' };
        const a = parseAgent(r.stdout);
        if (!a.loaded) return { why: 'unrecognized launchctl state' };
        const m = String(r.stdout).match(/^\tstate = ([^\r\n]+)\s*$/m);
        if (!m || !['waiting', 'exited', 'not running', 'running'].includes(m[1].trim())) return { why: 'unrecognized launchctl state' };
        if (a.running || a.pid !== null) return { why: 'running or pid present' };
        return { print: r.stdout };
      };
      const first = await status();
      if (first.why) { row('skipped', first.why); continue; }
      const ev = evidence(plist, now, first.print);
      if (!ev) { row('report', 'no timestamped evidence; launchctl runs without timestamps do not establish a run time'); continue; }
      const info = { evidence_at: new Date(ev.at).toISOString(), evidence_source: ev.source, ...(hasCalendar ? { fire_at: new Date(fire).toISOString() } : {}) };
      if (hasCalendar && ev.at >= fire) { row('ok', 'output or timestamp at or after fire; output mtime is imperfect evidence', info); continue; }
      if (hasInterval && now - ev.at <= 2 * interval) { row('ok', 'evidence is not older than twice the interval', info); continue; }
      if (hasInterval && plist.RunAtLoad) { row('report', 'interval evidence is older than twice the interval; RunAtLoad prevents a kick', info); continue; }
      if (hasCalendar && now - fire < calendar.grace) { row('deferred', `waiting ${calendar.grace / 1000} seconds after the scheduled fire for launchd to start naturally`, { ...info, grace_ms: calendar.grace }); continue; }
      const key = hasCalendar ? fire : ev.at;
      const attempted = () => { const r = hasCalendar ? state.calendar : state.interval; return own(r, label) && key <= r[label]; };
      if (attempted()) { row('skipped', 'already attempted for this fire or evidence', info); continue; }
      const second = await status();
      if (second.why) { row('skipped', `recheck: ${second.why}`, info); continue; }
      const fresh = evidence(plist, now, second.print);
      if (!fresh || fresh.at !== ev.at || fresh.source !== ev.source) { row('skipped', 'evidence changed on recheck', info); continue; }
      if (dryRun) { row('would-kick', 'would kickstart for a missed schedule inferred from imperfect evidence; execution is not proven', info); continue; }
      state = readState(stateFile);
      if (attempted()) { row('skipped', 'another check attempted it just now', info); continue; }
      // Persist intent before launchctl: a crash or ambiguous failure must never cause a duplicate kick.
      (hasCalendar ? state.calendar : state.interval)[label] = key;
      atomicState(stateFile, state);
      row('attempting', 'missed schedule inferred from imperfect evidence; kickstart not yet confirmed', info);
      const kicked = await launchctl(['kickstart', target]);
      row(kicked.code === 0 ? 'kicked' : 'kick-failed', kicked.code === 0 ? 'kickstart accepted; execution not verified' : `kickstart failed or uncertain: ${kicked.stderr || kicked.code}`, info);
    } catch (e) { row('error', String(e.message)); }
  }
  if (!files.length) log({ action: 'skipped', reason: 'no LaunchAgent plists' });
  return rows;
}
