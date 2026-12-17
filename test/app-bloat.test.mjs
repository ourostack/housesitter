import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, settings, parseFootprint, parseFootprints, parseIdle, parseSwap, runtimePids, webContentPids, pass } from '../src/app-bloat.mjs';

const s = settings({});
const base = { webMb: 11000, idleMs: 40 * 60000, busy: 0, lastRestartAt: null, restarting: false, now: 1e12 };

test('restarts when big, idle, nothing mid-turn', () => assert.equal(decide(base, s).restart, true));
test('holds under the limit', () => assert.equal(decide({ ...base, webMb: 5000 }, s).restart, false));
test('holds when someone is at the keyboard', () => assert.match(decide({ ...base, idleMs: 10 * 60000 }, s).why, /keyboard/));
test('holds when a session is mid-turn', () => assert.match(decide({ ...base, busy: 2 }, s).why, /mid-turn/));
test('once a night at most', () => assert.match(decide({ ...base, lastRestartAt: base.now - 3600000 }, s).why, /once a night/));
test('allows again after the gap', () => assert.equal(decide({ ...base, lastRestartAt: base.now - 20 * 3600000 }, s).restart, true));
test('unknowns hold', () => {
  for (const k of ['webMb', 'idleMs', 'busy']) assert.equal(decide({ ...base, [k]: null }, s).restart, false);
});
test('disabled and config', () => {
  assert.equal(decide(base, settings({ app_bloat: { enabled: false } })).restart, false);
  assert.equal(settings({ app_bloat: { limit_gb: 8 } }).limitMb, 8192);
});
test('parsers', () => {
  assert.equal(parseFootprint('Footprint: 11 GB (16384 bytes per page)'), 11264);
  assert.equal(parseIdle('"HIDIdleTime" = 1800000000000'), 1800000);
  assert.deepEqual(webContentPids('  12 /x/com.apple.WebKit.WebContent\n  13 /x/Other\n'), [12]);
});

const mk = (o = {}) => { const calls = []; let st = null; return { calls, d: { now: () => 1e12, cfg: () => ({}), webMb: () => ({ mb: 11000, pids: [5] }), idleMs: () => 3e6, busy: async () => 0, restarting: () => false, detach: async (w) => { calls.push(w); return { ok: true, log: 'l' }; }, readState: () => st, writeState: (x) => { st = x; }, ...o } }; };
test('pass restarts once and records it', async () => {
  const { calls, d } = mk();
  assert.equal((await pass({}, d)).action, 'restarted');
  assert.equal(d.readState().lastRestartAt, null, 'starting the job reserves a slot but does not prove a relaunch');
  assert.equal((await pass({}, d)).action, 'held');
  assert.equal(calls.length, 1);
});

test('a later refusal cannot undo an already verified manual restart', async () => {
  const r = mk({ restartStatus: () => ({ state: 'failed', started: new Date(1e12).toISOString(), failed: { stage: 'before' } }) });
  r.d.writeState({ lastRestartAt: 1e12 - 600000, verified: { ok: true } });
  await pass({}, r.d);
  assert.equal(r.d.readState().lastRestartAt, 1e12 - 600000);
  assert.equal(r.d.readState().verified.ok, true);
});

test('the calm pass rechecks schedules after their grace without losing this restart’s failed turns', async () => {
  const now = 1e12;
  const before = { sessions: [], automations: [{ id: 'a', next_run_at: new Date(now - 400000).toISOString() }] };
  const { d } = mk({ snapshot: async () => ({ ...before, at: new Date(now).toISOString() }) });
  d.writeState({ before, lastRestartAt: now - 350000, verified: { ok: false, problems: [], not_resumed: [{ id: 'b' }], recheckSchedules: true } });
  await pass({}, d);
  const v = d.readState().verified;
  assert.equal(v.problems[0].what, 'schedule-missed');
  assert.deepEqual(v.not_resumed, [{ id: 'b' }]);
  assert.equal(v.ok, false);
});
test('dry run starts nothing', async () => {
  const { calls, d } = mk();
  assert.equal((await pass({ dry_run: true }, d)).action, 'would-restart');
  assert.equal(calls.length, 0);
});

// Swap pressure: sessions mid-turn stop holding the restart only while swap is nearly full, once in 24 h, outside listed runs.
const hot = { ...base, busy: 19, swapPct: 95, pinnedBusy: 0 };
test('swap pressure: mid-turn sessions hold below the swap limit, not above it', () => {
  assert.match(decide({ ...hot, swapPct: 80 }, s).why, /mid-turn; swap 80% is under 90%/);
  assert.equal(decide({ ...hot, swapPct: null }, s).restart, false);
  const d = decide(hot, s);
  assert.equal(d.restart, true);
  assert.equal(d.pressure, true);
  assert.equal(decide({ ...hot, webMb: 5000 }, s).restart, false);
});
test('swap pressure: at most once in 24 h', () => {
  assert.match(decide({ ...hot, lastRestartAt: hot.now - 20 * 3600000 }, s).why, /once in 24 h/);
  assert.equal(decide({ ...hot, lastRestartAt: hot.now - 25 * 3600000 }, s).restart, true);
});
test('swap pressure: a session listed in between_runs holds it while mid-run', () => {
  assert.match(decide({ ...hot, pinnedBusy: 1 }, s).why, /between runs and are mid-run/);
  assert.equal(decide({ ...hot, pinnedBusy: null }, s).restart, false);
  assert.deepEqual(settings({ app_bloat: { between_runs: ['79a6'] } }).betweenRuns, ['79a6']);
});
test('parseSwap', () => {
  assert.equal(Math.round(parseSwap('vm.swapusage: total = 15360.00M  used = 14006.88M  free = 1353.12M  (encrypted)')), 91);
  assert.equal(parseSwap(''), null);
});
test('pass under swap pressure: working sessions\' tool calls do not hold, other guards and listed runs do', async () => {
  const g = [{ guard: 'mid-tool', session: 'a', why: 'a mid-tool' }, { guard: 'background', session: 'b', why: 'b shell' }];
  const p = { swapPct: () => 95, busy: async () => ['a', 'b'] };
  let r = mk({ ...p, guards: async () => g });
  assert.equal((await pass({}, r.d)).action, 'restarted');
  r = mk({ ...p, guards: async () => [...g, { guard: 'automation', session: 'd', why: 'a schedule for d is due' }] });
  assert.equal((await pass({}, r.d)).action, 'restarted');
  r = mk({ guards: async () => [{ guard: 'automation', session: 'd', why: 'a schedule for d is due' }] });
  assert.match((await pass({}, r.d)).why, /schedule for d/);
  r = mk({ ...p, guards: async () => [...g, { guard: 'awaiting', session: 'c', why: 'c waits on an answer' }] });
  assert.match((await pass({}, r.d)).why, /awaiting/);
  r = mk({ ...p, guards: async () => g, cfg: () => ({ app_bloat: { between_runs: ['a'] } }) });
  assert.match((await pass({}, r.d)).why, /between runs/);
  assert.equal(r.calls.length, 0);
});
test('after a restart: a session that did not take its resume, or a schedule not re-armed, is reported', async () => {
  const before = { sessions: [{ id: 'a' }, { id: 'b' }], trees: {}, automations: [{ id: 'x', paused: false, next_run_at: '2001-09-09T02:00:00Z' }] };
  const prior = { action: 'restarted', lastRestartAt: 1e12 - 600000, before };
  const st = () => prior;
  let r = mk({ readState: st, snapshot: async () => before, resumeRecord: () => ({ at: new Date(1e12).toISOString(), results: [{ id: 'a', outcome: 'resumed' }, { id: 'b', outcome: 'no turn after the resume' }] }) });
  let lines = [];
  await pass({ dry_run: true }, r.d, (l) => lines.push(l));
  assert.match(lines.join('\n'), /NOT ALL BACK.*1 not resumed/);
  r = mk({ readState: st, snapshot: async () => ({ ...before, automations: [{ id: 'x', paused: true, next_run_at: null }] }), resumeRecord: () => ({ at: new Date(1e12).toISOString(), results: [{ id: 'a', outcome: 'resumed' }, { id: 'b', outcome: 'resumed' }] }) });
  lines = [];
  await pass({ dry_run: true }, r.d, (l) => lines.push(l));
  assert.match(lines.join('\n'), /NOT ALL BACK/);
});

// The app's Copilot runtime heap: the same restart, after a longer keyboard idle.
test('runtime over its limit restarts only after the longer idle', () => {
  const r = { ...base, webMb: 3000, runtimeMb: 30 * 1024 };
  assert.match(decide({ ...r, idleMs: 40 * 60000 }, s).why, /keyboard .*needs 60/);
  const d = decide({ ...r, idleMs: 61 * 60000 }, s);
  assert.equal(d.restart, true);
  assert.match(d.why, /runtime 30720 MB/);
  assert.equal(decide({ ...r, runtimeMb: 8000, idleMs: 61 * 60000 }, s).restart, false);
  assert.equal(decide({ ...r, runtimeMb: null, idleMs: 61 * 60000 }, s).restart, false);
  assert.match(decide({ ...r, idleMs: 61 * 60000, busy: 1 }, s).why, /mid-turn/);
  assert.equal(settings({ app_bloat: { runtime_limit_gb: 20 } }).runtimeLimitMb, 20480);
});
test('runtime parsers', () => {
  assert.deepEqual(runtimePids('  7 /a/cli/1.0/copilot-runtime --x\n  8 /a/copilot-runtime-helper\n  9 /b/copilot-runtime\n'), [7, 9]);
  const f = parseFootprints('copilot-runtime [3471]: 64-bit    Footprint: 30 GB (16384 bytes per page)\ncopilot-runtime [12]: 64-bit    Footprint: 123 MB (16384 bytes per page)\n');
  assert.equal(f.get(3471), 30720);
  assert.equal(f.get(12), 123);
});
test('pass restarts for a big runtime and says so', async () => {
  const { calls, d } = mk({ webMb: () => ({ mb: 3000, pids: [5] }), runtimeMb: () => ({ mb: 30720, pid: 42 }), idleMs: () => 4e6 });
  const out = await pass({}, d);
  assert.equal(out.action, 'restarted');
  assert.equal(out.runtime_pid, 42);
  assert.match(calls[0], /Copilot runtime is 30720 MB/);
});

// An app that stops answering wakes under swap pressure restarts whatever its sizes, as a swap-pressure restart.
const stuck = { ...base, webMb: 3000, runtimeMb: 4000, swapPct: 95, unanswered: 2, busy: 0, pinnedBusy: 0 };
test('unanswered wakes: two in the window with swap over 90% restart a small app', () => {
  const d = decide(stuck, s);
  assert.equal(d.restart, true);
  assert.equal(d.stuck, true);
  assert.equal(d.pressure, true);
  assert.match(d.why, /did not answer 2 wake\(s\) in 30 min/);
  assert.equal(decide({ ...stuck, busy: 5 }, s).restart, true);
});
test('unanswered wakes: one wake, swap under the limit or unknown, or no record holds', () => {
  for (const o of [{ unanswered: 1 }, { swapPct: 80 }, { swapPct: null }, { unanswered: null }]) assert.equal(decide({ ...stuck, ...o }, s).restart, false);
});
test('unanswered wakes: at most once in 24 h', () => {
  assert.match(decide({ ...stuck, lastRestartAt: stuck.now - 20 * 3600000 }, s).why, /once in 24 h/);
  assert.match(decide({ ...stuck, busy: 3, lastRestartAt: stuck.now - 20 * 3600000 }, s).why, /once in 24 h/);
  assert.equal(decide({ ...stuck, lastRestartAt: stuck.now - 25 * 3600000 }, s).restart, true);
});
test('unanswered wakes: the keyboard, a listed run and unknown busy hold', () => {
  assert.match(decide({ ...stuck, idleMs: 10 * 60000 }, s).why, /keyboard/);
  assert.match(decide({ ...stuck, busy: 2, pinnedBusy: 1 }, s).why, /between runs/);
  assert.equal(decide({ ...stuck, busy: null }, s).restart, false);
});
test('unanswered wakes: config', () => {
  const c = settings({ app_bloat: { unanswered_wakes: 3, unanswered_minutes: 15 } });
  assert.equal(c.unansweredMin, 3);
  assert.equal(c.unansweredWindowMs, 15 * 60000);
  assert.equal(decide(stuck, c).restart, false);
});
test('pass: an unanswering app restarts with SIGTERM; guards still hold it', async () => {
  const p = { webMb: () => ({ mb: 3000, pids: [5] }), swapPct: () => 95, unanswered: (w) => (w === 30 * 60000 ? 3 : 0) };
  let calls = [];
  let r = mk({ ...p, detach: async (w, more) => { calls.push([w, more]); return { ok: true, log: 'l' }; } });
  const out = await pass({}, r.d);
  assert.equal(out.action, 'restarted');
  assert.equal(out.unanswered, 3);
  assert.match(calls[0][0], /did not answer 3 wakes with swap 95% full/);
  assert.deepEqual(calls[0][1], ['--sigterm']);
  r = mk({ ...p, guards: async () => [{ guard: 'awaiting', session: 'c', why: 'c waits on an answer' }] });
  assert.match((await pass({}, r.d)).why, /awaiting/);
  r = mk({ ...p, unanswered: () => { throw new Error('no state'); } });
  assert.equal((await pass({}, r.d)).action, 'held');
  calls = [];
  r = mk({ detach: async (w, more) => { calls.push(more); return { ok: true, log: 'l' }; } });
  assert.equal((await pass({}, r.d)).action, 'restarted');
  assert.deepEqual(calls[0], []);
});

test('a run that stopped before quitting is not a restart: tried again after the retry gap, a few times a night', async () => {
  let now = 1e12;
  let status = null;
  const r = mk({ now: () => now, restartStatus: () => status });
  assert.equal((await pass({}, r.d)).action, 'restarted');
  status = { started: new Date(now + 1000).toISOString(), updated: new Date(now + 400000).toISOString(), state: 'failed', failed: { stage: 'settle', why: 'none took the message' } };
  now += 30 * 60000;
  const lines = [];
  const held = await pass({}, r.d, (l) => lines.push(l));
  assert.equal(held.action, 'held');
  assert.match(held.why, /stopped before quitting the app \d+ min ago/);
  assert.match(lines.join('\n'), /not counted as a restart \(try 1 of 3\)/);
  now += 60 * 60000;
  assert.equal((await pass({}, r.d)).action, 'restarted');
  assert.equal(r.calls.length, 2);
  for (let i = 2; i <= 3; i += 1) {
    status = { ...status, started: new Date(now + 1000).toISOString(), updated: new Date(now + 2000).toISOString() };
    now += 65 * 60000;
    const out = await pass({}, r.d);
    if (i < 3) assert.equal(out.action, 'restarted'); else assert.match(out.why, /3 restart tries stopped before quitting/);
  }
});

test('a run that failed after the quit still counts as the night\'s restart', async () => {
  let now = 1e12;
  let status = null;
  const r = mk({ now: () => now, restartStatus: () => status });
  await pass({}, r.d);
  status = { started: new Date(now + 1000).toISOString(), updated: new Date(now + 2000).toISOString(), state: 'failed', failed: { stage: 'relaunch', why: 'x' } };
  now += 2 * 3600000;
  assert.match((await pass({}, r.d)).why, /once a night/);
});
