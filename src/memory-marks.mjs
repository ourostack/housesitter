// When macOS pauses an app because memory ran out, it marks it. SIGCONT gets the app running and leaves the mark, and the login
// window does not close its memory box while any app has one (#1789). Only root may clear it, with the call behind the box's own
// Resume button. It resumes an app and never quits one. One that a person, a signal or a debugger stopped stays stopped.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentPlist } from './recovery.mjs';
import { rootJob, rootPlist, setRootJob } from './root-job.mjs';

const LABEL = 'bot.ouro.housesitter.memory-marks';
export const PLIST = rootPlist(LABEL);
const LOG = '/var/log/housesitter-memory-marks.log';
const DONE = `/var/run/${LABEL}.done`; // written after each run that was asked for, so the asker knows when to go on
const askFile = (home = os.homedir()) => path.join(home, 'Library', 'Caches', 'housesitter', 'memory-marks.ask');

/** What to do about one process, from proc_pidinfo's PROC_PIDTBSDINFO in base64: 'resume', 'leave' (it has the mark, and a person,
 *  a signal or a debugger stopped it since: clearing the mark would start it), or null: it has no mark. */
export function whatOf(base64) {
  const c = (i) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(base64[i]);
  const byte = (i) => { const q = Math.floor(i / 3) * 4; return ((c(q) << 18 | c(q + 1) << 12 | c(q + 2) << 6 | c(q + 3)) >> (16 - 8 * (i % 3))) & 255; };
  if (!(byte(1) & 0x10)) return null; // flags: PROC_FLAG_PA_SUSP, 0x1000
  return byte(0) & 2 || byte(4) === 4 ? 'leave' : 'resume'; // flags: PROC_FLAG_TRACED; status: SSTOP
}

const CLEAR = `ObjC.import("Foundation"); ObjC.bindFunction("proc_pidinfo", ["int", ["int", "int", "unsigned long long", "void *", "int"]]); ObjC.bindFunction("proc_clear_vmpressure", ["int", ["int"]]);
const whatOf = ${whatOf};
function run(pids) {
  const what = (pid) => { const d = $.NSMutableData.dataWithLength(136); return $.proc_pidinfo(pid, 3, 0, d.mutableBytes, 136) === 136 ? whatOf(ObjC.unwrap(d.base64EncodedStringWithOptions(0))) : null; };
  return pids.map(Number).map((pid) => {
    const w = what(pid); if (!w) return "";
    if (w === "leave") return pid + " was left as it is: it was stopped on purpose";
    const e = $.proc_clear_vmpressure(pid); return pid + (e ? " could not be resumed: error " + e : what(pid) ? " is still marked" : " was resumed");
  }).filter(Boolean).join("\\n");
}`;

// $1: the file that is touched to ask, $2: the file that says it was done, $3: CLEAR. Asked for within five minutes, or it does
// nothing: launchd also starts it when it is installed and when the Mac starts.
export const SCRIPT = `[ -n "$(find "$1" -mmin -5 2>/dev/null)" ] || exit 0
said=$(/usr/bin/osascript -l JavaScript -e "$3" $(/bin/ps -axo pid=)) || exit 1
[ -z "$said" ] || printf '%s\\n' "$said" | while read -r pid what; do echo "$(date '+%F %T') $(/bin/ps -o comm= -p "$pid") ($pid) $what"; done
touch "$2"
case "$said" in *"could not"*|*"still marked"*) exit 1;; esac
exit 0`;

export const jobText = (home = os.homedir()) => agentPlist({ label: LABEL, program: ['/bin/sh', '-c', SCRIPT, 'sh', askFile(home), DONE, CLEAR], watch: askFile(home), interactive: true, session: 'System', log: LOG });

export const setMarksJob = (o = {}) => setRootJob({ label: LABEL, text: jobText(), log: LOG, fine: () => rootJob(LABEL, o.run).loaded, ...o });

/** Asks root's job to clear the marks and waits for it: at a load of 570 it takes over a minute. False: there is no such job here. */
export async function clearMarks({ plist = PLIST, ask = askFile(), done = DONE, ms = 180000, sleep = (t) => new Promise((r) => setTimeout(r, t)) } = {}) {
  if (!fs.existsSync(plist)) return false;
  const at = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  const before = at(done);
  fs.mkdirSync(path.dirname(ask), { recursive: true });
  fs.writeFileSync(ask, `${new Date().toISOString()}\n`);
  for (let left = ms; left > 0 && at(done) === before; left -= 500) await sleep(500);
  return true;
}
