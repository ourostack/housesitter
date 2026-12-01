// `housesitter admit`: may a new agent lane start on this Mac now? Coordinators and lane placers ask before they start a
// session, a subagent or a heavy run; Housesitter cannot stop the app from starting one, so the gate is the agreement.
// Each load-shed pass (every 30 s) records the answer in admission.json; `admit` reads it while it is fresh and measures
// live otherwise. It holds on live memory pressure: while the kernel's pressure level is at least pressure_level (1 normal,
// 2 warning, 4 critical) or while pages swap out faster than swapout_per_s, measured against the previous reading. Swap
// used / total is not pressure: macOS grows swap files on demand and keeps them, so it stays near full long after the
// pressure has passed; swap_pct holds on it only when set. It also holds while the 5-minute load is over load5_per_core
// x cores. Busy sessions mostly wait on a model rather than use the machine, so max_busy (a cap on mid-turn sessions)
// and load_per_core (the 1-minute load) hold only when set. Exit 0 admits; 75 holds.
// `admit --wait <seconds>` waits for a pass that admits, up to that long.
// Config (top level of config.json):
//   "admission": { "enabled": true, "pressure_level": 2, "swapout_per_s": 100, "swap_pct": null,
//                  "load5_per_core": 2, "max_busy": null, "load_per_core": null }   /* null turns a limit off */
import path from 'node:path';
import { readJson, writeJson } from './recovery.mjs';

export const AD = { pressureLevel: 2, swapoutPerS: 100, load5PerCore: 2, freshMs: 120_000, rateWindowMs: 600_000, holdExit: 75 };

const num = (v, d) => (Number(v) > 0 ? Number(v) : d);

export function settings(cfg = {}) {
  const c = cfg.admission || {};
  return {
    enabled: c.enabled !== false,
    pressureLevel: c.pressure_level === null ? null : num(c.pressure_level, AD.pressureLevel),
    swapoutPerS: c.swapout_per_s === null ? null : num(c.swapout_per_s, AD.swapoutPerS),
    swapPct: Number(c.swap_pct) > 0 ? Number(c.swap_pct) : null,
    load5PerCore: c.load5_per_core === null ? null : num(c.load5_per_core, AD.load5PerCore),
    maxBusy: Number(c.max_busy) > 0 ? Number(c.max_busy) : null,
    loadPerCore: Number(c.load_per_core) > 0 ? Number(c.load_per_core) : null,
  };
}

// Pages swapped out per second since the previous reading, or null without a usable one (none, too close, too old, or
// the counter went back after a reboot).
export function swapoutRate(prev, now, swapouts) {
  if (swapouts == null || prev?.swapouts == null || !prev.at) return null;
  const dt = now - Date.parse(prev.at);
  if (!(dt >= 5_000 && dt <= AD.rateWindowMs) || swapouts < prev.swapouts) return null;
  return (swapouts - prev.swapouts) / (dt / 1000);
}

// Pure. m: { pressure, swapoutPerS, swapPct, busy, load1, load5, cores } (any may be null when unknown; an unknown reading
// never holds).
export function decide(m, s) {
  if (!s.enabled) return { hold: false, why: ['admission disabled in config'] };
  const why = [];
  if (s.pressureLevel != null && m.pressure != null && m.pressure >= s.pressureLevel) why.push(`memory pressure level ${m.pressure} (hold at ${s.pressureLevel})`);
  if (s.swapoutPerS != null && m.swapoutPerS != null && m.swapoutPerS > s.swapoutPerS) why.push(`swapping out ${Math.round(m.swapoutPerS)} pages/s (hold over ${s.swapoutPerS})`);
  if (s.swapPct != null && m.swapPct != null && m.swapPct >= s.swapPct) why.push(`swap ${Math.round(m.swapPct)}% full (hold at ${s.swapPct}%)`);
  if (s.load5PerCore != null && m.load5 != null && m.cores && m.load5 > s.load5PerCore * m.cores) why.push(`5-minute load ${m.load5.toFixed(1)} over ${s.load5PerCore * m.cores}`);
  if (s.maxBusy != null && m.busy != null && m.busy >= s.maxBusy) why.push(`${m.busy} sessions busy (cap ${s.maxBusy})`);
  if (s.loadPerCore != null && m.load1 != null && m.cores && m.load1 > s.loadPerCore * m.cores) why.push(`load ${m.load1.toFixed(1)} over ${s.loadPerCore * m.cores}`);
  return { hold: why.length > 0, why };
}

// m may carry swapouts (the cumulative counter); prev is the last recorded row, used for the rate.
export function record({ now, m, s, prev = null }) {
  const rate = m.swapoutPerS !== undefined ? m.swapoutPerS : swapoutRate(prev, now, m.swapouts ?? null);
  const d = decide({ ...m, swapoutPerS: rate }, s);
  return {
    at: new Date(now).toISOString(), hold: d.hold, why: d.why,
    pressure: m.pressure ?? null, swapouts: m.swapouts ?? null, swapout_per_s: rate == null ? null : Number(rate.toFixed(1)),
    swap_pct: m.swapPct == null ? null : Math.round(m.swapPct), busy: m.busy ?? null,
    load1: m.load1 == null ? null : Number(m.load1.toFixed(2)), load5: m.load5 == null ? null : Number(m.load5.toFixed(2)), cores: m.cores ?? null,
  };
}

export const file = (state) => path.join(state, 'admission.json');
export const write = (state, row) => writeJson(file(state), row);

// A recorded answer while it is fresh, else a live one. deps: { now, read, measure: async () => m, cfg }
export async function answer(deps) {
  const now = deps.now();
  const last = deps.read();
  if (last && now - Date.parse(last.at) <= AD.freshMs) return { ...last, source: 'pass' };
  return { ...record({ now, m: await deps.measure(), s: settings(deps.cfg()), prev: last }), source: 'live' };
}

// Waits up to waitMs for an answer that admits. deps add sleep(ms).
export async function admit(deps, waitMs = 0, pollMs = 30_000) {
  const until = deps.now() + waitMs;
  for (;;) {
    const a = await answer(deps);
    if (!a.hold || deps.now() >= until) return a;
    await deps.sleep(Math.min(pollMs, Math.max(0, until - deps.now())));
  }
}

export const render = (a) => (a.hold ? `hold: ${a.why.join('; ')}` : `admit: pressure ${a.pressure ?? '?'}, swapping out ${a.swapout_per_s ?? '?'}/s, ${a.busy ?? '?'} busy, 5-minute load ${a.load5 ?? '?'}`) + ` (${a.source || 'pass'} ${a.at})`;

export const readState = (state) => readJson(file(state), null);

// `sysctl -n kern.memorystatus_vm_pressure_level` and the vm_stat Swapouts counter; null when unreadable.
export const parsePressure = (out) => { const n = parseInt(String(out ?? '').trim(), 10); return Number.isFinite(n) ? n : null; };
export const parseSwapouts = (out) => { const m = /Swapouts:\s+(\d+)/.exec(String(out ?? '')); return m ? Number(m[1]) : null; };
