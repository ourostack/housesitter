// A dead line to Apple's push service is found and replaced within a minute or so, so texts don't wait for ten (ourostack/ouroboros#3791). Its
// program is src/push_line.py, which says how. The whole of it is in the job's plist, which root owns, so nothing a user can edit
// runs as root.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { configPath } from './config.mjs';
import { CHECK_IN } from './disk-cleaner.mjs';
import { agentPath, agentPlist, readJson } from './recovery.mjs';
import { rootJob, rootPlist, setRootJob } from './root-job.mjs';

const LABEL = 'bot.ouro.housesitter.push-line';
export const PLIST = rootPlist(LABEL);
const KNOWN = `/var/run/${LABEL}.json`; // the program writes it every 30 seconds while it listens
const LOG = '/var/log/housesitter-push-line.log';

export const jobText = () => agentPlist({
  label: LABEL, program: ['/usr/bin/python3', '-I', '-u', '-c', "import os; exec(os.environ['PUSH_LINE'])"], keepAlive: true, interactive: true, session: 'System', log: LOG,
  env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PUSH_LINE: fs.readFileSync(new URL('./push_line.py', import.meta.url), 'utf8') },
});

// A Mac without Housesitter runs this through npx, and has no `housesitter` to call.
export const command = (here = import.meta.url) => `${/[\\/]_npx[\\/]/.test(here) ? "npx --yes 'github:ourostack/housesitter#semver:*'" : 'housesitter'} push-line`;

/** What is wrong with the job on this Mac, as a sentence for the fleet page, or null. */
export function pushLineProblem({ file = PLIST, known = KNOWN, run = spawnSync, platform = process.platform } = {}) {
  if (platform !== 'darwin') return null;
  const fix = `run ${command()} --install on it`;
  if (!fs.existsSync(file)) return `texts to this Mac can wait up to 10 minutes, because nothing keeps its line to Apple open: ${fix}`;
  const { loaded, running, unsaid } = rootJob(LABEL, run);
  // On a busy Mac launchd can take too long to answer. What the program wrote says it listens.
  if ((running || unsaid) && Date.now() - (fs.statSync(known, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 10 * 60000) return null;
  return `texts to this Mac can wait up to 10 minutes, because the job that keeps its line to Apple open ${running || unsaid ? `isn't listening: ${fix}, and see ${LOG} if that doesn't help` : loaded ? `isn't running: ${fix}, and see ${LOG} if that doesn't help` : `isn't loaded: ${fix}`}`;
}

/** Whether this Mac goes without the job. `why`: it is a work Mac, whose owner's security software may not like a program that
 *  sends packets of its own. `unsaid`: macOS didn't say, so nothing may be added. What the person said about the Mac counts
 *  first; without that, one an organisation manages is a work Mac. */
export function workMac(kind, { run = spawnSync, platform = process.platform } = {}) {
  if (kind) return { why: kind === 'work' ? 'it is marked --kind work' : null, unsaid: false };
  if (platform !== 'darwin') return { why: null, unsaid: false };
  // It took 18 seconds on a Mac at a load of 400.
  const r = run('/usr/bin/profiles', ['status', '-type', 'enrollment'], { encoding: 'utf8', timeout: 60000 });
  const [, managed] = /^MDM enrollment: (\w+)/m.exec(r.stdout ?? '') ?? [];
  return { why: managed === 'Yes' ? 'an organisation manages it' : null, unsaid: !['Yes', 'No'].includes(managed) };
}

/** workMac for the check-in, which runs every minute: macOS is asked once a day, or an hour after it didn't answer. */
export function workMacKept(kind, { ask = workMac, now = Date.now(), file = path.join(path.dirname(configPath()), 'work-mac.json') } = {}) {
  if (kind) return ask(kind);
  const last = readJson(file);
  if (last && now < last.until) return last.said;
  const answer = ask(kind), said = answer.unsaid && last ? last.said : answer;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ said, until: now + (answer.unsaid ? 1 : 24) * 3600000 }));
  } catch (e) { console.error(`housesitter: could not save whether this is a work Mac: ${e.message}. The next check-in asks macOS again.`); }
  return said;
}

/** What to say about the job on a Mac of this sort, or null: a work Mac shouldn't have it, and nothing is asked of one macOS didn't answer for. */
export function pushLineFinding({ why, unsaid }, { file = PLIST, problem = pushLineProblem } = {}) {
  if (why) return fs.existsSync(file) ? `this is a work Mac (${why}), but it has the job that keeps its line to Apple open, which sends packets of its own: run ${command()} --uninstall on it` : null;
  return unsaid ? null : problem({ file });
}

const byHand = () => path.join(path.dirname(configPath()), 'push-line-by-hand');
/** Whether `fleet check-in --uninstall` leaves the job: somebody installed it by itself, for a Mac that gets texts. */
export const keptByHand = ({ why }, { file = PLIST, note = byHand() } = {}) => !why && fs.existsSync(file) && fs.existsSync(note);

/** `housesitter push-line`. Returns { ok, changed, problem, work_mac }, or { refused } when it did nothing or failed. */
export function pushLineCommand({ install, uninstall, kind }, { platform = process.platform, set = setPushLineJob, mac = workMac, finding = pushLineFinding, file = PLIST, note = byHand(), checksIn = () => fs.existsSync(agentPath(CHECK_IN)) } = {}) {
  if (platform !== 'darwin') return { refused: 'action-failed', why: 'push-line: only a Mac has a line to Apple to keep open.' };
  if (install && uninstall) return { refused: 'input-invalid', why: 'push-line: choose --install or --uninstall, not both.' };
  const is = uninstall ? { why: null, unsaid: false } : mac(kind);
  if (install && is.why) {
    const has = finding(is);
    return { refused: 'action-failed', why: `nothing was installed: ${has ?? `this is a work Mac (${is.why}), and its security software may not like a job that sends packets of its own. Texts to it can wait up to 10 minutes`}` };
  }
  if (install && is.unsaid) return { refused: 'action-failed', why: 'nothing was installed: macOS did not say whether an organisation manages this Mac, and a work Mac stays without the job. Run this again in a few minutes' };
  let changed = false;
  if (install || uninstall) {
    // A check-in's own job that is only repaired here stays the check-in's.
    const own = install && !fs.existsSync(file) && !checksIn();
    const r = set({ remove: !!uninstall });
    if (!r.ok) return { refused: 'action-failed', why: `the job that keeps this Mac's line to Apple open was not ${uninstall ? 'removed' : 'installed'}: ${r.why}. It needs an administrator's password: run this in Terminal, or with SUDO_ASKPASS set. Then look with ${command()}` };
    changed = r.changed;
    if (own) { fs.mkdirSync(path.dirname(note), { recursive: true, mode: 0o700 }); fs.writeFileSync(note, ''); }
  }
  const problem = uninstall ? null : is.unsaid ? 'macOS did not say whether an organisation manages this Mac, so whether it should have the job is not known: look again in a few minutes' : finding(is);
  return { ok: !problem, changed, problem, work_mac: is.why };
}

/** Installs or removes the job, only where that changes something (see setRootJob). */
export function setPushLineJob({ problem = pushLineProblem, file = PLIST, note = byHand(), ...o } = {}) {
  const had = fs.existsSync(file);
  const r = setRootJob({ label: LABEL, text: jobText(), log: LOG, fine: () => !problem(), file, ...o });
  // The note is about a job that is gone.
  if (!had || (o.remove && r.ok)) fs.rmSync(note, { force: true });
  return r;
}
