// The scheduled check-in runs the new release even when the updater that made it live was an older one.
// Only that job and an explicit install may add a cleaner; doctor and a one-off check-in just look.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { parseAgent } from './agent-health.mjs';
import { disabledMap } from './calendar-jobs.mjs';
import { AGENTS, agentPath, installAgent, uninstallAgent } from './recovery.mjs';
import { stableNode } from './watch.mjs';

export const CHECK_IN = 'bot.ouro.housesitter.check-in';
export const SWEEP = 'bot.ouro.housesitter.build-sweep';
const FULL = AGENTS.disk.label;
const FIX = 'housesitter fleet check-in --install';

export function installSweep(bin, { fleet = false, dry = false, onlyMissing = false } = {}) {
  return installAgent({
    label: SWEEP, program: [stableNode(process.execPath), bin, 'build-sweep', '--if-due', '--quiet'],
    env: { PATH: '/usr/bin:/bin:/usr/sbin', HOME: os.homedir(), ...(fleet ? { HOUSESITTER_FLEET_CLEANER: '1' } : {}) },
    every: 600, logName: 'housesitter-build-sweep.launchd.log', dry, onlyMissing,
  });
}

// A standalone install replaces the plist, and with it the ownership mark. Deploy only rewrites ProgramArguments.
function fleetOwned() {
  try { return fs.readFileSync(agentPath(SWEEP), 'utf8').includes('<key>HOUSESITTER_FLEET_CLEANER</key><string>1</string>'); }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

function read(op, target) {
  const r = spawnSync('/bin/launchctl', [op, target], { encoding: 'utf8', timeout: 5000 });
  if (op === 'print' && r.status === 113) return null;
  if (r.status !== 0) throw new Error(`launchctl ${op} failed: ${r.error?.message || r.stderr?.trim() || r.status}`);
  return r.stdout;
}

const jobName = (label) => label === FULL ? 'disk-prune' : 'build-sweep';
const missing = "nothing cleans this Mac's disk";
export const needsAttention = (r) => r && !['covered', 'off', 'removed'].includes(r.state);

export function cleanerLine(r) {
  const mark = needsAttention(r) ? '✗' : r.state === 'off' ? '○' : '✓';
  return `${mark} ${r.message}${r.error ? `: ${r.error}` : ''}${r.fix ? `. Run ${r.fix}` : ''}`;
}

function inspect(held) {
  if (held != null && !Array.isArray(held)) throw new Error('launchd_disabled must be a list of launchd labels');
  const gui = `gui/${process.getuid()}`;
  const disabled = disabledMap(read('print-disabled', gui));
  const off = (label) => held?.includes(label) || disabled.get(label);
  const status = (label) => {
    const job = jobName(label);
    if (off(label)) return { state: 'off', job, message: 'automatic disk cleanup is off on purpose' };
    const text = read('print', `${gui}/${label}`);
    if (text === null) {
      if (!fs.existsSync(agentPath(label))) return null;
      const fix = label === FULL ? 'housesitter restart-copilot --install-recovery --disk-prune --why "<who asked and why>"'
        : fleetOwned() ? FIX : 'housesitter build-sweep --install --why "<who asked and why>"';
      return { state: 'unloaded', job, message: `${missing}: the cleanup job is not loaded`, fix };
    }
    const a = parseAgent(text);
    if (!a.loaded) throw new Error(`launchctl did not report the state of ${job}`);
    if (a.exit || (!a.running && !a.starting && a.exit === null)) {
      return { state: 'failed', job, message: a.runs ? 'the last disk cleanup failed' : 'disk cleanup has not started', fix: 'housesitter restart-copilot --status' };
    }
    return { state: 'covered', job, message: `${job} is scheduled to clean this Mac's disk` };
  };
  const full = status(FULL);
  if (full?.state === 'covered') return full;
  const sweep = status(SWEEP);
  if (sweep?.state === 'covered') return sweep;
  // A full job, even an unloaded or deliberately disabled one, is never permission to start a second cleaner.
  return full ?? sweep ?? { state: 'missing', message: missing, fix: FIX };
}

async function removeSweep() {
  const r = await uninstallAgent({ label: SWEEP, verify: true });
  if (!r.ok) throw new Error(`could not unload build-sweep: ${r.error}`);
}

export async function diskCleaner({ held, bin, action = 'check' } = {}) {
  if (process.platform !== 'darwin') return null;
  try {
    if (action === 'remove') {
      if (!fleetOwned()) return null;
      await removeSweep();
      return { state: 'removed', job: 'build-sweep', message: 'removed the build-sweep job that check-in installed' };
    }
    const before = inspect(held);
    if (!['install', 'upgrade'].includes(action) || !fs.existsSync(agentPath(CHECK_IN))) return before;
    if (before.state === 'covered' && before.job === 'disk-prune' && fleetOwned()) {
      await removeSweep();
      return { ...before, message: `${before.message}; removed the extra build-sweep job` };
    }
    const repair = action === 'install' && before.state === 'unloaded' && before.job === 'build-sweep' && fleetOwned();
    if (before.state !== 'missing' && !repair) return before;
    const r = await installSweep(bin, { fleet: true, onlyMissing: !repair });
    const after = inspect(held);
    if (!r.ok) return { ...after, error: r.error || 'launchctl could not load build-sweep' };
    return after.state === 'covered' && !r.existing && !r.held ? { ...after, message: 'installed build-sweep to clean up idle build output' } : after;
  } catch (e) {
    return { state: 'unknown', message: "couldn't verify disk cleanup on this Mac", error: e.message, fix: 'housesitter doctor' };
  }
}
