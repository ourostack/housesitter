// Keeping chosen launchd jobs off. A user-domain `launchctl disable` does not survive a restart, so a job that was
// disabled comes back on at the next boot, and one that keeps crashing the Mac is only held off if something disables it
// again. The config's `launchd_disabled` lists those labels; the hold job (every hour) disables each one again if it came
// back on. Disabling prevents a future load, but even an idle timer can fire until it is unloaded.

import { spawnSync } from 'node:child_process';
import { disabledMap } from './calendar-jobs.mjs';
import { configPath } from './config.mjs';

// launchd labels are mostly reverse-DNS, but some carry a space — Apple's own, and an app's login item such as the
// "GitHub Copilot" LaunchAgent. holdDisabled passes the label to launchctl as a single argv element (no shell), so a
// space is safe; this still guards against obviously-wrong input.
const LABEL = /^[A-Za-z0-9 ._-]{3,128}$/;
const NOT_LOADED = 113; // launchctl print: "Could not find service"
const STOP_TRIES = 50; // 5 seconds, the exit timeout launchd itself gives an agent such as mediaanalysisd
// A busy Mac can take 40 seconds to stop one. A deploy runs hold again within that, so only the same process still there this
// much later counts as one that won't stop.
export const WONT_STOP_MS = 10 * 60000;

// `asked` is what earlier runs left unfinished, { "<domain>/<label>": { pid, since } }, and is updated in place for the next run.
// `wait` says why a job that is loaded has to stay so for now, or null: a later run turns it off.
export function holdDisabled(labels, { wait = () => null, asked = {}, now = Date.now(), uid = process.getuid(), run = spawnSync, kill = (pid) => process.kill(pid, 'SIGTERM'), sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), dry = false } = {}) {
  const lc = (op, target) => {
    const { status, stdout, stderr, signal, error } = run('/bin/launchctl', [op, target], { encoding: 'utf8', timeout: 10000 });
    if (!error && !signal && status === 0) return stdout || '';
    if (!error && !signal && op === 'print' && status === NOT_LOADED) return null;
    const why = error?.code || signal || stderr?.trim().split('\n')[0] || (status == null ? 'no exit status' : `exit ${status}`);
    const failure = new Error(`launchctl ${op} failed: ${why}`);
    failure.appleRefusal = op === 'bootout' && !error && !signal && Number.isInteger(status) &&
      /Boot-out failed:\s*150:\s*Operation not permitted while System Integrity Protection is engaged/i.test(stderr || '');
    throw failure;
  };
  const inspect = (target) => {
    const text = lc('print', target);
    if (text === null) return null;
    // Only the target's top-level fields, never a nested spawn or a partial PID, can authorize a signal.
    const state = text.match(/^\tstate = (.+)$/m)?.[1];
    if (!state || !text.startsWith(`${target} = {`)) throw new Error('unrecognized launchctl print output');
    const pid = Number(text.match(/^\tpid = (\d+)$/m)?.[1]);
    // Text cut short could hide a pid, so it can't show that a job stopped.
    const stopped = state === 'not running' && !/^\tpid\s*=/m.test(text) && /\n\}\s*$/.test(text);
    return { state, pid: state === 'running' && pid > 1 && pid <= 0x7fffffff ? pid : null, stopped };
  };

  // One label in one domain. With `loadedOnly`, a job that isn't loaded there is none of this domain's business: null.
  const holdIn = (domain, label, loadedOnly) => {
    const target = `${domain}/${label}`;
    const disabled = () => disabledMap(lc('print-disabled', domain)).get(label);
    const row = { label, disabled_again: false, unloaded: false, stopped: false, pid: null, ...(dry ? { dry_run: true } : {}) };
    const errors = [];
    let signalled = false;
    let held = null; // an Apple agent macOS won't unload, once it is seen stopped or given time to
    let unfinished = null;
    try {
      if (loadedOnly && inspect(target) === null) return null;
      const was = disabled();
      if (!was && !dry) lc('disable', target);
      const job = inspect(target);
      if (job && !dry) {
        let refusal;
        try { lc('bootout', target); } catch (e) { refusal = e; errors.push(e.message); }
        // bootout normally sends SIGTERM itself. Some Apple agents refuse it. Never signal a PID from before bootout.
        let left = inspect(target);
        if (left) errors.push(errors.length ? 'still loaded' : 'still loaded after launchctl bootout');
        if (left?.pid) {
          row.pid = left.pid;
          try {
            kill(left.pid);
            signalled = true;
            row.stopped = true;
          } catch (e) {
            if (e.code === 'ESRCH') row.pid = null; // it ended by itself first
            else errors.push(`could not stop pid ${left.pid}: ${e.code || e.message}`);
          }
        }
        // macOS lets nobody unload its own agents, so disabled and seen stopped is as far off as one goes.
        if (refusal?.appleRefusal && label.startsWith('com.apple.') && signalled === Boolean(row.pid)) {
          for (let tries = 0; left && !left.stopped && tries < STOP_TRIES; tries++) {
            sleep(100);
            left = inspect(target);
          }
          const first = asked[target]?.pid === row.pid ? asked[target].since : now;
          if (!left || left.stopped) held = { still_loaded: Boolean(left), unloaded: !left };
          else if (signalled && left.pid === row.pid) {
            unfinished = { pid: row.pid, since: first };
            if (now - first < WONT_STOP_MS) held = { still_loaded: true, stopping: true, stopped: false };
            else errors.push(`still running as pid ${row.pid} ${Math.round((now - first) / 60000)} minutes after hold first told it to stop`);
          } else errors.push(left.state === 'running' ? `still running${left.pid ? ` as pid ${left.pid}` : ''} after 5 seconds` : 'stop not verified');
        }
      }
      // Not reached when launchctl itself failed: that says nothing about the job, so what earlier runs left stands.
      if (!dry) {
        if (unfinished) asked[target] = unfinished;
        else delete asked[target];
      }
      if (job && !errors.length) {
        row.unloaded = true;
        row.stopped = job.pid !== null;
        row.pid = job.pid;
      }
      if (!dry && (!was || job) && !disabled()) throw new Error('launchctl did not keep it disabled');
      if (held) {
        errors.length = 0;
        Object.assign(row, held);
      }
      row.disabled_again = !was;
    } catch (e) {
      errors.push(e.message);
    }
    if (errors.length) {
      const sent = signalled && !row.unloaded ? `; sent SIGTERM to pid ${row.pid}` : '';
      row.error = `${errors.join('; ')}${sent}`;
    }
    return row;
  };

  return (Array.isArray(labels) ? labels : []).map((label) => {
    if (typeof label !== 'string' || !LABEL.test(label)) return { label, error: 'not a launchd label' };
    try {
      const jobs = () => [`gui/${uid}`, `user/${uid}`].map((domain) => inspect(`${domain}/${label}`)).filter(Boolean);
      const waits = wait(label, () => jobs().flatMap((job) => job.pid ?? []));
      if (waits && jobs().length) return { label, waits };
    } catch (e) { return { label, error: `${e.message}. Check with housesitter hold --dry-run` }; }
    // Most agents load into the desktop session's domain, and some of Apple's (com.apple.geod) into the user's.
    const gui = holdIn(`gui/${uid}`, label), user = holdIn(`user/${uid}`, label, true);
    const row = user ? { ...gui, pid: gui.stopping ? gui.pid : user.pid ?? gui.pid } : gui;
    for (const k of user ? ['disabled_again', 'unloaded', 'stopped', 'still_loaded', 'stopping'] : []) if (user[k]) row[k] = true;
    const why = [...new Set([gui.error, user?.error].filter(Boolean))].join('; ');
    if (row.still_loaded) row.unloaded = false; // loaded in either domain is loaded
    if (row.stopping) row.stopped = false; // and running in either is running
    if (why) { row.error = `${why}. Check with housesitter hold --dry-run`; delete row.still_loaded; delete row.stopping; }
    return row;
  });
}

/** What this run did, or couldn't. An Apple job that was already off, and that macOS keeps loaded, is no news each hour. */
export const acted = (rows) => rows.filter((r) => r.disabled_again || r.unloaded || r.stopped || r.stopping || r.waits || r.error);

// Failures come last, where the agent check looks for the lines a failed run ended with (agent-health.mjs).
export function renderHold(rows) {
  return rows.filter((r) => r.still_loaded || acted([r]).length).sort((a, b) => Boolean(a.error) - Boolean(b.error)).map((r) => {
    if (r.error) return `✗ ${r.label}: ${r.error}`;
    if (r.waits) return `${r.label}: left on for now, because ${r.waits}. The next hourly run turns it off once that is over`;
    const verb = r.dry_run ? 'would ' : '';
    if (r.stopping) return `${r.label}: disabled${r.disabled_again ? ' again (it had come back on)' : ''} and told to stop (pid ${r.pid}), but still running 5 seconds later. A busy Mac can take longer; the next hourly run fails if that process is still there`;
    if (r.still_loaded) return `${r.label}: disabled ${r.disabled_again ? 'again (it had come back on) ' : ''}and ${r.stopped ? `stopped (pid ${r.pid})` : 'not running'}, but still loaded: macOS won't unload its own agents, so it can start again`;
    const steps = [r.disabled_again ? `${verb}disable it again (it had come back on)` : null,
      r.unloaded ? `${verb}${r.dry_run && r.label.startsWith('com.apple.') ? 'try to unload it (macOS may refuse)' : 'unload it'}` : null, r.stopped ? `${verb}stop it (pid ${r.pid})` : null].filter(Boolean);
    return `${r.label}: ${new Intl.ListFormat('en').format(steps)}`;
  }).join('\n');
}

export const NO_LIST = `nothing to hold: no launchd_disabled list in ${configPath()}. Add the labels to keep off, e.g. {"launchd_disabled": ["com.example.job"]}`;
export const PREVIEW = 'hold: dry run; nothing was done. Without --dry-run this acts for the person, and other people see it.';
export const ALL_OFF = (n) => `all ${n} held job${n === 1 ? ' is' : 's are'} off already`;
