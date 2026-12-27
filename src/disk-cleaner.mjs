// The scheduled check-in runs the new release even when the updater that made it live was an older one.
// Only that job and an explicit install may add a cleaner; doctor and a one-off check-in just look.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { judgeAgent, parseAgent } from './agent-health.mjs';
import { disabledMap } from './calendar-jobs.mjs';
import { configPath } from './config.mjs';
import { AGENTS, agentPath, installAgent, run, uninstallAgent } from './recovery.mjs';
import { stableNode } from './watch.mjs';

export const CHECK_IN = 'bot.ouro.housesitter.check-in';
export const SWEEP = 'bot.ouro.housesitter.build-sweep';
const FULL = AGENTS.disk.label;
const FIX = 'housesitter fleet check-in --install';

// launchd inherits neither the installing shell's config override nor its working directory.
export function checkInEnv() {
  return { PATH: '/usr/bin:/bin:/usr/sbin', HOME: os.homedir(),
    ...(process.env.HOUSESITTER_CONFIG ? { HOUSESITTER_CONFIG: path.resolve(configPath()) } : {}) };
}

export function installSweep(bin, { fleet = false, dry = false } = {}) {
  return installAgent({
    label: SWEEP, program: [stableNode(process.execPath), bin, 'build-sweep', '--if-due', '--quiet'],
    env: { ...checkInEnv(), ...(fleet ? { HOUSESITTER_FLEET_CLEANER: '1' } : {}) },
    every: 600, logName: 'housesitter-build-sweep.launchd.log', dry, onlyMissing: fleet,
  });
}

// A standalone install replaces the plist, and with it the ownership mark. Deploy only rewrites ProgramArguments.
function fleetConfig() {
  let text;
  try { text = fs.readFileSync(agentPath(SWEEP), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (!text.includes('<key>HOUSESITTER_FLEET_CLEANER</key><string>1</string>')) return null;
  const saved = text.match(/<key>HOUSESITTER_CONFIG<\/key>\s*<string>([^<]*)<\/string>/)?.[1];
  return saved?.replaceAll('&lt;', '<').replaceAll('&amp;', '&') ?? configPath({});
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
  let starting = false;
  const status = (label) => {
    const job = jobName(label);
    if (off(label)) return { state: 'off', job, message: 'automatic disk cleanup is off on purpose' };
    const text = read('print', `${gui}/${label}`);
    if (text === null) {
      if (!fs.existsSync(agentPath(label))) return null;
      const fix = label === FULL ? 'housesitter restart-copilot --install-recovery --disk-prune --why "<who asked and why>"'
        : fleetConfig() ? FIX : 'housesitter build-sweep --install --why "<who asked and why>"';
      return { state: 'unloaded', job, message: `${missing}: the cleanup job is not loaded`, fix };
    }
    const a = parseAgent(text);
    if (!a.loaded) throw new Error(`launchctl did not report the state of ${job}`);
    const health = judgeAgent({ label, a });
    if (health.state !== 'ok') {
      if (label === SWEEP && (health.no_answer || !a.runs)) starting = true;
      return { state: 'failed', job, message: health.bad_run ? 'the last disk cleanup failed' : 'disk cleanup has not started', fix: 'housesitter restart-copilot --status' };
    }
    return { state: 'covered', job, message: `${job} is scheduled to clean this Mac's disk` };
  };
  const full = status(FULL);
  if (full?.state === 'covered') return { report: full, full, sweepOff: off(SWEEP) };
  const sweep = status(SWEEP);
  // A disabled job is not an explanation for the other job failing.
  const report = sweep?.state === 'covered' || (full?.state === 'off' && sweep) ? sweep
    : full ?? sweep ?? { state: 'missing', message: missing, fix: FIX };
  return { report, full, starting, sweepOff: off(SWEEP) };
}

// bootstrap returns before the first process has necessarily made it through xpcproxy.
async function afterLoad(held) {
  let result = inspect(held);
  for (let i = 0; result.starting && i < 5; i++) {
    await wait(200);
    result = inspect(held);
  }
  return result.report;
}

async function removeSweep() {
  const r = await uninstallAgent({ label: SWEEP, verify: true });
  if (!r.ok) throw new Error(`could not unload build-sweep: ${r.error}`);
}

export async function diskCleaner({ held, bin, action = 'check' } = {}) {
  if (process.platform !== 'darwin') return null;
  try {
    if (action === 'remove') {
      if (!fleetConfig()) return null;
      await removeSweep();
      return { state: 'removed', job: 'build-sweep', message: 'removed the build-sweep job that check-in installed' };
    }
    let { report: before, full, sweepOff, starting } = inspect(held);
    if (action === 'held' && (sweepOff || full?.state === 'off')) {
      // A held install didn't replace the old check-in. Its previous config could put the sweep right back.
      if (fs.existsSync(agentPath(CHECK_IN))) {
        const r = await uninstallAgent({ label: CHECK_IN, verify: true });
        if (!r.ok) throw new Error(`could not unload the previous check-in: ${r.error}`);
      }
      if (fleetConfig()) await removeSweep();
      return inspect(held).report;
    }
    if (!['install', 'upgrade'].includes(action) || !fs.existsSync(agentPath(CHECK_IN))) return before;
    const saved = fleetConfig();
    if (full?.state === 'covered' && saved) {
      await removeSweep();
      return { ...before, message: `${before.message}; removed the extra build-sweep job` };
    }
    // A loaded job keeps its old environment, even when check-in was installed again with another config.
    if (action === 'install' && saved && (sweepOff || full?.state === 'off' || saved !== path.resolve(configPath()))) {
      await removeSweep();
      ({ report: before, full, starting } = inspect(held));
    }
    // A failed bootstrap can leave our plist behind. Retry only the load, never boot out a concurrent install.
    if (!full && before.state === 'unloaded' && saved === path.resolve(configPath())) {
      const r = await run('/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, agentPath(SWEEP)]);
      const report = await afterLoad(held);
      return r.code && report.state === 'unloaded' ? { ...report, error: r.stderr.trim() || `launchctl bootstrap exited ${r.code}` } : report;
    }
    if (starting && saved) return await afterLoad(held);
    if (before.state !== 'missing') return before;
    const r = await installSweep(bin, { fleet: true });
    const after = await afterLoad(held);
    if (!r.ok) return { ...after, error: r.error || 'launchctl could not load build-sweep' };
    return after.state === 'covered' && !r.existing && !r.held ? { ...after, message: 'installed build-sweep to clean up idle build output' } : after;
  } catch (e) {
    if (action === 'remove') return { state: 'remove-failed', job: 'build-sweep', message: 'could not remove the disk cleaner', error: e.message, fix: 'housesitter fleet check-in --uninstall' };
    return { state: 'unknown', message: "couldn't verify disk cleanup on this Mac", error: e.message, fix: 'housesitter doctor' };
  }
}
