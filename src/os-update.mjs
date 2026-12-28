// `housesitter restart-copilot --os-updates`: a Mac's macOS updates, and what its management says is wrong with it. launchd runs
// one pass every 5 minutes, with no administrator rights and no model turns.
//
// The Mac's agent is asked to put it right as soon as it shows, never at the install deadline: management can mark a Mac
// non-compliant days before that. The agent installs it, because `softwareupdate --install` on Apple
// silicon needs the volume owner's password in every run. The agent uses System Settings instead, which asks for it too; the sitter types its copy.
//
//   1. Look, read-only: `softwareupdate -l` (at most every hour), the automatic-update settings, the enforcement declaration
//      softwareupdated logs (its deadline and version), and Company Portal's own log (its verdict and each failing item).
//   2. Anything to fix: ask the agent, once, and again each day it is still there.
//   3. `--now`, which the agent runs: ask every working session to say READY or DEFER (work committed and pushed), write the
//      sessions that are owed a resume to owed-resume.json, arm the Apple Account re-prompt fill for this boot
//      (`apple-account <mac> --expect-reboot`), record that the reboot is planned, and tell the agent to restart. The app keeps running.
//      If macOS acts first, the same safe point runs by itself: 90 minutes before an enforced deadline; in the quiet hours
//      (02:00 to 05:00, Mac idle 20 minutes) once macOS has queued the update for tonight, or has it downloaded past its deadline;
//      or when softwareupdated shows the install starting.
//   4. Hold until the reboot (the marker is refreshed so the prompt fill stays armed) or until the window is over; if the Mac
//      did not restart, stand down: the sessions are told to carry on and nothing stays armed or owed.
//   5. After the reboot, launchd starts every job again, the heartbeat tells the agent once why the Mac was away, and the resume
//      watcher opens the app and resumes the owed sessions. Where the app reopens its own (keep_app_open), this pass tells the
//      agent which of them did nothing since.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appGeneration, appRestores, cancelText, plan, realDeps, restart, sendTo, stateDir, tookTurnSince } from './copilot-app.mjs';
import * as Apple from './apple-account.mjs';
import { hhmm, iso, readJson, realTell, run, writeJson } from './recovery.mjs';

export const OS = {
  windowStart: 2, windowEnd: 5, // local hours: 02:00 up to 05:00
  idle: 20 * 60000, // nobody has touched the Mac for this long (the overnight trigger only)
  recheck: 3600000, // how often softwareupdate -l is asked: an update can be offered minutes after the last look
  lead: 90 * 60000, // the safe point starts this long before an enforcement deadline
  settleMax: 60 * 60000, // the longest the sessions are waited for
  afterDeadline: 30 * 60000, // hold this long past the deadline for macOS to restart
  manualWait: 20 * 60000, // --now: how long to wait for a person to restart the Mac
  minHold: 10 * 60000, // the overnight hold lasts until the window ends, but at least this long and at most maxHold
  maxHold: 3 * 3600000,
  imminentWithin: 12 * 60000, // an install seen starting in the log this recently counts
  reask: 24 * 3600000, // what is still wrong is asked about again after this long
  verdict: 6 * 3600000, // how old Company Portal's last answer may be before it is opened for a new one
  reopen: 10 * 60000, // after a restart, or the app's start, leave Company Portal and the app's own sessions this long
  relook: 60000, // while holding, read the install log this often
  rearm: 30 * 60000, // refresh the Apple Account marker this often while holding
};

const PORTAL = 'com.microsoft.CompanyPortalMac';

// ---------- pure ----------

// `softwareupdate -l`: the updates it lists, and whether each restarts the Mac.
export function parseUpdates(text) {
  const out = [];
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*\* (?:Label:\s*)?(.+?)\s*$/);
    if (!m) continue;
    const detail = lines.slice(i + 1, i + 3).join(' ');
    const title = (detail.match(/Title:\s*([^,]+?),/) || [])[1] || m[1];
    out.push({ label: m[1], title, version: (detail.match(/Version:\s*([^,]+?),/) || [])[1] || null, restart: /Action:\s*restart/i.test(detail) || (!/Action:/i.test(detail) && /macOS/i.test(title)), recommended: /Recommended:\s*YES/i.test(detail) });
  }
  return out;
}

// /Library/Preferences/com.apple.SoftwareUpdate as JSON (world-readable): what macOS will do by itself.
export function parseNative(prefs) {
  const p = prefs || {};
  const on = (k) => p[k] === 1 || p[k] === true;
  return { check: p.AutomaticCheckEnabled === undefined ? true : on('AutomaticCheckEnabled'), download: on('AutomaticDownload'), install: on('AutomaticallyInstallMacOSUpdates'), critical: on('CriticalUpdateInstall'), scheduled: Object.keys(p.FirstInstallTonightDateDictionary || {}), installed: Object.keys(p.InstallDateDictionary || {}) };
}

// `defaults read` of the same file, as an object: the 0/1 settings, and the keys of the dictionaries (their dates are not JSON).
export function parseDefaults(text) {
  const o = {};
  for (const m of String(text).matchAll(/^ {4}(\w+) = (\d+);$/gm)) o[m[1]] = Number(m[2]);
  for (const m of String(text).matchAll(/^ {4}(\w+) = +\{\n([\s\S]*?)^ {4}\};$/gm)) o[m[1]] = Object.fromEntries([...m[2].matchAll(/^ {8}"?([^"=\n]+?)"? = /gm)].map((k) => [k[1], true]));
  return o;
}

// softwareupdated logs the declaration a management server enforces:
//   ...|EnforcedInstallDate:2026-11-21T00:00:00|VersionString:27.2.1|... (local time, no zone)
export function parseEnforced(text) {
  let best = null;
  for (const m of String(text).matchAll(/EnforcedInstallDate:(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:?\d\d)?)\|VersionString:([^|)]+)/g)) {
    const at = Date.parse(m[1]);
    if (!Number.isNaN(at)) best = { at, version: m[2].trim(), date: m[1] };
  }
  return best;
}

// The install starting: softwareupdated and the notification manager name the state they are in.
export const INSTALLING = /SUMacControllerProgressState(?:Apply|Install|Restart|Reboot)\w*|SUMAC_PHASE_(?:APPLY|INSTALL|RESTART)\w*|will restart in \d+|restart(?:ing)? in \d+ (?:min|sec)/i;

export const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// What to do now about the pending update. `x`: { update, native, enforced, state, now, hour, idleMs, imminent, force }.
// run: { action: 'run', code, key, until, hold, why }: the safe point, held until `until` (ms), and at least `hold` after the
// sessions settle, which can take longer than the whole window.
export function decide({ update, native = {}, enforced = null, state = {}, now, hour, idleMs = null, imminent = false, force = false, t = OS }) {
  if (!update) return { action: 'none', code: 'nothing-pending', why: 'no update that restarts the Mac is waiting' };
  if (state.completed?.label === update.label) return { action: 'none', code: 'done', why: `${update.label} was installed at ${state.completed.at}` };
  const ours = enforced && (!update.version || enforced.version === update.version) ? enforced : null;
  const seen = (key) => state.safe?.key === key;
  if (force) return { action: 'run', code: 'manual', key: `manual:${now}`, until: now + t.manualWait, hold: t.manualWait, why: 'asked to' };
  if (imminent && !(state.safe && now - Date.parse(state.safe.at) < t.imminentWithin)) return { action: 'run', code: 'imminent', key: `imminent:${update.label}`, until: now + t.imminentWithin, hold: t.imminentWithin, why: 'softwareupdated shows the install starting' };
  if (ours && now >= ours.at - t.lead && now < ours.at + t.afterDeadline && !seen(`deadline:${update.label}`)) return { action: 'run', code: 'deadline', key: `deadline:${update.label}`, until: ours.at + t.afterDeadline, why: `the enforced install deadline is ${ours.date}` };
  const quiet = hour >= t.windowStart && hour < t.windowEnd;
  const late = ours && now >= ours.at && state.stage === 'staged'; // macOS forces a late one at any hour, without queueing it
  if (((native.install && state.tonight) || late) && quiet && idleMs != null && idleMs >= t.idle && !seen(`night:${update.label}:${dayOf(now)}`)) {
    const end = new Date(now); end.setHours(t.windowEnd, 0, 0, 0);
    return { action: 'run', code: 'night', key: `night:${update.label}:${dayOf(now)}`, until: Math.min(Math.max(end.getTime(), now + t.minHold), now + t.maxHold), hold: t.minHold, why: late ? `the enforced install deadline ${ours.date} has passed` : 'macOS has queued the update to install tonight' };
  }
  const early = ours && now < ours.at - t.lead;
  return { action: 'hold', code: early ? 'before-deadline' : 'waiting', why: `the agent is asked to install it; ${early ? `if it is still here at ${hhmm(ours.at - t.lead)} on ${dayOf(ours.at - t.lead)}, the safe point runs before the deadline ${ours.date}` : 'if macOS starts first, the safe point runs then'}` };
}

// Company Portal logs each answer from management as one line that holds every device its person has enrolled, so this Mac is
// picked out by its serial number. The last answer: { at, ok, items: ["title: description"] }, or null.
export function parseCompliance(log, serial) {
  let last = null;
  for (const line of serial ? String(log).split('\n') : []) {
    const d = line.split('CommonFramework.DeviceDTO(').find((x) => x.includes(`serialNumber: Optional("${serial}")`));
    const state = d && (/ComplianceStateDTO\.(\w+)/.exec(d) || [])[1];
    const items = d ? d.split('ComplianceIssueDTO(').slice(1).map((x) => ['title', 'description'].map((k) => (new RegExp(`\\b${k}: Optional\\("(.*?)"\\)`).exec(x) || [])[1]).filter(Boolean).join(': ')).filter(Boolean) : [];
    if (state) last = /^(notC|c)ompliant$/.test(state) ? { at: Date.parse(`${line.slice(0, 19).replace(' ', 'T')}Z`), ok: state === 'compliant', items } : null;
  }
  return last;
}

const sameMajor = (a, b) => !a || !b || a.split('.')[0] === b.split('.')[0];

// What the agent is asked to do about it, or null. A new major macOS is a person's choice until management requires it.
export function askText({ update, enforced, compliance, unread = null, version, now }) {
  const due = dueOf({ update, enforced });
  const bad = compliance && !compliance.ok ? compliance : null;
  const install = update && (due || sameMajor(update.version, version));
  if (!install && !bad && !unread) return null;
  return [
    bad && `This Mac's management says it is not compliant (Company Portal, ${iso(bad.at)}):\n${bad.items.map((i) => `- ${i}`).join('\n') || '- it gives no reason'}`,
    install && `${update.title} is waiting${due ? `, and this Mac's management requires it (${enforced.at <= now ? `the deadline, ${due} local time, has passed` : `it restarts the Mac itself at ${due}, local time`})` : ''}. Install it now, unless a person is using the Mac: don't wait for a deadline, because the Mac can be marked non-compliant before it.\n1. Run: housesitter restart-copilot --os-updates --now --why "install ${update.title}". It brings every working session to a safe point, which can take an hour, and tells you when to restart.\n2. Then press Restart Now (or Update Now) in System Settings > General > Software Update. macOS asks for the Mac's password: have the sitter type its copy (sitter_type_secret, name "mac"); never type it yourself.\n3. The Mac can restart more than once and come back locked. The sitter unlocks it if it was taught that lock screen; if it stays locked, read the screen with housesitter look.`,
    bad && `Put each item right${install ? ' (the update may clear only its own)' : ''}, then press Check Status in Company Portal and read every item again: it is done when Company Portal says compliant. Then quit Company Portal. If only IT can change an item, tell the person who looks after this Mac, in the item's exact words.`,
    unread && `Housesitter can't tell whether this Mac's management calls it compliant: Company Portal has given no answer since ${unread}. When nobody is using the Mac, open Company Portal, press Check Status and read what it says. If it says the Mac is not compliant, put each item right. If it asks for a sign-in only a person can do, tell the person who looks after this Mac. Then quit Company Portal.`,
  ].filter(Boolean).join('\n\n');
}

// The last `ms` of the install log, by the local time each entry starts with; `whole` says the log goes back that far.
export function logSince(log, now, ms) {
  const from = new Date(now - ms - new Date(now).getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ');
  let at = 0, whole = false;
  for (const line of String(log).split('\n')) {
    if (/^\d{4}-\d\d-\d\d \d\d:/.test(line)) { if (line.slice(0, 19) >= from) return { text: String(log).slice(at), whole }; whole = true; }
    at += line.length + 1;
  }
  return { text: '', whole };
}

// How far this update has got: null (offered only), 'downloading' or 'staged'. Only entries that name its build count, so
// another product's download does not. The install itself is not here: macOS logs out this job's session about a minute
// before the restart, so it could never be told from this Mac.
export function updateStage(log, update) {
  const build = (/-(\w+)$/.exec(update?.label || '') || [])[1];
  if (!build) return null;
  if (String(log).includes(`AutoUpdate enabled for MSU_UPDATE_${build}_`)) return 'staged';
  return new RegExp(`Selected product to download:.*MSU_UPDATE_${build}_`).test(log) ? 'downloading' : null;
}

// Whether macOS plans to install this update tonight: true once softwareupdated queues it, false once it takes it off, null when
// the log doesn't say. Being downloaded is not enough: the mini had 27.3 downloaded for 6 nights, never queued,
// and it was installed at the deadline.
export function queuedTonight(log, update) {
  const build = (/-(\w+)$/.exec(update?.label || '') || [])[1];
  const last = build && [...String(log).matchAll(new RegExp(`SUOSUInstallTonightManager: (Queued|Removing queued) .*\\b${build}\\b`, 'g'))].at(-1);
  return last ? last[1] === 'Queued' : null;
}

const dueOf = ({ update, enforced }) => (enforced && (!update.version || enforced.version === update.version) ? enforced.date : null);

// What --status says of it, from the update job's own last look.
export function readOs(dir, now = Date.now()) {
  const st = readJson(path.join(dir, 'os-update.json'), null);
  if (!st?.checked_at) return null;
  const pending = st.pending && st.completed?.label !== st.pending.label ? { label: st.pending.label, version: st.pending.version } : null;
  const enforced = pending && st.enforced && st.enforced.at > now && (!pending.version || st.enforced.version === pending.version) ? st.enforced.date : null;
  return { checked_at: st.checked_at, age_s: Math.round((now - Date.parse(st.checked_at)) / 1000), pending, enforced, installs_itself: pending ? st.native?.install ?? null : null, stage: pending ? st.stage || 'offered' : null, compliance: st.compliance || null, verdict_tried: st.verdict_tried || null };
}
export function renderOs(o) {
  const c = o?.compliance;
  return `${renderUpdate(o)}${c ? `\nmanagement: ${c.ok ? 'compliant' : `NOT COMPLIANT: ${c.items.join('; ')}`} (Company Portal, ${iso(c.at)})` : o?.verdict_tried ? `\nmanagement: unknown; Company Portal gave no new answer (tried ${o.verdict_tried})` : ''}`;
}
function renderUpdate(o) {
  if (!o) return 'macOS update: not checked yet (restart-copilot --install-recovery)';
  const age = `checked ${Math.round(o.age_s / 60)} min ago${o.age_s > 2 * OS.recheck / 1000 ? ', STALE' : ''}`;
  if (!o.pending) return `macOS update: none waiting (${age})`;
  return `macOS update: ${o.pending.label} is ${{ downloading: 'WAITING, its download has started', staged: 'DOWNLOADED and ready to install' }[o.stage] || 'WAITING'}; ${o.enforced ? `management restarts this Mac for it at ${o.enforced}` : 'no enforced date'}; ${o.installs_itself ? 'macOS may also install it by itself overnight' : o.installs_itself === false ? 'overnight installs are off' : 'whether macOS installs it by itself is unknown'} (${age})`;
}

// ---------- the Mac ----------

// listing: a saved `softwareupdate -l` to read instead of asking (a rehearsal of the whole flow with --dry-run).
export function realOsDeps({ home = os.homedir(), copilotHome, hackamore, state = stateDir(home), bin, node = process.execPath, mac = 'mini', listing = null } = {}) {
  const base = realDeps({ copilotHome, hackamore, state });
  const file = path.join(state, 'os-update.json');
  const d = {
    ...base,
    state, bin, node, mac,
    readState: () => readJson(file, {}),
    writeState: (o) => writeJson(file, o),
    tell: realTell({ state, home, notice: null }),
    status: (o) => { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(path.join(state, 'status.json'), JSON.stringify(o)); },
    lastWrite: (o) => { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(path.join(state, 'last.json'), JSON.stringify(o, null, 2)); },
    listUpdates: async () => {
      if (listing) { try { return { ok: true, text: fs.readFileSync(listing, 'utf8') }; } catch (e) { return { ok: false, text: String(e.message) }; } }
      const r = await run('/usr/sbin/softwareupdate', ['-l'], { timeoutMs: 180000 });
      return { ok: r.code === 0, text: r.stdout + r.stderr };
    },
    native: async () => parseNative(parseDefaults((await run('/usr/bin/defaults', ['read', '/Library/Preferences/com.apple.SoftwareUpdate'])).stdout)),
    version: async () => (await run('/usr/bin/sw_vers', ['-productVersion'])).stdout.trim(),
    // Company Portal's last answer; given `since`, a newer one. It asks management when it starts, so it is started and closed again,
    // only while nobody is at the Mac. Its window must stay visible: hidden at the start, it never asks (five starts out of five, 24 December).
    // Undefined: it was not started.
    compliance: async (since) => {
      const dir = path.join(home, 'Library', 'Logs', 'Company Portal');
      const serial = ((await run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])).stdout.match(/"IOPlatformSerialNumber" = "([^"]+)"/) || [])[1];
      const read = () => { try { return parseCompliance(fs.readdirSync(dir).sort().slice(-2).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n'), serial); } catch { return null; } };
      let c = read();
      if (!since) return c;
      if (!fs.existsSync('/Applications/Company Portal.app') || !(await d.idleMs() >= OS.idle)) return undefined;
      const quit = () => run('/usr/bin/pkill', ['-x', 'Company Portal']);
      if ((await quit()).code === 0) await base.sleep(2000);
      await run('/usr/bin/open', ['-gj', '-b', PORTAL]);
      for (let i = 0; i < 60 && !(c?.at >= since); i++) { await base.sleep(2000); c = read(); }
      await quit();
      return c;
    },
    installLog: () => { try { return fs.readFileSync('/var/log/install.log', 'utf8'); } catch { return ''; } },
    imminent: async (withinMs) => INSTALLING.test((await run('/usr/bin/log', ['show', '--last', `${Math.ceil(withinMs / 60000)}m`, '--style', 'compact', '--predicate', '(process == "softwareupdated" OR process == "SoftwareUpdateNotificationManager" OR process == "softwareupdate_notify_agent")'], { timeoutMs: 60000 })).stdout),
    idleMs: async () => { const m = (await run('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { timeoutMs: 10000 })).stdout.match(/"HIDIdleTime" = (\d+)/); return m ? Math.round(Number(m[1]) / 1e6) : null; },
    expectReboot: (why) => Apple.expectReboot({ why, home }),
    bootTime: async () => { const m = (await run('/usr/sbin/sysctl', ['-n', 'kern.boottime'])).stdout.match(/sec = (\d+)/); return m ? Number(m[1]) * 1000 : null; },
  };
  return d;
}

// ---------- the pass ----------

export async function pass(opts, deps, say = () => {}) {
  const t = { ...OS, ...(opts.os || {}) };
  const now = deps.now();
  const out = (m) => say(`${iso(deps.now())} os-updates${opts.dry_run ? ' (dry run)' : ''}: ${m}`);
  const st = deps.readState() || {};
  const save = (extra = {}) => { if (!opts.dry_run) deps.writeState({ ...st, ...extra }); };

  const boot = opts.force ? null : await deps.bootTime();

  // After a planned reboot. (Whether every job came back is after-boot.mjs's to say.)
  if (st.reboot && !st.verified && boot > Date.parse(st.reboot.at)) {
    out(`the Mac restarted at ${hhmm(boot)} for ${st.reboot.label}`);
    st.completed = { label: st.reboot.label, at: iso(boot) }; st.pending = null; st.verified = { at: iso(boot), label: st.reboot.label };
    save();
    // The run that waited for this ended with the Mac.
    if (!opts.dry_run) deps.status({ state: 'done', step: `the Mac restarted for ${st.reboot.label}`, started: st.reboot.at, updated: iso(now) });
  }
  // The resume watcher is off where the app reopens its own sessions, and the app does not start a turn that was stopped.
  const owed = !(st.reboot && !st.verified) && appRestores(deps) ? deps.owed?.get() || [] : [];
  const app = owed.length ? await appGeneration(opts, deps) : {};
  if (app.main && now - (app.startedAt || now) >= t.reopen) {
    const idle = owed.filter((id) => !tookTurnSince(deps.history(id).lines, app.startedAt));
    const ask = idle.length ? `${idle.length === 1 ? 'This session was' : 'These sessions were'} working before the GitHub Copilot app last stopped, and did nothing since it opened again at ${hhmm(app.startedAt)}: ${idle.join(', ')}. Read how each one ended. For those with work left, run this once, with one --also for each: housesitter restart-copilot --resume-only ${idle.map((id) => `--also ${id}`).join(' ')}` : null;
    if (opts.dry_run) { if (ask) out(`would tell the agent:\n${ask}`); } else if (!ask || (await deps.tell(ask))?.ok !== false) deps.owed.clear();
  }

  // Look, read-only, and again after any restart: what is pending, what macOS will do by itself, and the deadline a management server enforces.
  if (!st.checked_at || now - Date.parse(st.checked_at) >= t.recheck || opts.force || boot > Date.parse(st.checked_at)) {
    const r = await deps.listUpdates();
    if (r.ok) {
      const found = parseUpdates(r.text).filter((u) => u.restart);
      if (found.some((u) => u.label === st.completed?.label)) st.completed = null; // the Mac restarted, but the update is still offered: it was not installed
      // A new major macOS is listed beside the update to the one this Mac runs, which comes first.
      const version = found.length > 1 ? await deps.version() : null;
      st.pending = found.find((u) => sameMajor(u.version, version)) || found[0] || null; st.checked_at = iso(now);
      out(found.length ? `pending: ${found.map((u) => u.label).join(', ')}` : 'no update that restarts the Mac is pending');
    } else out(`softwareupdate -l failed: ${r.text.slice(0, 160)}`);
    save();
  }
  if (!opts.force) {
    // An answer from before the last restart may be about what that restart fixed. Just after one the Mac is too busy for Company Portal to sign in.
    const from = Math.max(now - t.verdict, boot || 0);
    let c = await deps.compliance();
    if (!(c?.at >= from) && !opts.dry_run && !(Date.parse(st.verdict_tried) >= from) && now - (boot || 0) >= t.reopen) {
      const fresh = await deps.compliance(from);
      if (fresh !== undefined) { c = fresh; st.verdict_tried = iso(now); st.unread_since ||= st.verdict_tried; }
    }
    st.compliance = c?.at >= from ? c : null;
    if (st.compliance) st.unread_since = null;
    save();
  }
  const update = st.pending || null;
  const native = update ? await deps.native() : null;
  if (native && st.native?.install !== native.install) { st.native = { install: native.install }; save(); }
  // What the install log says now.
  const look = async () => {
    const log = deps.installLog();
    // softwareupdated repeats the deadline all day, so one it stopped writing 2 days ago is gone. A log that was just rotated, or has nothing from softwareupdated, proves nothing.
    const recent = logSince(log, deps.now(), 2 * 86400000);
    const e = parseEnforced(recent.text);
    if (e) st.enforced = { at: e.at, version: e.version, date: e.date }; else if (recent.whole && /softwareupdated\[/.test(recent.text)) st.enforced = null;
    // A queue entry lapses within 2 days. A log that was just rotated keeps what the last look saw.
    st.tonight = queuedTonight(recent.text, update) ?? (!recent.whole && st.stage_of === update.label && st.tonight === true);
    st.stage = updateStage(log, update) || (st.stage_of === update.label ? st.stage : null) || null; st.stage_of = update.label;
    save();
  };
  if (update) await look();
  const enforced = update ? st.enforced || null : null;
  // While the Mac is at a safe point for its restart there is nothing to ask; a marker nobody cleared stops counting.
  const restarting = st.reboot && !st.verified && now - Date.parse(st.reboot.at) < t.maxHold;
  const unread = st.unread_since && now - Date.parse(st.unread_since) >= t.reask ? st.unread_since : null;
  const ask = opts.force || restarting ? null : askText({ update: st.completed?.label === update?.label ? null : update, enforced, compliance: st.compliance, unread, version: await deps.version(), now });
  const about = [update?.label, ...(st.compliance?.items || []), unread && 'no answer from Company Portal'].filter(Boolean);
  // A restart ends the turn that was asked, so what it left undone is asked again.
  const last = st.asked && now - Date.parse(st.asked.at) < t.reask && Date.parse(st.asked.at) >= (boot || 0) ? st.asked : null;
  if (ask && !(last && about.every((x) => last.about.includes(x)))) {
    if (opts.dry_run) out(`would ask the agent:\n${ask}`);
    else {
      // Saved first: the agent can start --now, which reads this, before `tell` returns. One that could not be sent is tried again.
      const before = st.asked;
      st.asked = { about: [...new Set([...(last?.about || []), ...about])], at: iso(now) }; save();
      if ((await deps.tell(ask))?.ok === false) { st.asked = before; save(); } else out('asked the agent to put it right');
    }
  }
  const hour = deps.hour ? deps.hour() : new Date(now).getHours();
  const imminent = update && !opts.force ? await deps.imminent(t.imminentWithin) : false;
  const d = decide({ update, native: native || {}, enforced, state: st, now, hour, idleMs: update ? await deps.idleMs() : null, imminent, force: Boolean(opts.force), t });
  const res = { decision: d, update, native, enforced };
  if (d.action !== 'run') { out(`${d.action} (${d.code}): ${d.why}`); return res; }
  if (opts.dry_run) { const p = await plan({ ...opts, resume: true, safe_point: true }, deps).catch(() => null); out(`would run the safe point for ${update.label} (${d.code}: ${d.why})${p ? `: ask ${p.sessions.busy} working session(s) to say READY or DEFER, arm the Apple Account prompt, hold until ${hhmm(d.until)}, resume them after the reboot` : ''}`); return { ...res, would: true }; }

  // The safe point: the proven settle step of restart-copilot, with the app left running.
  const why = `a macOS update (${update.version || update.title}) that macOS installs by itself`;
  let asked = [];
  let safeAt = null;
  const appKey = async () => (await appGeneration(opts, deps)).key || null;
  let askedIn = null;
  const hold = async ({ before, asked: a, step, heartbeat }) => {
    asked = a || [];
    askedIn = await appKey();
    deps.owed?.set(before.filter((s) => s.state === 'busy').map((s) => s.id), `the reboot for ${why}`);
    safeAt = iso(deps.now());
    Object.assign(st, { reboot: { at: safeAt, label: update.label, planned: true, trigger: d.code }, verified: null, safe: { key: d.key, label: update.label, at: safeAt, outcome: 'holding' } });
    save(); // into st too: the looks taken while holding save it again
    deps.expectReboot?.(`the ${why} reboot`);
    if (d.code === 'manual') await deps.tell(`Ready for the restart: every working session is at a safe point. Install ${update.title || update.label} now: press Restart Now (or Update Now) in System Settings > General > Software Update. macOS asks for the Mac's password there: the sitter types its copy (sitter_type_secret, name "mac"). ${appRestores(deps) ? 'Ten minutes after the app is back I name any session that did not carry on' : 'The sessions resume by themselves afterwards'}. If it has not restarted within ${Math.round(t.manualWait / 60000)} minutes I stand down.`);
    const until = Math.max(d.until, deps.now() + (d.hold || 0));
    const waiting = `holding until ${hhmm(until)} for the Mac to restart`;
    step(waiting);
    out(`safe point reached (${d.code}); holding until ${hhmm(until)} for the Mac to restart`);
    for (let armed = deps.now(), looked = armed, lastBeat = armed; deps.now() < until;) {
      await deps.sleep(10000);
      if (deps.now() - lastBeat >= 60000) { lastBeat = deps.now(); heartbeat(waiting); }
      if (deps.now() - looked >= t.relook) { looked = deps.now(); await look(); }
      if (deps.now() - armed >= t.rearm) { armed = deps.now(); deps.expectReboot?.(`the ${why} reboot`); }
    }
  };
  const report = await restart({ ...opts, resume: true, why, what: 'the Mac restarts', safe_point: hold, t: { ...(opts.t || {}), settleMax: t.settleMax } }, deps, (m) => out(m));
  if (report.safe_point) {
    // The Mac is still up: stand down. Nothing stays armed or owed, and the sessions that stopped for the safe point carry on.
    // An app that stopped meanwhile took those turns with it; a message now would only load them again.
    const told = appRestores(deps) && askedIn !== await appKey() ? [] : await Promise.all(asked.map((x) => sendTo(deps, x.id, cancelText({ why }), 30000)));
    deps.owed?.clear?.();
    st.reboot = null; st.safe = { key: d.key, label: update.label, at: safeAt || iso(deps.now()), outcome: 'stood-down' };
    save({ reboot: null, safe: st.safe });
    out(`the Mac did not restart; stood down and told ${told.filter((r) => r.ok).length} of ${asked.length} session(s) to carry on`);
  }
  deps.lastWrite?.(report);
  return { ...res, report };
}

export const renderPass = (r) => `${r.decision.action.toUpperCase()} (${r.decision.code}): ${r.decision.why}${r.update ? `\n  pending: ${r.update.label}` : ''}${r.native ? `\n  macOS: automatic download ${r.native.download ? 'on' : 'off'}, install ${r.native.install ? 'on' : 'off'}, critical ${r.native.critical ? 'on' : 'off'}` : ''}${r.enforced ? `\n  enforced: ${r.enforced.version} by ${r.enforced.date}` : ''}`;

