// Does anything clean this Mac's disk by itself (#1662)? This only asks launchd and reads the config. It never installs, loads
// or starts a cleaner: that deletes files, so somebody has to ask for it on that Mac.
import fs from 'node:fs';
import os from 'node:os';
import { judgeAgent, parseAgent } from './agent-health.mjs';
import { disabledMap } from './calendar-jobs.mjs';
import { configPath, loadConfig } from './config.mjs';
import { AGENTS, agentPath, run } from './recovery.mjs';

export const SWEEP = 'bot.ouro.housesitter.build-sweep';
export const CHECK_IN = 'bot.ouro.housesitter.check-in';
const JOBS = [[AGENTS.disk.label, 'disk-prune'], [SWEEP, 'build-sweep']];
const NOT_FOUND = 113; // launchctl print, for a job it doesn't have

/** { state: on | failing | off | unloaded | missing | unknown, text, problem }. `problem` is the sentence for the Mac's page, only when nothing cleans the disk and nobody chose that. Null off a Mac. */
export async function diskCleaner({ home = os.homedir(), uid = process.getuid?.(), platform = process.platform, held = () => loadConfig().launchd_disabled, launchctl = (a) => run('/bin/launchctl', a, { timeoutMs: 5000 }) } = {}) {
  if (platform !== 'darwin') return null;
  try {
    const listed = held() ?? [];
    if (!Array.isArray(listed)) throw new Error(`launchd_disabled in ${configPath()} must be a list of launchd labels`);
    const ask = async (args) => {
      const r = await launchctl(args);
      if (r.code !== 0 && !(args[0] === 'print' && r.code === NOT_FOUND)) throw new Error(`launchctl ${args[0]} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
      return r.code === 0 ? r.stdout : '';
    };
    const disabled = disabledMap(await ask(['print-disabled', `gui/${uid}`]));
    const found = [];
    for (const [label, name] of JOBS) {
      // A job loaded over ssh can be in the user's domain instead of the desktop's.
      let a = parseAgent(await ask(['print', `gui/${uid}/${label}`]));
      if (!a.loaded) a = parseAgent(await ask(['print', `user/${uid}/${label}`]));
      const off = listed.includes(label) || disabled.get(label);
      const health = judgeAgent({ label, a });
      if (a.loaded) found.push(health.bad_run ? { state: 'failing', text: `${name} cleans this Mac's disk, but ${health.why}: see its log in ~/Library/Logs` } : { state: 'on', text: `${name} cleans this Mac's disk by itself` });
      else if (off) found.push({ state: 'off', text: `nothing cleans this Mac's disk by itself: ${name} is off on purpose (${listed.includes(label) ? 'launchd_disabled' : 'launchctl disable'})` });
      else if (fs.existsSync(agentPath(label, home))) found.push({ state: 'unloaded', text: `nothing cleans this Mac's disk by itself: ${name} is installed but not loaded` });
    }
    // One that runs is the answer. Then one that somebody switched off: that choice covers the other cleaner too.
    const best = ['on', 'failing', 'off', 'unloaded'].map((s) => found.find((f) => f.state === s)).find(Boolean) ?? { state: 'missing', text: "nothing cleans this Mac's disk by itself: no cleaner is installed" };
    if (!['unloaded', 'missing'].includes(best.state)) return best;
    return { ...best, text: `${best.text}. If that's on purpose, add "${SWEEP}" to launchd_disabled in ${configPath()}. If not, housesitter build-sweep --dry-run lists what a cleaner would remove, and housesitter build-sweep --install adds one`,
      problem: "nothing cleans this Mac's disk by itself: run housesitter doctor on it" };
  } catch (e) {
    return { state: 'unknown', text: `couldn't tell whether anything cleans this Mac's disk: ${e.message}` };
  }
}

/** The same for `housesitter doctor`, only on a Mac that checks in: any other computer never said it is one of the house's. */
export async function doctorCleaner({ home = os.homedir(), look = diskCleaner } = {}) {
  if (!fs.existsSync(agentPath(CHECK_IN, home))) return null;
  const c = await look({ home });
  return c && { state: c.state, line: `disk: ${{ on: '✓', off: '○' }[c.state] ?? '✗'} ${c.text}` };
}
