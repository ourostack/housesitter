import path from 'node:path';
import { iso, recordIncident, run } from './recovery.mjs';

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
      : unknown ? 'could not confirm app state and sent no signal'
      : 'is checking listed apps and will only resume a stopped app after repeated failed checks';
    return `This Mac ran short of memory. Housesitter ${action}. No apps were quit.`;
  }
  if (unknown) return 'Housesitter could not confirm memory or app state, so it sent no signal and left apps alone.';
  return null;
}

export async function memoryPass(previous = {}, deps, now = Date.now()) {
  const state = { ...previous, apps: { ...(previous.apps || {}) }, lastSignals: { ...(previous.lastSignals || {}) }, lastAttempts: { ...(previous.lastAttempts || {}) } };
  const [pressure, apps, processes] = await Promise.all([
    Promise.resolve().then(() => deps.pressure()).catch(() => null),
    Promise.resolve().then(() => deps.apps()).catch(() => null),
    Promise.resolve().then(() => deps.processes()).catch(() => null),
  ]);
  const users = largestResidents(processes || []);
  const signals = [];
  const failedSignals = [];
  const candidates = [];
  let unknown = !pressure || !apps || !processes;

  const checks = await Promise.all(MEMORY_APPS.map(async (name) => {
    const app = appNamed(apps || [], name);
    const proc = app && processOf(processes || [], app);
    if (!app || !proc) return { name };
    const checked = await Promise.resolve().then(() => deps.probe(name, app.pid)).catch(() => 'unavailable');
    return { name, app, proc, checked };
  }));

  for (const { name, app, proc, checked } of checks) {
    if (!app || !proc) {
      if (app && !proc) unknown = true;
      delete state.apps[name];
      continue;
    }

    const key = identity(app, proc);
    if (checked === 'ok') {
      delete state.apps[name];
      continue;
    }
    if (checked !== 'unresponsive') {
      if (checked === 'unavailable') unknown = true;
      delete state.apps[name];
      continue;
    }

    const prior = state.apps[name];
    const consecutive = sameIdentity(prior, key) && now >= prior.lastAt && now - prior.lastAt <= BEAT_GAP;
    const streak = { ...key, count: consecutive ? prior.count + 1 : 1, lastAt: now };
    state.apps[name] = streak;
    if (streak.count < 2 || !pressure?.short || !stopped(proc)) continue;
    const lastSignal = state.lastSignals[name] || 0;
    const lastAttempt = state.lastAttempts[name] || 0;
    if (lastSignal && now - lastSignal < MEMORY_SIGNAL_GAP) continue;
    if (lastAttempt && now - lastAttempt < 30000) continue;

    const event = {
      kind: 'memory-sigcont',
      at: iso(now),
      app: name,
      pid: app.pid,
      started: proc.started,
      free_percent: pressure.freePercent,
      resident_mb: Math.round(proc.rssKb / 1024),
      process_state: proc.state,
    };
    state.lastAttempts[name] = now;
    await deps.record({ ...event, kind: 'memory-sigcont-attempt' });
    candidates.push({ name, app, proc, key, event });
  }

  if (candidates.length) {
    const [finalPressure, finalApps, finalProcesses] = await Promise.all([
      Promise.resolve().then(() => deps.pressure()).catch(() => null),
      Promise.resolve().then(() => deps.apps()).catch(() => null),
      Promise.resolve().then(() => deps.processes()).catch(() => null),
    ]);
    for (const { name, app, key, event } of candidates) {
      const finalApp = appNamed(finalApps || [], name);
      const finalProcess = finalApp && processOf(finalProcesses || [], finalApp);
      if (!finalPressure?.short || !sameIdentity(key, finalApp && finalProcess && identity(finalApp, finalProcess)) || !stopped(finalProcess)) continue;
      if (await deps.signal(app.pid)) {
        state.lastSignals[name] = now;
        signals.push(event);
        try { await deps.record({ ...event, kind: 'memory-sigcont-sent' }); } catch { unknown = true; }
      } else {
        failedSignals.push(name);
        unknown = true;
      }
    }
  }

  const shouldTell = Boolean(pressure?.short) && (signals.length > 0 || failedSignals.length > 0
    || !Number.isSafeInteger(state.toldAt) || now - state.toldAt >= MEMORY_SIGNAL_GAP);
  const message = shouldTell
    ? `This Mac ran short of memory (free memory ${pressure.freePercent}%). Largest resident-memory users: ${users.map((u) => `${u.process} ${u.resident_mb} MB`).join('; ') || 'not known'}. ${signals.length ? `Housesitter sent SIGCONT to ${signals.map((s) => s.app).join(', ')} after repeated failed app checks.` : failedSignals.length ? `Housesitter tried SIGCONT for ${failedSignals.join(', ')} but could not confirm it was sent.` : unknown ? 'Housesitter could not confirm all app checks and sent no signal.' : 'Housesitter sent no signal because no stopped app met the checks.'} No apps were quit.`
    : null;
  if (shouldTell) state.toldAt = now;
  let problem = appProblem(pressure, signals, unknown);
  if (problem) state.pageProblem = { at: now, text: problem };
  else if (state.pageProblem && now - state.pageProblem.at < MEMORY_SIGNAL_GAP) {
    problem = state.pageProblem.text.replace('This Mac ran short', 'This Mac recently ran short');
  } else delete state.pageProblem;
  return {
    state,
    pressure,
    users,
    signals,
    failedSignals,
    message,
    problem,
    unknown,
  };
}

const APPLICATIONS = `ObjC.import("AppKit");
const apps = $.NSWorkspace.sharedWorkspace.runningApplications, out = [];
for (let i = 0; i < apps.count; i++) {
  const app = apps.objectAtIndex(i);
  if (!app.localizedName || !app.bundleURL || !app.executableURL) continue;
  const name = ObjC.unwrap(app.localizedName);
  if (["Orca", "BlueBubbles", "Messages"].includes(name)) out.push({
    name, pid: Number(app.processIdentifier), bundle: ObjC.unwrap(app.bundleURL.path),
    executable: ObjC.unwrap(app.executableURL.path)
  });
}
JSON.stringify(out);`;

const ACCESSIBILITY = `ObjC.import("ApplicationServices");
function run(argv) {
  const app = $.AXUIElementCreateApplication(Number(argv[0]));
  $.AXUIElementSetMessagingTimeout(app, 2.0);
  const value = Ref(), code = Number($.AXUIElementCopyAttributeValue(app, $("AXWindows"), value));
  return JSON.stringify({ code });
}`;

const TRUST = `ObjC.import("ApplicationServices"); Boolean($.AXIsProcessTrusted());`;

export function realMemoryDeps({ state } = {}) {
  const osascript = async (script, args = [], timeoutMs = 5000) => run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, ...args], { timeoutMs });
  return {
    pressure: async () => {
      const r = await run('/usr/bin/memory_pressure', [], { timeoutMs: 2500 });
      return parseMemoryPressure(r.stdout, r.code);
    },
    apps: async () => {
      const r = await osascript(APPLICATIONS, [], 3000);
      if (r.code !== 0) return null;
      try { return JSON.parse(r.stdout); } catch { return null; }
    },
    processes: async () => {
      const r = await run('/bin/ps', ['-axo', 'pid=,state=,rss=,lstart=,command='], { timeoutMs: 2500 });
      return r.code === 0 ? parseProcesses(r.stdout) : null;
    },
    probe: async (_name, pid) => {
      const trusted = await osascript(TRUST, [], 1000);
      if (trusted.code !== 0 || !/^(?:true|1)$/i.test(trusted.stdout.trim())) return 'unavailable';
      const r = await osascript(ACCESSIBILITY, [String(pid)], 2500);
      if (r.timedOut) return 'unresponsive';
      if (r.code !== 0) return 'unavailable';
      try {
        const code = JSON.parse(r.stdout).code;
        return code === 0 ? 'ok' : code === -25204 ? 'unresponsive' : 'unavailable';
      } catch { return 'unavailable'; }
    },
    signal: async (pid) => {
      try { process.kill(pid, 'SIGCONT'); return true; } catch { return false; }
    },
    record: async (event) => recordIncident(state, event),
  };
}
