// Shepherd on every Mac that keeps itself on Housesitter's newest release (#1843): its agents get their messages from
// Shepherd's job, so a Mac without one looks fine and hears nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SHEPHERD, checkAgents } from './agent-health.mjs';
import { configPath } from './config.mjs';
import { currentLink, deploy, deployFailure, pickedByHand, TARGETS, updaterLabel } from './deploy.mjs';
import { Refusal } from './hands.mjs';
import { agentPath, installAgent, readJson, run, writeJson } from './recovery.mjs';

const UPDATER = updaterLabel('shepherd');
const NOT_FOUND = 113; // launchctl print, for a job it doesn't have
const ask = async (args) => {
  const r = await run('/bin/launchctl', args, { timeoutMs: 5000 });
  if (r.code !== 0 && !(args[0] === 'print' && r.code === NOT_FOUND)) throw new Error(`launchctl ${args[0]} failed`);
  return r;
};

/** Shepherd's row from the job check, or its hourly update's when only that is failing. Null on a Mac that isn't to have it, or when launchd couldn't be asked. */
export async function shepherdJob({ launchctl = ask, ...o } = {}) {
  if (process.platform !== 'darwin' && launchctl === ask) return null;
  try {
    const rows = await checkAgents({ ...o, launchctl, only: [SHEPHERD, UPDATER] });
    const job = rows.find((r) => r.label === SHEPHERD) ?? null, update = rows.find((r) => r.label === UPDATER);
    return job?.state === 'ok' && update?.state === 'failing' ? update : job;
  } catch { return null; }
}

/** What this Mac's page says when its agents get no messages, or Shepherd no updates. One bad update is a stumble, such as no network: `file` keeps which run it was, and the next bad one is told. */
export function shepherdProblems(row, file) {
  if (!row) return [];
  if (row.label !== UPDATER || !row.bad_run) fs.rmSync(file, { force: true });
  if (row.state !== 'failing' || row.no_answer) return [];
  if (row.bad_run && row.label === UPDATER) {
    const first = readJson(file, null)?.first_bad_run;
    if (first == null) writeJson(file, { first_bad_run: row.runs });
    if (first == null || first === row.runs) return [];
  }
  const what = row.label === UPDATER ? 'no longer gets its updates' : row.missing ? "isn't installed" : "isn't running";
  return [`Shepherd, which hands this Mac's agents their messages, ${what}: run housesitter doctor on it`];
}

/** The same for `housesitter doctor` on that Mac, with what to do. */
export function doctorShepherd(row, { home = os.homedir(), uid = process.getuid() } = {}) {
  if (!row) return [];
  if (row.state === 'ok') return [`shepherd: ✓ ${row.why}`];
  if (row.state === 'off') return [`shepherd: ○ off on purpose (${row.why === 'config' ? 'launchd_disabled' : 'launchctl disable'})`];
  if (row.no_answer) return [`shepherd: ○ ${row.why}`];
  const load = `launchctl bootstrap gui/${uid} '${agentPath(row.label, home)}' starts it`;
  if (row.label === UPDATER) return [`shepherd: ✗ it runs, but its hourly update doesn't: ${row.why}`, `  ${row.why === 'not loaded' ? load : `housesitter deploy shepherd --why "<who asked>" tries it now and says what is wrong. Its log is ${row.log}`}`];
  const fix = row.missing ? 'housesitter deploy shepherd --install --why "<who asked>" adds it; the hourly update tries too, and says why it failed in ~/Library/Logs/housesitter-deploy-housesitter.launchd.log'
    : row.why === 'not loaded' ? load : 'Its log is ~/Library/Logs/shepherd-watch.launchd.log';
  return [`shepherd: ✗ ${row.why}, so agents here get no messages`, `  ${fix}. To go without it, add "${SHEPHERD}" to launchd_disabled in ${configPath()}`];
}

/** `deploy shepherd --install`: a release if there is none, the hourly update, and Shepherd's own job last, because the hourly run tries again until that is there. A job that is there already is left as it is. */
export async function installShepherd({ node, updater, why, clone, byItself = false, home = os.homedir(), dry = false, install = installAgent, deployed = deploy }) {
  const bin = path.join(currentLink('shepherd', home), TARGETS.shepherd.bin), out = { ok: true, dry_run: dry };
  const live = fs.existsSync(bin);
  if (!live && !dry) {
    const r = await deployed({ name: 'shepherd', why, clone, home });
    if (!r.ok) throw new Refusal('action-failed', deployFailure({ name: 'shepherd', ...r }));
    out.release = r.ref;
  } else if (!live) out.release = 'its newest release';
  if (byItself && live && !fs.existsSync(agentPath(updater.label, home)) && pickedByHand('shepherd', home)) out.kept_release = true;
  else {
    out.update = await install({ ...updater, home, dry });
    if (!out.update.ok) return { ...out, ...out.update };
  }
  if (fs.existsSync(agentPath(SHEPHERD, home))) return out;
  // As `shepherd install` writes it, but through `current`, which every later deploy moves.
  const PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', path.join(home, '.ouro-cli', 'bin')].join(':');
  out.shepherd = await install({ label: SHEPHERD, program: [node, bin, 'watch', '--every', '60', '--quiet'], env: { PATH }, keepAlive: true, logName: 'shepherd-watch.launchd.log', home, dry });
  if (!out.shepherd.ok) {
    fs.rmSync(out.shepherd.plist, { force: true });
    return { ...out, ...out.shepherd, error: `${out.shepherd.error || 'no reason given'}. The hourly update tries again` };
  }
  return out;
}

/** What installShepherd did, or would do, a line for each. */
export function shepherdInstalled({ dry_run: dry, release, kept_release, update, shepherd }) {
  const lines = [];
  if (release) lines.push(`${dry ? 'would put' : 'put'} Shepherd on this Mac: ${release}`);
  if (kept_release) lines.push('left Shepherd on the release picked by hand: housesitter deploy shepherd --install --why "<who asked>" makes it follow the newest');
  if (update) lines.push(update.skipped ?? (dry ? `would write and load ${update.plist}` : `installed ${update.plist} and loaded it: shepherd follows its newest release, looked for every hour`));
  if (shepherd) lines.push(shepherd.skipped ?? (dry ? `would write and load ${shepherd.plist}` : `installed ${shepherd.plist} and started Shepherd`));
  return lines;
}
