// `housesitter admit`: may a new agent lane start on this Mac now? Coordinators and lane placers ask before they start a
// session, a subagent or a heavy run; Housesitter cannot stop the app from starting one, so the gate is the agreement.
// Each load-shed pass (every 30 s) records the answer in admission.json; `admit` reads it while it is fresh and measures
// live otherwise. It holds while swap is at least swap_pct full, while max_busy or more sessions are mid-turn, or (when
// load_per_core is set) while the 1-minute load is over load_per_core x cores. Exit 0 admits; 75 (EX_TEMPFAIL) holds.
// `admit --wait <seconds>` waits for a pass that admits, up to that long.
// Config (top level of config.json):
//   "admission": { "enabled": true, "swap_pct": 90, "max_busy": 14 /* null: no cap */, "load_per_core": null }
import path from 'node:path';
import { readJson, writeJson } from './recovery.mjs';

export const AD = { swapPct: 90, maxBusy: 14, freshMs: 120_000, holdExit: 75 };

const num = (v, d) => (Number(v) > 0 ? Number(v) : d);

export function settings(cfg = {}) {
  const c = cfg.admission || {};
  return {
    enabled: c.enabled !== false,
    swapPct: num(c.swap_pct, AD.swapPct),
    maxBusy: c.max_busy === null ? null : num(c.max_busy, AD.maxBusy),
    loadPerCore: Number(c.load_per_core) > 0 ? Number(c.load_per_core) : null,
  };
}

// Pure. m: { swapPct, busy, load1, cores } (any may be null when unknown; an unknown reading never holds).
export function decide(m, s) {
  if (!s.enabled) return { hold: false, why: ['admission disabled in config'] };
  const why = [];
  if (m.swapPct != null && m.swapPct >= s.swapPct) why.push(`swap ${Math.round(m.swapPct)}% full (hold at ${s.swapPct}%)`);
  if (s.maxBusy != null && m.busy != null && m.busy >= s.maxBusy) why.push(`${m.busy} sessions busy (cap ${s.maxBusy})`);
  if (s.loadPerCore != null && m.load1 != null && m.cores && m.load1 > s.loadPerCore * m.cores) why.push(`load ${m.load1.toFixed(1)} over ${s.loadPerCore * m.cores}`);
  return { hold: why.length > 0, why };
}

export function record({ now, m, s }) {
  const d = decide(m, s);
  return {
    at: new Date(now).toISOString(), hold: d.hold, why: d.why,
    swap_pct: m.swapPct == null ? null : Math.round(m.swapPct), busy: m.busy ?? null,
    load1: m.load1 == null ? null : Number(m.load1.toFixed(2)), cores: m.cores ?? null,
  };
}

export const file = (state) => path.join(state, 'admission.json');
export const write = (state, row) => writeJson(file(state), row);

// A recorded answer while it is fresh, else a live one. deps: { now, read, measure: async () => m, cfg }
export async function answer(deps) {
  const now = deps.now();
  const last = deps.read();
  if (last && now - Date.parse(last.at) <= AD.freshMs) return { ...last, source: 'pass' };
  return { ...record({ now, m: await deps.measure(), s: settings(deps.cfg()) }), source: 'live' };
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

export const render = (a) => (a.hold ? `hold: ${a.why.join('; ')}` : `admit: swap ${a.swap_pct ?? '?'}%, ${a.busy ?? '?'} busy, load ${a.load1 ?? '?'}`) + ` (${a.source || 'pass'} ${a.at})`;

export const readState = (state) => readJson(file(state), null);
