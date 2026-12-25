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

export function holdDisabled(labels, { uid = process.getuid(), run = spawnSync, kill = (pid) => process.kill(pid, 'SIGTERM'), dry = false } = {}) {
  const domain = `gui/${uid}`;
  const lc = (op, target) => {
    const { status, stdout, stderr, signal, error } = run('/bin/launchctl', [op, target], { encoding: 'utf8', timeout: 10000 });
    if (!error && !signal && status === 0) return stdout || '';
    if (!error && !signal && op === 'print' && status === NOT_LOADED) return null;
    const why = error?.code || signal || stderr?.trim().split('\n')[0] || (status == null ? 'no exit status' : `exit ${status}`);
    throw new Error(`launchctl ${op} failed: ${why}`);
  };
  const inspect = (target) => {
    const text = lc('print', target);
    if (text === null) return null;
    // Only the target's top-level fields, never a nested spawn or a partial PID, can authorize a signal.
    const state = text.match(/^\tstate = (.+)$/m)?.[1];
    if (!state || !text.startsWith(`${target} = {`)) throw new Error('unrecognized launchctl print output');
    const pid = Number(text.match(/^\tpid = (\d+)$/m)?.[1]);
    return { pid: state === 'running' && pid > 1 && pid <= 0x7fffffff ? pid : null };
  };

  return (Array.isArray(labels) ? labels : []).map((label) => {
    if (typeof label !== 'string' || !LABEL.test(label)) return { label, error: 'not a launchd label' };
    const target = `${domain}/${label}`;
    const disabled = () => disabledMap(lc('print-disabled', domain)).get(label);
    const row = { label, disabled_again: false, unloaded: false, stopped: false, pid: null, ...(dry ? { dry_run: true } : {}) };
    const errors = [];
    try {
      const was = disabled();
      if (!was && !dry) lc('disable', target);
      const job = inspect(target);
      if (job && !dry) {
        try { lc('bootout', target); } catch (e) { errors.push(e.message); }
        // bootout normally sends SIGTERM itself. Some Apple agents refuse it. Never signal a PID from before bootout.
        const left = inspect(target);
        if (left) errors.push(errors.length ? 'still loaded' : 'still loaded after launchctl bootout');
        if (left?.pid) {
          row.pid = left.pid;
          try {
            kill(left.pid);
            row.stopped = true;
          } catch (e) {
            errors.push(`could not stop pid ${left.pid}: ${e.code || e.message}`);
          }
        }
      }
      if (job && !errors.length) {
        row.unloaded = true;
        row.stopped = job.pid !== null;
        row.pid = job.pid;
      }
      if (!dry && (!was || job) && !disabled()) throw new Error('launchctl did not keep it disabled');
      row.disabled_again = !was;
    } catch (e) {
      errors.push(e.message);
    }
    if (errors.length) {
      const sent = row.stopped && !row.unloaded ? `; sent SIGTERM to pid ${row.pid}` : '';
      row.error = `${errors.join('; ')}${sent}. Check with housesitter hold --dry-run`;
    }
    return row;
  });
}

export const acted = (rows) => rows.filter((r) => r.disabled_again || r.unloaded || r.stopped || r.error);

export function renderHold(rows) {
  return acted(rows).map((r) => {
    if (r.error) return `✗ ${r.label}: ${r.error}`;
    const verb = r.dry_run ? 'would ' : '';
    const steps = [r.disabled_again ? `${verb}disable it again (it had come back on)` : null,
      r.unloaded ? `${verb}unload it` : null, r.stopped ? `${verb}stop it (pid ${r.pid})` : null].filter(Boolean);
    return `${r.label}: ${new Intl.ListFormat('en').format(steps)}`;
  }).join('\n');
}

export const NO_LIST = `nothing to hold: no launchd_disabled list in ${configPath()}. Add the labels to keep off, e.g. {"launchd_disabled": ["com.example.job"]}`;
export const PREVIEW = 'hold: dry run; nothing was done. Without --dry-run this acts for the person, and other people see it.';
export const ALL_OFF = (n) => `all ${n} held job${n === 1 ? ' is' : 's are'} off already`;
