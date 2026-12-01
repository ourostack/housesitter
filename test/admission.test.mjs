import test from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../src/admission.mjs';

const s = A.settings({});

test('admission holds on swap at the limit or busy at the cap, and admits under both', () => {
  assert.equal(A.decide({ swapPct: 89, busy: 13, load1: 90, cores: 18 }, s).hold, false);
  assert.deepEqual(A.decide({ swapPct: 90, busy: 3 }, s).why, ['swap 90% full (hold at 90%)']);
  assert.deepEqual(A.decide({ swapPct: 40, busy: 14 }, s).why, ['14 sessions busy (cap 14)']);
  assert.equal(A.decide({ swapPct: 95, busy: 20 }, s).why.length, 2);
});

test('admission: unknown readings never hold; config can disable, uncap busy or add a load limit', () => {
  assert.equal(A.decide({ swapPct: null, busy: null, load1: null }, s).hold, false);
  assert.equal(A.decide({ swapPct: 99, busy: 30 }, A.settings({ admission: { enabled: false } })).hold, false);
  assert.equal(A.decide({ swapPct: 10, busy: 30 }, A.settings({ admission: { max_busy: null } })).hold, false);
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

  let busy = 16;
  const w = await A.admit(deps(null, () => ({ swapPct: 50, busy: busy-- })), 5 * 60_000, 30_000);
  assert.equal(w.hold, false);
  assert.equal(w.busy, 13);
  const gaveUp = await A.admit(deps(null, () => ({ swapPct: 95, busy: 1 })), 60_000, 30_000);
  assert.equal(gaveUp.hold, true);
});
