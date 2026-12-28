// Shepherd on every Mac that keeps itself on Housesitter's newest release (#1843): its agents get their messages from
// Shepherd's job, so a Mac without one looks fine and hears nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NOT_INSTALLED, SHEPHERD, checkAgents } from './agent-health.mjs';
import { configPath } from './config.mjs';
import { currentLink, deploy, TARGETS } from './deploy.mjs';
import { Refusal } from './hands.mjs';
import { agentPath, installAgent, run } from './recovery.mjs';

const NOT_FOUND = 113; // launchctl print, for a job it doesn't have
const ask = async (args) => {
  const r = await run('/bin/launchctl', args, { timeoutMs: 5000 });
  if (r.code !== 0 && !(args[0] === 'print' && r.code === NOT_FOUND)) throw new Error(`launchctl ${args[0]} failed`);
  return r;
};

/** Shepherd's row from the job check, or null on a Mac that isn't to have it, or when launchd couldn't be asked. */
export async function shepherdJob({ launchctl = ask, ...o } = {}) {
  if (process.platform !== 'darwin' && launchctl === ask) return null;
  try { return (await checkAgents({ ...o, launchctl, only: SHEPHERD }))[0] ?? null; } catch { return null; }
}

/** What this Mac's page says when its agents get no messages. */
export const shepherdProblems = (row) => (row?.state === 'failing' && !row.no_answer ? [`Shepherd, which hands this Mac's agents their messages, ${row.why === NOT_INSTALLED ? "isn't installed" : "isn't running"}: run housesitter doctor on it`] : []);

/** The same for `housesitter doctor` on that Mac, with what to do. */
export function doctorShepherd(row, { home = os.homedir(), uid = process.getuid() } = {}) {
  if (!row) return [];
  if (row.state === 'ok') return [`shepherd: ✓ ${row.why}`];
  if (row.state === 'off') return [`shepherd: ○ off on purpose (${row.why === 'config' ? 'launchd_disabled' : 'launchctl disable'})`];
  const fix = row.why === NOT_INSTALLED ? 'housesitter deploy shepherd --install --why "<who asked>" adds it; the hourly update tries too, and says why it failed in ~/Library/Logs/housesitter-deploy-housesitter.launchd.log'
    : row.why === 'not loaded' ? `launchctl bootstrap gui/${uid} '${agentPath(SHEPHERD, home)}' starts it` : 'Its log is ~/Library/Logs/shepherd-watch.launchd.log';
  return [`shepherd: ✗ ${row.why}, so agents here get no messages`, `  ${fix}. To go without it, add "${SHEPHERD}" to launchd_disabled in ${configPath()}`];
}

/** `deploy shepherd --install`: a release if there is none, the hourly update, and Shepherd's own job last, because the hourly run tries again until that is there. A job that is there already is left as it is. */
export async function installShepherd({ node, updater, why, clone, home = os.homedir(), dry = false, install = installAgent, deployed = deploy }) {
  const bin = path.join(currentLink('shepherd', home), TARGETS.shepherd.bin);
  if (!dry && !fs.existsSync(bin)) {
    const r = await deployed({ name: 'shepherd', why, clone, home });
    if (!r.ok) throw new Refusal('action-failed', `Shepherd was not installed, because its release did not go live: ${r.detail ?? r.failed}`);
  }
  const update = await install({ ...updater, home, dry });
  if (!update.ok || fs.existsSync(agentPath(SHEPHERD, home))) return update;
  // As `shepherd install` writes it, but through `current`, which every later deploy moves.
  const PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', path.join(home, '.ouro-cli', 'bin')].join(':');
  const job = await install({ label: SHEPHERD, program: [node, bin, 'watch', '--every', '60', '--quiet'], env: { PATH }, keepAlive: true, logName: 'shepherd-watch.launchd.log', home, dry });
  if (!job.ok) {
    fs.rmSync(job.plist, { force: true });
    return { ...job, error: `${job.error || 'no reason given'}. The hourly update tries again` };
  }
  return { ...update, shepherd: job };
}
