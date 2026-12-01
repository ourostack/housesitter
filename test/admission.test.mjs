import test from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../src/admission.mjs';

const s = A.settings({});

test('admission holds on live memory pressure or busy at the cap, not on how full swap is', () => {
  assert.equal(A.decide({ swapPct: 93, pressure: 1, swapoutPerS: 0, busy: 13 }, s).hold, false);
  assert.deepEqual(A.decide({ pressure: 2, busy: 3 }, s).why, ['memory pressure level 2 (hold at 2)']);
  assert.deepEqual(A.decide({ pressure: 1, swapoutPerS: 250, busy: 3 }, s).why, ['swapping out 250 pages/s (hold over 100)']);
  assert.equal(A.decide({ pressure: 1, swapoutPerS: 100, busy: 3 }, s).hold, false);
  assert.equal(A.decide({ pressure: 1, busy: 25, load5: 20, cores: 18 }, s).hold, false);
  assert.deepEqual(A.decide({ pressure: 1, busy: 3, load5: 37, cores: 18 }, s).why, ['5-minute load 37.0 over 36']);
  assert.equal(A.decide({ pressure: 1, busy: 3, load5: 36, cores: 18 }, s).hold, false);
  assert.equal(A.decide({ pressure: 4, load5: 50, cores: 18 }, s).why.length, 2);
  assert.deepEqual(A.decide({ pressure: 1, busy: 14 }, A.settings({ admission: { max_busy: 14 } })).why, ['14 sessions busy (cap 14)']);
  const swapCap = A.settings({ admission: { swap_pct: 90 } });
  assert.equal(A.decide({ swapPct: 93, pressure: 1, busy: 1 }, swapCap).hold, true);
});

test('the swapout rate comes from the previous reading, and a missing, too-close, too-old or reset one gives none', () => {
  const t = Date.parse('2026-12-01T18:00:00Z');
  const prev = { at: new Date(t - 30_000).toISOString(), swapouts: 1000 };
  assert.equal(A.swapoutRate(prev, t, 7000), 200);
  assert.equal(A.swapoutRate(null, t, 7000), null);
  assert.equal(A.swapoutRate({ ...prev, at: new Date(t - 2_000).toISOString() }, t, 7000), null);
  assert.equal(A.swapoutRate({ ...prev, at: new Date(t - 11 * 60_000).toISOString() }, t, 7000), null);
  assert.equal(A.swapoutRate(prev, t, 10), null);
  const row = A.record({ now: t, m: { pressure: 1, swapouts: 7000, swapPct: 93, busy: 2 }, s, prev });
  assert.deepEqual([row.hold, row.swapout_per_s, row.swapouts, row.pressure], [true, 200, 7000, 1]);
  assert.equal(A.record({ now: t, m: { pressure: 1, swapouts: 1030, swapPct: 93, busy: 2 }, s, prev }).hold, false);
  assert.equal(A.parsePressure('1\n'), 1);
  assert.equal(A.parseSwapouts('Swapins:   5468144.\nSwapouts:   8328016.\n'), 8328016);
  assert.equal(A.parseSwapouts(''), null);
});

test('admission: unknown readings never hold; config can disable, uncap busy or add a load limit', () => {
  assert.equal(A.decide({ pressure: null, swapoutPerS: null, swapPct: null, busy: null, load1: null }, s).hold, false);
  assert.equal(A.decide({ pressure: 4, busy: 30 }, A.settings({ admission: { enabled: false } })).hold, false);
  assert.equal(A.decide({ pressure: 4, swapoutPerS: 999 }, A.settings({ admission: { pressure_level: null, swapout_per_s: null } })).hold, false);
  assert.equal(A.decide({ load5: 90, cores: 18 }, A.settings({ admission: { load5_per_core: null } })).hold, false);
  const l = A.settings({ admission: { load_per_core: 4 } });
  assert.equal(A.decide({ swapPct: 10, busy: 1, load1: 73, cores: 18 }, l).hold, true);
  assert.equal(A.decide({ swapPct: 10, busy: 1, load1: 72, cores: 18 }, l).hold, false);
});

test('admit uses a fresh pass record, measures live when it is stale, and waits until a reading admits', async () => {
  let t = Date.parse('2026-12-01T18:00:00Z');
  const held = { at: new Date(t - 60_000).toISOString(), hold: true, why: ['x'] };
  let measured = 0;
  const deps = (read, m) => ({ now: () => t, read: () => read, cfg: () => ({}), measure: async () => { measured += 1; return m(); }, sleep: async (ms) => { t += ms; } });

  assert.equal((await A.answer(deps(held, () => ({})))).source, 'pass');
  assert.equal(measured, 0);
  const stale = { ...held, at: new Date(t - 10 * 60_000).toISOString() };
  const live = await A.answer(deps(stale, () => ({ swapPct: 20, busy: 2, load1: 10, cores: 18 })));
  assert.deepEqual([live.source, live.hold], ['live', false]);

  let load5 = 39;
  const w = await A.admit(deps(null, () => ({ pressure: 1, busy: 25, load5: load5--, cores: 18 })), 5 * 60_000, 30_000);
  assert.equal(w.hold, false);
  assert.equal(w.load5, 36);
  const gaveUp = await A.admit(deps(null, () => ({ pressure: 4, busy: 1 })), 60_000, 30_000);
  assert.equal(gaveUp.hold, true);
});
