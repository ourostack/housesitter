// `housesitter restart-copilot --os-updates`: macOS installs its own updates; housesitter coordinates around them, with no
// administrator rights. launchd runs one pass every 5 minutes, with no model turns.
//
// Why not install it ourselves: on Apple silicon `softwareupdate --install` of a macOS update needs the volume owner's
// credentials passed in every run, so no sudoers rule can make it unattended. macOS does it natively instead: "Install
// macOS updates" (com.apple.SoftwareUpdate AutomaticallyInstallMacOSUpdates), and, on a managed Mac, an enforcement
// declaration with an install deadline (EnforcedInstallDate). Both are readable without admin rights.
//
//   1. Look, read-only: `softwareupdate -l` (at most every hour), the automatic-update settings, and the enforcement
//      declaration softwareupdated logs (its deadline and version).
//   2. When macOS is about to act, run the safe point: ask every working session to say READY or DEFER (work committed
//      and pushed), write the sessions that are owed a resume to owed-resume.json, arm the Apple Account re-prompt fill
//      for this boot (`apple-account <mac> --expect-reboot`) and record that the reboot is planned. The app keeps running.
//      "About to act" is: the enforcement deadline less 90 minutes; the quiet hours (02:00 to 05:00, Mac idle 20 minutes)
//      once macOS has queued the update for tonight, or has it downloaded past its deadline; or softwareupdated showing the install starting.
//   3. Hold until the reboot (the marker is refreshed so the prompt fill stays armed) or until the window is over; if the Mac
//      did not restart, stand down: the sessions are told to carry on and nothing stays armed or owed.
//   4. After the reboot, launchd starts every job again, the resume watcher opens the app and resumes the owed sessions, the
//      heartbeat tells the agent once why the Mac was away, and this pass checks that our own jobs are loaded.
//
// When automatic install is off and nothing is enforced, it tells the agent once which setting to turn on: that takes the
// administrator's password, so a person does it. `--now` runs the safe point at once and tells the agent to restart the
// Mac, for a person who will do that themselves: it holds 20 minutes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KEEPER_LABEL, appGeneration, appRestores, cancelText, plan, realDeps, restart, sendTo, stateDir } from './copilot-app.mjs';
import * as Apple from './apple-account.mjs';
import { loadConfig } from './config.mjs';
import { AGENTS, agentPath, hhmm, iso, readJson, realTell, run, writeJson } from './recovery.mjs';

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
  relook: 60000, // while holding, read the install log this often
  rearm: 30 * 60000, // refresh the Apple Account marker this often while holding
};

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
// run: { action: 'run', code, key, until, why }: the safe point, held until `until` (ms).
export function decide({ update, native = {}, enforced = null, state = {}, now, hour, idleMs = null, imminent = false, force = false, t = OS }) {
  if (!update) return { action: 'none', code: 'nothing-pending', why: 'no update that restarts the Mac is waiting' };
  if (state.completed?.label === update.label) return { action: 'none', code: 'done', why: `${update.label} was installed at ${state.completed.at}` };
  const ours = enforced && (!update.version || enforced.version === update.version) ? enforced : null;
  const seen = (key) => state.safe?.key === key;
  if (force) return { action: 'run', code: 'manual', key: `manual:${now}`, until: now + t.manualWait, why: 'asked to' };
  if (imminent && !(state.safe && now - Date.parse(state.safe.at) < t.imminentWithin)) return { action: 'run', code: 'imminent', key: `imminent:${update.label}`, until: now + t.imminentWithin, why: 'softwareupdated shows the install starting' };
  if (ours && now >= ours.at - t.lead && now < ours.at + t.afterDeadline && !seen(`deadline:${update.label}`)) return { action: 'run', code: 'deadline', key: `deadline:${update.label}`, until: ours.at + t.afterDeadline, why: `the enforced install deadline is ${ours.date}` };
  const quiet = hour >= t.windowStart && hour < t.windowEnd;
  if (!ours && !native.install) return { action: 'native-off', code: 'automatic-install-off', why: 'automatic macOS installs are off and no deadline is enforced, so nothing will install the update by itself' };
  const late = ours && now >= ours.at && state.stage === 'staged'; // macOS forces a late one at any hour, without queueing it
  if (((native.install && state.tonight) || late) && quiet && idleMs != null && idleMs >= t.idle && !seen(`night:${update.label}:${dayOf(now)}`)) {
    const end = new Date(now); end.setHours(t.windowEnd, 0, 0, 0);
    return { action: 'run', code: 'night', key: `night:${update.label}:${dayOf(now)}`, until: Math.min(Math.max(end.getTime(), now + t.minHold), now + t.maxHold), why: late ? `the enforced install deadline ${ours.date} has passed` : 'macOS has queued the update to install tonight' };
  }
  const when = ours && now < ours.at - t.lead ? `the safe point starts at ${hhmm(ours.at - t.lead)} on ${dayOf(ours.at - t.lead)}, before the deadline ${ours.date}` : native.install ? `waiting for the quiet hours ${String(t.windowStart).padStart(2, '0')}:00 to ${String(t.windowEnd).padStart(2, '0')}:00 with nobody at the Mac once macOS queues the update for tonight, or the install starting` : 'waiting for the install to start';
  return { action: 'hold', code: ours && now < ours.at - t.lead ? 'before-deadline' : 'waiting', why: when };
}

export const nativeOffText = ({ update }) => `macOS ${update.version || update.title} is waiting and nothing will install it by itself: "Install macOS updates" is off and no install deadline is enforced. One step for a person at the Mac, because it takes the administrator's password: System Settings > General > Software Update > the (i) next to Automatic updates > turn on "Install macOS updates". After that macOS installs and restarts on its own, and I get every session to a safe point first and resume them afterwards.`;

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

const dueOf = ({ update, enforced, now }) => (enforced && enforced.at > now && (!update.version || enforced.version === update.version) ? enforced.date : null);

// On a Mac that hosts a factory (keep_app_open) a restart needs somebody there: after one it can wait at a password screen,
// and nothing here can stop macOS without the administrator's password. So the agent hears of every way an update could
// restart it, and at once when it downloads or is ready to install.
export function attendedText({ update, native, enforced, stage, now }) {
  const v = `macOS ${update.version || update.title}`;
  const due = dueOf({ update, enforced, now });
  if (!native.install && !due && !stage) return null;
  const is = { downloading: 'has STARTED DOWNLOADING', staged: 'is DOWNLOADED and ready to install' }[stage] || 'is waiting';
  const how = due ? `The device's management installs it and restarts this Mac at ${due} (its local time)` : native.install ? 'macOS can install it and restart this Mac overnight by itself' : 'Overnight installs are off, so it waits for a person';
  return `${v} ${is}. ${how}. After a restart this Mac can wait at a password screen with the factory down, so arrange an attended install first: ask who looks after this Mac for a time${due ? ' before then' : ''}. At that time run housesitter restart-copilot --os-updates --now, which gets every session to a safe point; then, within 20 minutes, that person installs it in System Settings > General > Software Update.${native.install ? ' To stop overnight installs, a person turns off "Install macOS updates" in System Settings > General > Software Update > Automatic updates; it takes the administrator\'s password.' : ''}`;
}

// What --status says of it, from the update job's own last look.
export function readOs(dir, now = Date.now()) {
  const st = readJson(path.join(dir, 'os-update.json'), null);
  if (!st?.checked_at) return null;
  const pending = st.pending && st.completed?.label !== st.pending.label ? { label: st.pending.label, version: st.pending.version } : null;
  const enforced = pending && st.enforced && st.enforced.at > now && (!pending.version || st.enforced.version === pending.version) ? st.enforced.date : null;
  return { checked_at: st.checked_at, age_s: Math.round((now - Date.parse(st.checked_at)) / 1000), pending, enforced, installs_itself: pending ? st.native?.install ?? null : null, stage: pending ? st.stage || 'offered' : null };
}
export function renderOs(o) {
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
    tell: realTell({ state, home }),
    attended: () => loadConfig().keep_app_open === true,
    status: (o) => { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(path.join(state, 'status.json'), JSON.stringify(o)); },
    lastWrite: (o) => { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(path.join(state, 'last.json'), JSON.stringify(o, null, 2)); },
    listUpdates: async () => {
      if (listing) { try { return { ok: true, text: fs.readFileSync(listing, 'utf8') }; } catch (e) { return { ok: false, text: String(e.message) }; } }
      const r = await run('/usr/sbin/softwareupdate', ['-l'], { timeoutMs: 180000 });
      return { ok: r.code === 0, text: r.stdout + r.stderr };
    },
    native: async () => parseNative(parseDefaults((await run('/usr/bin/defaults', ['read', '/Library/Preferences/com.apple.SoftwareUpdate'])).stdout)),
    installLog: () => { try { return fs.readFileSync('/var/log/install.log', 'utf8'); } catch { return ''; } },
    imminent: async (withinMs) => INSTALLING.test((await run('/usr/bin/log', ['show', '--last', `${Math.ceil(withinMs / 60000)}m`, '--style', 'compact', '--predicate', '(process == "softwareupdated" OR process == "SoftwareUpdateNotificationManager" OR process == "softwareupdate_notify_agent")'], { timeoutMs: 60000 })).stdout),
    idleMs: async () => { const m = (await run('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { timeoutMs: 10000 })).stdout.match(/"HIDIdleTime" = (\d+)/); return m ? Math.round(Number(m[1]) / 1e6) : null; },
    expectReboot: (why) => Apple.expectReboot({ why, home }),
    bootTime: async () => { const m = (await run('/usr/sbin/sysctl', ['-n', 'kern.boottime'])).stdout.match(/sec = (\d+)/); return m ? Number(m[1]) * 1000 : null; },
    loaded: async () => new Set((await run('/bin/launchctl', ['list'])).stdout.split('\n').map((l) => l.split(/\s+/)[2]).filter(Boolean)),
    wantedJobs: () => [...Object.values(AGENTS).map((a) => a.label), KEEPER_LABEL, 'bot.ouro.housesitter.apple-account', 'bot.ouro.housesitter.keep-awake'].filter((l) => fs.existsSync(agentPath(l, home))),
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

  // After a planned reboot: did our own jobs come back?
  if (st.reboot && !st.verified) {
    const boot = await deps.bootTime();
    if (boot && boot > Date.parse(st.reboot.at)) {
      const up = await deps.loaded();
      const missing = deps.wantedJobs().filter((l) => !up.has(l));
      const rec = { at: iso(boot), label: st.reboot.label, missing };
      out(`the Mac restarted at ${hhmm(boot)} for ${st.reboot.label}; jobs ${missing.length ? `NOT loaded: ${missing.join(', ')}` : 'all loaded'}`);
      if (!opts.dry_run && missing.length) await deps.tell(`After the macOS update (${st.reboot.label}) these of my launchd jobs did not come back by themselves: ${missing.join(', ')}. Everything else did. Reload with: ${deps.node} ${deps.bin} restart-copilot --install-recovery`);
      st.completed = { label: st.reboot.label, at: iso(boot) }; st.pending = null; st.verified = rec;
      save();
    }
  }

  // Look, read-only, and again after any restart: what is pending, what macOS will do by itself, and the deadline a management server enforces.
  if (!st.checked_at || now - Date.parse(st.checked_at) >= t.recheck || opts.force || (await deps.bootTime()) > Date.parse(st.checked_at)) {
    const r = await deps.listUpdates();
    if (r.ok) {
      const found = parseUpdates(r.text).filter((u) => u.restart);
      if (found.some((u) => u.label === st.completed?.label)) st.completed = null; // the Mac restarted, but the update is still offered: it was not installed
      st.pending = found[0] || null; st.checked_at = iso(now);
      out(found.length ? `pending: ${found.map((u) => u.label).join(', ')}` : 'no update that restarts the Mac is pending');
    } else out(`softwareupdate -l failed: ${r.text.slice(0, 160)}`);
    save();
  }
  const update = st.pending || null;
  const native = update ? await deps.native() : null;
  if (native && st.native?.install !== native.install) { st.native = { install: native.install }; save(); }
  // What the install log says now, and the message a factory host's agent gets: once for each update, and again when a date is
  // set, it gets further or the overnight setting changes. One that could not be sent is tried again.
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
    const x = { update, native, enforced: st.enforced, stage: st.stage, now: deps.now() };
    const text = deps.attended?.() && st.completed?.label !== update.label ? attendedText(x) : null;
    const key = `${update.label}|${dueOf(x) || ''}|${native.install}|${st.stage || ''}`;
    if (text && st.attended_told !== key && !opts.dry_run && (await deps.tell(text))?.ok !== false) { st.attended_told = key; save(); }
  };
  if (update) await look();
  const enforced = update ? st.enforced || null : null;
  const hour = deps.hour ? deps.hour() : new Date(now).getHours();
  const imminent = update && !opts.force ? await deps.imminent(t.imminentWithin) : false;
  const d = decide({ update, native: native || {}, enforced, state: st, now, hour, idleMs: update ? await deps.idleMs() : null, imminent, force: Boolean(opts.force), t });
  const res = { decision: d, update, native, enforced };
  if (d.action === 'native-off') {
    if (!deps.attended?.() && st.native_off_told !== update.label && !opts.dry_run) { await deps.tell(nativeOffText({ update })); save({ native_off_told: update.label }); out('told once which setting to turn on'); }
    out(`hold (${d.code}): ${d.why}`);
    return res;
  }
  if (d.action !== 'run') { out(`${d.action} (${d.code}): ${d.why}`); return res; }
  if (opts.dry_run) { const p = await plan({ ...opts, resume: true, safe_point: true }, deps).catch(() => null); out(`would run the safe point for ${update.label} (${d.code}: ${d.why})${p ? `: ask ${p.sessions.busy} working session(s) to say READY or DEFER, arm the Apple Account prompt, hold until ${hhmm(d.until)}, resume them after the reboot` : ''}`); return { ...res, would: true }; }

  // The safe point: the proven settle step of restart-copilot, with the app left running.
  const why = `a macOS update (${update.version || update.title}) that macOS installs by itself`;
  let asked = [];
  let safeAt = null;
  const appKey = async () => (await appGeneration(opts, deps)).key || null;
  let askedIn = null;
  const hold = async ({ before, asked: a }) => {
    asked = a || [];
    askedIn = await appKey();
    deps.owed?.set(before.filter((s) => s.state === 'busy').map((s) => s.id), `the reboot for ${why}`);
    safeAt = iso(deps.now());
    Object.assign(st, { reboot: { at: safeAt, label: update.label, planned: true, trigger: d.code }, verified: null, safe: { key: d.key, label: update.label, at: safeAt, outcome: 'holding' } });
    save(); // into st too: the looks taken while holding save it again
    deps.expectReboot?.(`the ${why} reboot`);
    if (d.code === 'manual') await deps.tell(`Ready for the restart: every working session is at a safe point. Install ${update.title || update.label} now in System Settings > General > Software Update; the Mac restarts, the app and every job come back and the sessions resume by themselves. If it has not restarted within ${Math.round(t.manualWait / 60000)} minutes I stand down.`);
    out(`safe point reached (${d.code}); holding until ${hhmm(d.until)} for the Mac to restart`);
    for (let armed = deps.now(), looked = armed; deps.now() < d.until;) {
      await deps.sleep(10000);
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

