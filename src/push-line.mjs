// A dead line to Apple's push service is found and replaced within a minute or so, so texts don't wait for ten (ourostack/ouroboros#3791). Its
// program is src/push_line.py, which says how. The whole of it is in the job's plist, which root owns, so nothing a user can edit
// runs as root.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { agentPlist } from './recovery.mjs';
import { rootJob, rootPlist, setRootJob } from './root-job.mjs';

const LABEL = 'bot.ouro.housesitter.push-line';
export const PLIST = rootPlist(LABEL);
const KNOWN = `/var/run/${LABEL}.json`; // the program writes it every 30 seconds while it listens
const LOG = '/var/log/housesitter-push-line.log';

export const jobText = () => agentPlist({
  label: LABEL, program: ['/usr/bin/python3', '-I', '-u', '-c', "import os; exec(os.environ['PUSH_LINE'])"], keepAlive: true, interactive: true, session: 'System', log: LOG,
  env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PUSH_LINE: fs.readFileSync(new URL('./push_line.py', import.meta.url), 'utf8') },
});

/** What is wrong with the job on this Mac, as a sentence for the fleet page, or null. */
export function pushLineProblem({ file = PLIST, known = KNOWN, run = spawnSync, platform = process.platform } = {}) {
  if (platform !== 'darwin') return null;
  const fix = 'run housesitter fleet check-in --install on it';
  if (!fs.existsSync(file)) return `texts to this Mac can wait up to 10 minutes, because nothing keeps its line to Apple open: ${fix}`;
  const { loaded, running } = rootJob(LABEL, run);
  if (running && Date.now() - (fs.statSync(known, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 10 * 60000) return null;
  return `texts to this Mac can wait up to 10 minutes, because the job that keeps its line to Apple open ${running ? `isn't listening: see ${LOG}` : loaded ? `isn't running: see ${LOG}` : `isn't loaded: ${fix}`}`;
}

/** Installs or removes the job, only where that changes something (see setRootJob). */
export const setPushLineJob = ({ problem = pushLineProblem, ...o } = {}) => setRootJob({ label: LABEL, text: jobText(), log: LOG, fine: () => !problem(), ...o });
