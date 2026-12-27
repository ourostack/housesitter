// Does anything clean this Mac's disk by itself (#1662)? A Mac that checks in and never had a cleaner gets build-sweep, once. One
// that somebody switched off, unloaded or removed stays that way: a cleaner deletes files, so that choice is theirs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { judgeAgent, parseAgent } from './agent-health.mjs';
import { configPath, loadConfig } from './config.mjs';
import { AGENTS, SWEEP, agentPath, installAgent, readJson, run, uninstallAgent } from './recovery.mjs';

export const CHECK_IN = 'bot.ouro.housesitter.check-in';
const JOBS = [[AGENTS.disk.label, 'disk-prune'], [SWEEP, 'build-sweep']];
const NOTHING = "nothing cleans this Mac's disk by itself", PROBLEM = `${NOTHING}: run housesitter doctor on it`;
// Read by agents too, so it says whose choice it is before it says how.
const choice = (label, how) => `A cleaner deletes files, so whoever looks after this Mac decides. If it's off on purpose, add "${label}" to launchd_disabled in ${configPath()}. If not, ${how}`;
const NOT_FOUND = 113; // launchctl print, for a job it doesn't have

/** { state: on | failing | off | unloaded | missing | unknown, text, fix, problem }. `problem` is the sentence for the Mac's page: only when nothing cleans the disk and nobody chose that. Null off a Mac. */
export async function diskCleaner({ home = os.homedir(), uid = process.getuid?.(), platform = process.platform, held = () => loadConfig().launchd_disabled, launchctl = (a) => run('/bin/launchctl', a, { timeoutMs: 5000 }) } = {}) {
  if (platform !== 'darwin') return null;
  try {
    const listed = held() ?? [];
    if (!Array.isArray(listed)) throw new Error(`launchd_disabled in ${configPath()} must be a list of launchd labels`);
    const ask = async (args) => {
      const r = await launchctl(args);
      if (r.code !== 0 && !(args[0] === 'print' && r.code === NOT_FOUND)) throw new Error(`launchctl ${args[0]} failed: ${r.stderr.trim().split('\n').pop() || `exit ${r.code}`}`);
      return r.code === 0 ? r.stdout : '';
    };
    const disabled = await ask(['print-disabled', `gui/${uid}`]);
    const found = [];
    for (const [label, name] of JOBS) {
      // Housesitter's own jobs do nothing while they are listed, loaded or not.
      if (listed.includes(label)) { found.push({ state: 'off', text: `${NOTHING}: ${name} is off on purpose (launchd_disabled)` }); continue; }
      // A job loaded over ssh can be in the user's domain instead of the desktop's.
      let a = parseAgent(await ask(['print', `gui/${uid}/${label}`]));
      if (!a.loaded) a = parseAgent(await ask(['print', `user/${uid}/${label}`]));
      const health = judgeAgent({ label, a });
      if (health.bad_run) found.push({ state: 'failing', text: `${name} should clean this Mac's disk, but ${health.why}`, fix: 'Read its log in ~/Library/Logs', problem: "the job that cleans this Mac's disk fails: run housesitter doctor on it" });
      else if (a.loaded) found.push({ state: 'on', text: a.runs || a.running ? `${name} cleans this Mac's disk by itself` : `${name} is set to clean this Mac's disk, and hasn't run yet` });
      else if (new RegExp(`"${label}" => (disabled|true)`).test(disabled)) found.push({ state: 'off', text: `${NOTHING}: ${name} is off on purpose (launchctl disable)` });
      else if (fs.existsSync(agentPath(label, home))) found.push({ state: 'unloaded', text: `${NOTHING}: ${name} is installed but not loaded`, fix: choice(label, `launchctl bootstrap gui/${uid} '${agentPath(label, home)}' loads it again`), problem: PROBLEM });
    }
    // One that runs is the answer. Then one that somebody switched off: that choice covers the other cleaner too.
    return ['on', 'failing', 'off', 'unloaded'].map((s) => found.find((f) => f.state === s)).find(Boolean)
      ?? { state: 'missing', text: `${NOTHING}: no cleaner is installed`, fix: choice(SWEEP, 'housesitter build-sweep --dry-run lists what one would remove, and housesitter build-sweep --install adds it'), problem: PROBLEM };
  } catch (e) {
    return { state: 'unknown', text: `couldn't tell whether anything cleans this Mac's disk: ${e.message}` };
  }
}

// Whose build-sweep it is: 'check-in' added it, or 'hand' for one a person added, removed or already had. 'left' once a check-in took
// its own out. No note means that no cleaner was ever here, unless launchd left a job's log. The note sits in the config folder, since
// losing it with a cleared cache would bring back a cleaner somebody removed, and never where HOUSESITTER_CONFIG points: jobs don't see that.
const noteFile = (home) => path.join(home, '.config', 'housesitter', 'build-sweep-job.json');
const noteBy = (home, by) => { fs.mkdirSync(path.dirname(noteFile(home)), { recursive: true, mode: 0o700 }); fs.writeFileSync(noteFile(home), JSON.stringify({ by })); };
const hadOne = (home) => {
  if (fs.existsSync(noteFile(home))) return readJson(noteFile(home))?.by !== 'left';
  return JOBS.some(([, name]) => fs.existsSync(path.join(home, 'Library', 'Logs', `housesitter-${name}.launchd.log`)));
};

/** `build-sweep --install` and `--uninstall`: `job` is what installAgent takes. */
export async function sweepByHand({ job, home = os.homedir(), remove = false, install = installAgent, uninstall = uninstallAgent }) {
  if (job.dry) return remove ? { ok: true, dry_run: true, label: SWEEP, plist: agentPath(SWEEP, home) } : install(job);
  if (!remove) return install({ ...job, before: async () => noteBy(home, 'hand') });
  // Noted first, so that a check-in in the same second doesn't put back what is being removed. It is removed even if that fails.
  let why;
  try { noteBy(home, 'hand'); } catch (e) { why = e.message; }
  await uninstall({ label: SWEEP, home });
  if (why) throw new Error(`build-sweep is removed, but a check-in may add it again, because that could not be noted: ${why}. To keep it off, list ${SWEEP} in launchd_disabled in ${configPath()}`);
  return { ok: true, label: SWEEP, plist: agentPath(SWEEP, home) };
}

/** The cleaner of a Mac that checks in. One that never had any gets build-sweep. */
export async function keepCleaner({ job, home = os.homedir(), look = diskCleaner, install = installAgent }) {
  const c = await look();
  try {
    // Seen here, so if it goes, somebody took it out.
    if (['on', 'failing', 'unloaded'].includes(c?.state) && !hadOne(home)) noteBy(home, 'hand');
    if (c?.state !== 'missing' || hadOne(home)) return c;
    noteBy(home, 'check-in');
    const r = await install(job);
    if (r.ok && !r.held) return { state: 'on', text: "build-sweep now cleans this Mac's disk by itself", added: true };
    return { ...await look(), failed: r.error || r.skipped };
  } catch (e) { return { ...c, failed: c?.state === 'missing' ? e.message : undefined }; }
}

/** `fleet check-in --uninstall` takes out only the cleaner that a check-in added. */
export async function dropCleaner({ home = os.homedir(), uninstall = uninstallAgent } = {}) {
  if (readJson(noteFile(home))?.by !== 'check-in' || !fs.existsSync(agentPath(SWEEP, home))) return false; // gone already: somebody removed it
  await uninstall({ label: SWEEP, home });
  noteBy(home, 'left');
  return true;
}

/** The same for `housesitter doctor`, only on a Mac that checks in: any other computer never said it is one of the house's. */
export async function doctorCleaner({ home = os.homedir(), look = diskCleaner } = {}) {
  if (!fs.existsSync(agentPath(CHECK_IN, home))) return null;
  const c = await look({ home });
  return c && { state: c.state, lines: [`disk: ${{ on: '✓', off: '○', unknown: '?' }[c.state] ?? '✗'} ${c.text}`, ...(c.fix ? [`  ${c.fix}`] : [])] };
}
