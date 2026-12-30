// A job that root runs. The whole job is in its plist, which root owns, so nothing a user can edit runs as root.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

export const rootPlist = (label) => `/Library/LaunchDaemons/${label}.plist`;

// $1: the plist, $2: its text (empty: remove the job), $3: the label, $4: its log. launchd refuses a job it hasn't let go of yet,
// so try again. It is done once the job's first run has ended well, or, for
// one that is kept running, once it has run for 5 seconds. One of those that doesn't is taken away, or launchd would start it for ever.
const SETTLE = `PATH=/usr/bin:/bin:/usr/sbin:/sbin
launchctl bootout "system/$3" 2>/dev/null
[ -n "$2" ] || { rm -f "$1"; exit; }
umask 022; printf %s "$2" > "$1" && chown root:wheel "$1" || exit 1
for i in 1 2 3 4 5; do launchctl bootstrap system "$1" && break; [ $i = 5 ] && exit 1; sleep 1; done
for i in $(seq 60); do
  now=$(launchctl print "system/$3"); code=$(printf %s "$now" | sed -n 's/.*last exit code = \\([0-9][0-9]*\\).*/\\1/p')
  case $2 in *'<key>KeepAlive</key>'*) [ -z "$code" ] && [ $i -gt 5 ] && printf %s "$now" | grep -q 'state = running' && printf %s "$now" | grep -q 'runs = 1$' && exit;; *) [ "$code" = 0 ] && exit;; esac
  [ -n "$code" ] && break; sleep 1
done
case $2 in *'<key>KeepAlive</key>'*) launchctl bootout "system/$3" 2>/dev/null; rm -f "$1"; echo "it did not keep running (exit \${code:-not seen}), so it was removed: see $4" >&2; exit 1;; esac
echo "the job is installed, but its first run did not end well (exit \${code:-not seen in a minute}): see $4" >&2; exit 1`;

/** Whether launchd has the job (unsaid: it didn't answer in time), whether it runs now, and how its last run ended (null: it has not ended yet). */
export function rootJob(label, run = spawnSync) {
  const r = run('/bin/launchctl', ['print', `system/${label}`], { encoding: 'utf8', timeout: 5000 });
  return { unsaid: r.status === null, loaded: r.status === 0, running: r.status === 0 && /^\tstate = running$/m.test(r.stdout), exit: r.status === 0 ? /last exit code = (\d+)/.exec(r.stdout)?.[1] ?? null : null };
}

/** Installs or removes the job, only where that changes something. Returns { ok, changed, why }. `fine()`: it works as it is.
 *  `password()` goes to sudo on stdin; without one sudo runs the SUDO_ASKPASS helper, or asks in the terminal. */
export function setRootJob({ label, text, log, fine, remove = false, password = null, file = rootPlist(label), run = spawnSync, platform = process.platform, env = process.env }) {
  const same = () => { try { return fs.readFileSync(file, 'utf8') === text; } catch { return false; } };
  if (platform !== 'darwin' || (remove ? !fs.existsSync(file) : same() && fine())) return { ok: true, changed: false };
  const secret = password?.();
  const r = run('/usr/bin/sudo', [...(secret ? ['-k', '-S', '-p', ''] : env.SUDO_ASKPASS ? ['-A'] : []), '/bin/sh', '-c', SETTLE, 'sh', file, remove ? '' : text, label, log],
    { encoding: 'utf8', stdio: [secret ? 'pipe' : 'inherit', 'ignore', 'pipe'], ...(secret ? { input: `${secret}\n` } : {}) });
  return r.status === 0 ? { ok: true, changed: true } : { ok: false, changed: false, why: String(r.stderr || r.error?.message || '').trim().split('\n').pop() || `sudo exit ${r.status}` };
}
