import path from 'node:path';
import { iso } from './recovery.mjs';

export const MEMORY_APPS = ['Orca', 'BlueBubbles', 'Messages'];
export const MEMORY_FREE_LIMIT = 10;
export const MEMORY_SIGNAL_GAP = 60 * 60 * 1000;
const BEAT_GAP = 100000;

const executableFor = (process) => process?.command === process.executable
  || process?.command?.startsWith(`${process.executable} `);

export function parseProcesses(text) {
  return String(text).split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\S+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/.exec(line);
    if (!m) return [];
    const [, pid, state, rss, started, command] = m;
    return [{ pid: Number(pid), state, rssKb: Number(rss), started, command }];
  });
}

export function parseMemoryPressure(text, code = 0) {
  if (code !== 0) return null;
  const freePercent = Number(/System-wide memory free percentage:\s*(\d+(?:\.\d+)?)%/i.exec(String(text))?.[1]);
  return Number.isFinite(freePercent) && freePercent >= 0 && freePercent <= 100
    ? { freePercent, short: freePercent <= MEMORY_FREE_LIMIT }
    : null;
}

export function largestResidents(processes, limit = 3) {
  return processes.filter((p) => Number.isSafeInteger(p.rssKb) && p.rssKb > 0 && typeof p.command === 'string')
    .sort((a, b) => b.rssKb - a.rssKb)
    .slice(0, limit)
    .map((p) => ({
      process: path.basename(p.command.split(/\s+/)[0]).replace(/[^A-Za-z0-9._ -]/g, '').slice(0, 48) || 'unknown process',
      resident_mb: Math.round(p.rssKb / 1024),
    }));
}

const identity = (app, proc) => ({
  pid: proc.pid,
  started: proc.started,
  executable: app.executable,
  bundle: app.bundle,
});

const sameIdentity = (a, b) => a && b && a.pid === b.pid && a.started === b.started
  && a.executable === b.executable && a.bundle === b.bundle;

const appNamed = (apps, name) => apps.find((a) => a.name === name
  && Number.isSafeInteger(a.pid) && a.pid > 1 && typeof a.executable === 'string'
  && typeof a.bundle === 'string');

const processOf = (processes, app) => processes.find((p) => p.pid === app.pid
  && typeof p.started === 'string' && p.started.length > 0
  && executableFor({ ...p, executable: app.executable }));

const stopped = (p) => /^T/.test(p?.state || '') && !String(p?.state || '').includes('X');

function appProblem(pressure, actions, unknown) {
  if (pressure?.short) {
    const action = actions.length
      ? `sent SIGCONT to ${actions.map((a) => a.app).join(', ')}`
      : 'is checking listed apps and will only resume a stopped app after repeated failed checks';
    return `This Mac ran short of memory. Housesitter ${action}. No apps were quit.`;
  }
  if (!pressure && unknown) return 'Housesitter could not read memory or app state, so it sent no signal and left apps alone.';
  return null;
}

export async function memoryPass(previous = {}, deps, now = Date.now()) {
  const state = { ...previous, apps: { ...(previous.apps || {}) }, lastSignals: { ...(previous.lastSignals || {}) } };
  const [pressure, apps, processes] = await Promise.all([
    Promise.resolve().then(() => deps.pressure()).catch(() => null),
    Promise.resolve().then(() => deps.apps()).catch(() => null),
    Promise.resolve().then(() => deps.processes()).catch(() => null),
  ]);
  const users = largestResidents(processes || []);
  const signals = [];
  const unknown = !pressure || !apps || !processes;

  for (const name of MEMORY_APPS) {
    const app = appNamed(apps || [], name);
    const proc = app && processOf(processes || [], app);
    if (!app || !proc) {
      delete state.apps[name];
      continue;
    }

    const key = identity(app, proc);
    const checked = await Promise.resolve().then(() => deps.probe(name, app.pid)).catch(() => 'unavailable');
    if (checked === 'ok') {
      delete state.apps[name];
      continue;
    }
    if (checked !== 'unresponsive') {
      delete state.apps[name];
      continue;
    }

    const prior = state.apps[name];
    const consecutive = sameIdentity(prior, key) && now - prior.lastAt <= BEAT_GAP;
    const streak = { ...key, count: consecutive ? prior.count + 1 : 1, lastAt: now };
    state.apps[name] = streak;
    if (streak.count < 2 || !pressure?.short || !stopped(proc)) continue;
    if (Number.isSafeInteger(state.lastSignals[name]) && now - state.lastSignals[name] < MEMORY_SIGNAL_GAP) continue;

    const [liveApps, liveProcesses] = await Promise.all([
      Promise.resolve().then(() => deps.apps()).catch(() => null),
      Promise.resolve().then(() => deps.processes()).catch(() => null),
    ]);
    const liveApp = appNamed(liveApps || [], name);
    const liveProcess = liveApp && processOf(liveProcesses || [], liveApp);
    if (!sameIdentity(key, liveApp && liveProcess && identity(liveApp, liveProcess)) || !stopped(liveProcess)) continue;

    const event = {
      kind: 'memory-sigcont',
      at: iso(now),
      app: name,
      pid: app.pid,
      started: proc.started,
      free_percent: pressure.freePercent,
      resident_mb: Math.round(proc.rssKb / 1024),
    };
    await deps.record(event);
    if (await deps.signal(app.pid)) {
      state.lastSignals[name] = now;
      signals.push(event);
    }
  }

  const shouldTell = Boolean(pressure?.short)
    && (!Number.isSafeInteger(state.toldAt) || now - state.toldAt >= MEMORY_SIGNAL_GAP);
  const message = shouldTell
    ? `This Mac ran short of memory (free memory ${pressure.freePercent}%). Largest resident-memory users: ${users.map((u) => `${u.process} ${u.resident_mb} MB`).join('; ') || 'not known'}. ${signals.length ? `Housesitter sent SIGCONT to ${signals.map((s) => s.app).join(', ')} after repeated failed app checks.` : 'Housesitter sent no signal because no stopped app met the checks.'} No apps were quit.`
    : null;
  if (shouldTell) state.toldAt = now;
  return {
    state,
    pressure,
    users,
    signals,
    message,
    problem: appProblem(pressure, signals, unknown),
    unknown,
  };
}
