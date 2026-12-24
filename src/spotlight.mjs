// Spotlight stays out of the folders agents fill: on slugger-mini (2026-12-24) it took 350% CPU indexing them. A root launchd
// job adds them to Spotlight's own list, at start, each hour and whenever that list changes (`mdutil -E` empties it). It only
// ever adds. The whole job is in its plist, which root owns, so nothing a user can edit runs as root.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { agentPlist } from './recovery.mjs';

const LABEL = 'bot.ouro.housesitter.spotlight';
export const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
const LOG = '/var/log/housesitter-spotlight.log';
const LIST = '/System/Volumes/Data/.Spotlight-V100/VolumeConfiguration.plist';

// $1: Spotlight's list, $2: the home folder. A folder is found by what it is, not by name: hidden, or holding a Git checkout up
// to three levels down. macOS's own folders, where people search, are never looked in.
export const SCRIPT = `list=$1 home=$2 new=
edit() { /usr/libexec/PlistBuddy -c "$1" "$list"; }
[ -f "$list" ] || { echo "no $list yet"; exit 1; }
edit 'Print :Exclusions' >/dev/null 2>&1 || edit 'Add :Exclusions array' || exit 1
have=$(edit 'Print :Exclusions') || exit 1
skip() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 0
  case "$1" in *[!A-Za-z0-9/._@+\\ -]*) return 0;; esac # nothing PlistBuddy could read as more than a path
  printf '%s\\n' "$have" | grep -qxF "    $1" && return 0
  edit "Add :Exclusions: string $1" || exit 1
  echo "$(date '+%F %T') Spotlight now skips $1"; new=1
}
for d in /private/tmp /private/var/folders /opt "$home/Library/Caches" "$home/Library/Developer"; do skip "$d"; done
for d in "$home"/.[!.]*; do [ "$d" = "$home/.Trash" ] || skip "$d"; done
for d in "$home"/*; do
  case "\${d##*/}" in Applications|Desktop|Documents|Downloads|Library|Movies|Music|Pictures|Public) continue;; esac
  for g in "$d"/.git "$d"/*/.git "$d"/*/*/.git "$d"/*/*/*/.git; do [ -e "$g" ] && { skip "$d"; break; }; done
done
[ -z "$new" ] || launchctl kickstart -k system/com.apple.metadata.mds`;

export const jobText = (home = os.homedir()) => agentPlist({ label: LABEL, program: ['/bin/sh', '-c', SCRIPT, 'sh', LIST, home], every: 3600, watch: LIST, session: 'System', log: LOG });

/** What is wrong with the job on this Mac, as a sentence for the fleet page, or null. Needs no root: only the list itself does. */
export function spotlightProblem({ file = PLIST, text = jobText(), run = spawnSync, platform = process.platform } = {}) {
  if (platform !== 'darwin') return null;
  const fix = 'run housesitter fleet check-in --install on it';
  let now = null;
  try { now = fs.readFileSync(file, 'utf8'); } catch { /* not installed */ }
  if (now !== text) return `nothing current keeps Spotlight out of agents' folders: ${fix}`;
  const r = run('/bin/launchctl', ['print', `system/${LABEL}`], { encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0) return `the job that keeps Spotlight out of agents' folders isn't loaded: ${fix}`;
  const exit = /last exit code = (\d+)/.exec(r.stdout)?.[1];
  return exit && exit !== '0' ? `the job that keeps Spotlight out of agents' folders fails (exit ${exit}): see ${LOG}` : null;
}

// $1: the plist, $2: its text (empty: remove the job), $3: the label. launchd refuses a job it hasn't let go of yet, so try again.
const SETTLE = `PATH=/usr/bin:/bin:/usr/sbin:/sbin
launchctl bootout "system/$3" 2>/dev/null
[ -n "$2" ] || { rm -f "$1"; exit; }
umask 022; printf %s "$2" > "$1" && chown root:wheel "$1" || exit 1
for i in 1 2 3 4 5; do launchctl bootstrap system "$1" && exit 0; sleep 1; done; exit 1`;

/** Installs or removes the job, only where that changes something. Returns { ok, changed, why }. `password()` goes to sudo on
 *  stdin; without one sudo runs the SUDO_ASKPASS helper, or asks in the terminal. */
export function setSpotlightJob({ remove = false, password = null, file = PLIST, run = spawnSync, platform = process.platform, problem = spotlightProblem, env = process.env } = {}) {
  if (platform !== 'darwin' || (remove ? !fs.existsSync(file) : !problem())) return { ok: true, changed: false };
  const secret = password?.();
  const r = run('/usr/bin/sudo', [...(secret ? ['-k', '-S', '-p', ''] : env.SUDO_ASKPASS ? ['-A'] : []), '/bin/sh', '-c', SETTLE, 'sh', file, remove ? '' : jobText(), LABEL],
    { encoding: 'utf8', stdio: [secret ? 'pipe' : 'inherit', 'ignore', 'pipe'], ...(secret ? { input: `${secret}\n` } : {}) });
  return r.status === 0 ? { ok: true, changed: true } : { ok: false, changed: false, why: String(r.stderr || r.error?.message || '').trim().split('\n').pop() || `sudo exit ${r.status}` };
}
