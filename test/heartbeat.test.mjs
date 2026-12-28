// housesitter restart-copilot --heartbeat: freeze, crash and stall detection against a pretend Mac and a pretend app whose
// socket takes the connection and never says hello, as the real app's did when its window froze.
import './setup.mjs';
import { judgeProgress, lastEvent } from '../src/progress.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { classifyGap, jobErrors, crashSummary, heaviestPath, jsonPass, judge, parseHistory, pass, recoveryMessage, settleStall } from '../src/heartbeat.mjs';
import { realHeartbeatDeps } from '../src/heartbeat.mjs';
import { readIncidents, readRecovery, renderRecovery } from '../src/recovery.mjs';
import { findMain, readState, renderState, restart, resumeOnly, stopped, watch } from '../src/copilot-app.mjs';
import { DONE, FINISHED, MID_TURN, haveSqlite, makeHome, startApp } from './fake_app.mjs';

const skip = typeof WebSocket !== 'function';
const BUNDLE = '/Applications/Fake Copilot.app';
const SCRATCH = process.env.TMPDIR; // the sandbox setup.mjs removes
const A = 'aaaaaaaa-0000-4000-8000-000000000001', B = 'bbbbbbbb-0000-4000-8000-000000000002', C = 'cccccccc-0000-4000-8000-000000000003';

const SAMPLE = `Call graph:
    659 Thread_17230   DispatchQueue_1: com.apple.main-thread  (serial)
    + 659 start  (in dyld) + 6652  [0x199658d7c]
    +   659 main  (in github) + 52  [0x102779ea0]
    +     659 -[NSApplication run]  (in AppKit) + 396  [0x1a358e920]
    +       648 mach_msg2_trap  (in libsystem_kernel.dylib) + 8  [0x1996e7c20]
    +       11 WTF::RunLoop::performWork(void*)  (in JavaScriptCore) + 336  [0x1b95bac70]
    659 Thread_17231
    + 659 other  (in x) + 1  [0x1]
`;

test('judge: a freeze is two minutes of failures on at least three runs in a row; a clean run or a long gap starts over', () => {
  const OLD = { freeze: 120000, minBeats: 3, beatGap: 100000 };
  let bad = null, frozen = false;
  const at = (s) => Date.parse('2026-11-15T12:00:00Z') + s * 1000;
  for (const s of [0, 30, 60, 90]) ({ bad, frozen } = judge(bad, ['window-timeout'], at(s), OLD));
  assert.equal(frozen, false, '90 s is not yet two minutes');
  assert.equal(bad.count, 4);
  ({ bad, frozen } = judge(bad, ['window-timeout', 'socket-timeout'], at(120), OLD));
  assert.equal(frozen, true);
  assert.deepEqual(bad.failures, ['window-timeout', 'socket-timeout']);
  assert.equal(judge(bad, [], at(150), OLD).bad, null, 'one clean run ends the streak');
  const restarted = judge(bad, ['window-timeout'], at(120 + 300), OLD).bad;
  assert.equal(restarted.count, 1, 'runs five minutes apart are not one streak');
  assert.equal(judge(null, ['window-timeout'], at(0), { freeze: 60000, minBeats: 3, beatGap: 100000 }).frozen, false, 'one run is never a freeze');
});

test('heaviestPath follows a sample to its heaviest leaf; crashSummary names the call that threw', () => {
  assert.deepEqual(heaviestPath(SAMPLE).slice(-3), ['main', '-[NSApplication run]', 'mach_msg2_trap']);
  assert.deepEqual(heaviestPath('no call graph here'), []);
  const ips = `{"app_name":"github"}\n${JSON.stringify({ exception: { type: 'EXC_CRASH', signal: 'SIGABRT' }, asi: { 'libsystem_c.dylib': ['abort() called'] }, lastExceptionBacktrace: [{ symbol: '__exceptionPreprocess' }, { symbol: 'objc_exception_throw' }, { symbol: '-[NSWindow setStyleMask:]' }, { symbol: 'NSPerformVisuallyAtomicChange' }] })}`;
  const c = crashSummary(ips);
  assert.equal(c.signal, 'SIGABRT');
  assert.deepEqual(c.frames, ['-[NSWindow setStyleMask:]', 'NSPerformVisuallyAtomicChange']);
  assert.equal(crashSummary('not a report'), null);
});

test('parseHistory reads softwareupdate --history', () => {
  const h = parseHistory('Display Name   Version   Date\n------------\nmacOS 27.2.1                                       27.2.1     11/15/2026, 11:54:12  \n');
  assert.equal(h.length, 1);
  assert.equal(h[0].name, 'macOS 27.2.1');
  assert.equal(new Date(h[0].at).getHours(), 11);
});

test('classifyGap: a reboot for an update, a planned update, a sleep and a plain hang are told apart', () => {
  const at = (h, m) => new Date(2026, 10, 15, h, m).getTime();
  const gap = { from: at(11, 41), to: at(12, 6) };
  const upd = classifyGap({ ...gap, facts: { boot: at(12, 0), installs: [{ name: 'macOS 27.2.1', at: at(11, 54) }], onDemand: at(11, 42) } });
  assert.equal(upd.cause, 'update');
  assert.match(upd.text, /25 min \(11:41 to 12:06\).*restarted at 12:00 for macOS 27\.2\.1 \(installed 11:54\); housesitter did not schedule it.*from 11:42 the system had stopped starting jobs/);
  assert.equal(classifyGap({ ...gap, facts: { boot: at(12, 0), installs: [], planned: { at: new Date(at(11, 50)).toISOString(), label: 'macOS 27.2.1' } } }).cause, 'planned-update');
  assert.equal(classifyGap({ ...gap, facts: { boot: at(12, 0), installs: [], panics: ['Kernel_2026.panic'] } }).cause, 'panic');
  assert.equal(classifyGap({ ...gap, facts: { boot: at(12, 0) } }).cause, 'reboot-unknown');
  const sleep = classifyGap({ ...gap, facts: { sleeps: ['2026-11-15 11:50:00 -0800 Sleep Entering Sleep'], pmsetSleep: '10' } });
  assert.equal(sleep.cause, 'sleep');
  assert.match(sleep.text, /stay awake.*administrator's password/);
  const hang = classifyGap({ ...gap, facts: { load: '70.1 60.2 30.3' } });
  assert.equal(hang.cause, 'hang');
  assert.match(hang.text, /no reboot and no sleep.*Load then: 70\.1/);
});

// 2026-11-16 07:59-08:34: every job ran on schedule but exited 2 ("needs --why"), and the 36 min gap was reported as a Mac hang.
test('classifyGap: runs that exited with an error are told apart from a hang, with the evidence', () => {
  const at = (h, m) => new Date(2026, 10, 16, h, m).getTime();
  const gap = { from: at(7, 58), to: at(8, 34) };
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'jobs-'));
  const log = path.join(dir, 'heartbeat.launchd.log');
  fs.writeFileSync(log, 'error: needs --why: say why\n'.repeat(3));
  const errs = jobErrors(gap.from, gap.to, { home: dir, log });
  assert.equal(errs.count, 3);
  const c = classifyGap({ ...gap, facts: { ownErrors: errs, load: '1 1 1' } });
  assert.equal(c.cause, 'job-errors');
  assert.match(c.text, /Not a Mac hang.*exited with an error for 36 min \(07:58 to 08:34\).*has 3 refusal lines.*needs --why/);
  assert.equal(classifyGap({ ...gap, facts: { ownErrors: { log: null, count: 0, sample: '', exit: 2 } } }).cause, 'job-errors');
  assert.match(classifyGap({ ...gap, facts: { ownErrors: { log: null, count: 0, sample: '', exit: 2 } } }).text, /last exit status for the job is 2/);
  assert.equal(jobErrors(gap.from, gap.to, { home: dir, log: path.join(dir, 'none.log') }), null);
  assert.equal(classifyGap({ ...gap, facts: { ownErrors: null } }).cause, 'hang');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('recoveryMessage: once, after the fact, with the count and the evidence; an app that keeps going down says how often', () => {
  const at = Date.parse('2026-11-15T12:31:00');
  const res = [{ id: A, outcome: 'resumed' }, { id: B, outcome: 'resumed' }, { id: C, title: 'c', outcome: 'NOT RESUMED after 3 tries (socket_error)' }];
  assert.match(recoveryMessage({ kind: 'crash', at, res, evidence: '/e/3', why: 'SIGABRT in -[NSWindow setStyleMask:]' }), /^The Copilot app crashed at \d\d:\d\d \(SIGABRT in -\[NSWindow setStyleMask:\]\); I relaunched it and 2 of 3 sessions resumed \(not: cccccccc c: NOT RESUMED.*Evidence: \/e\/3$/);
  assert.match(recoveryMessage({ kind: 'absent', at, own: true, prior: [{}, {}] }), /I opened it and left it to reopen its own sessions\. It has gone down 3 times in the last hour\.$/);
});

// A pretend Mac around a pretend app. window: 'ok' | 'timeout' | 'slow' (times out only on the short probe).
async function world({ sessions, hung = false, window = 'ok', stubborn = true, drop = [] } = {}) {
  const home = fs.mkdtempSync(path.join(SCRATCH, 'hb-'));
  const root = fs.mkdtempSync(path.join(SCRATCH, 'root-'));
  makeHome(home, sessions);
  const app = await startApp(home, { hung, drop });
  const w = { home, root, app, window, kills: [], opens: 0, told: [], tellOptions: [], crashes: [], procs: [{ pid: 100, ppid: 1, command: `${BUNDLE}/Contents/MacOS/fake` }, { pid: 101, ppid: 100, command: 'runtime --server' }], startedAt: Date.now() - 600000, facts: {}, resumed: null };
  const state = path.join(root, 'state');
  const d = realHeartbeatDeps({ home: root, copilotHome: home, state });
  Object.assign(d, {
    sql: app.sql,
    hackamore: ['hackamore'],
    appDir: () => BUNDLE,
    appExe: async () => 'fake',
    memory: null,
    memoryWindows: null,
    selfPid: 999,
    loginStartedAt: async () => null,
    staleQueued: () => [],
    windowOpen: async () => true,
    ps: async () => w.procs,
    startedAt: async () => w.startedAt,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    hk: async (argv, { timeoutMs } = {}) => {
      if (argv[0] !== 'ls') return { code: 0, json: {} };
      if (w.window === 'timeout' || (w.window === 'slow' && timeoutMs <= 1000)) return { code: 1, timedOut: true, text: '' };
      return { code: 0, json: { state: {} } };
    },
    kill: (pid, sig) => { w.kills.push([pid, sig]); if (sig === 'SIGKILL' || !stubborn) w.procs = w.procs.filter((p) => p.pid !== pid); return true; },
    // Like macOS, opening an app that is already running starts no second one.
    open: async () => { if (findMain(w.procs, BUNDLE)) return { code: 0, stderr: '' }; w.opens++; w.startedAt = Date.now(); w.window = 'ok'; w.stalled = false; app.setHung(false); w.procs = [{ pid: 200, ppid: 1, command: `${BUNDLE}/Contents/MacOS/fake` }]; return { code: 0, stderr: '' }; },
    related: async () => [],
    capture: async (dir) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'sample-main.txt'), SAMPLE); return ['sample-main.txt']; },
    summarizeSample: (dir) => heaviestPath(fs.readFileSync(path.join(dir, 'sample-main.txt'), 'utf8')),
    crashes: () => w.crashes,
    copyFile: () => {},
    tell: async (text, options) => { w.told.push(text); w.tellOptions.push(options); return { ok: true }; },
    gapFacts: async () => w.facts,
    resumed: () => w.resumed,
    keepAwake: async () => { w.keptAwake = true; },
    // Three sessions the app says are working: writing now, or (stalled) nothing for 30 minutes.
    sessionProgress: async () => [1, 2, 3].map((i) => ({ id: `s${i}`, running: true, lastEventAt: Date.now() - (w.stalled ? 30 * 60000 : 5000) })),
    keepOpen: () => false,
  });
  w.deps = d;
  w.opts = { app: 'Fake Copilot', t: { socketMs: 150, confirmSocketMs: 300, windowMs: 1000, confirmWindowMs: 2000, term: 200, kill: 200, up: 2000, grace: 0, delivery: 3000, retry: 400, tries: 2, settle: 200 } };
  // Time passes between runs by moving what the last run wrote back by `jump`; inside a run the clock is real.
  w.beat = async (jump = 40000) => {
    const f = path.join(state, 'heartbeat.json');
    if (fs.existsSync(f)) {
      const o = JSON.parse(fs.readFileSync(f, 'utf8'));
      const back = (x) => (x ? new Date(Date.parse(x) - jump).toISOString() : x);
      o.beat_at = back(o.beat_at);
      if (o.bad) { o.bad.since = back(o.bad.since); o.bad.last = back(o.bad.last); }
      if (o.app) o.app.seen_at = back(o.app.seen_at);
      o.queue_checked_at = back(o.queue_checked_at);
      fs.writeFileSync(f, JSON.stringify(o));
    }
    const lines = []; const r = await pass(w.opts, d, (l) => lines.push(l)); r.lines = lines; return r; };
  w.done = async () => { await app.close(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); };
  return w;
}

const sessions = () => [
  { id: A, title: 'busy a', mode: 'autopilot', running: true, events: MID_TURN },
  { id: B, title: 'idle b', events: DONE },
  { id: C, title: 'busy c', mode: 'interactive', events: MID_TURN },
];

// 2026-11-18: sessionProgress read a copilotHome the deps never carried, every stat failed into "no events", and a
// 50-minute freeze of 23 working sessions went unseen. The stubbed worlds above never ran the real reader.
test('the real sessionProgress finds each session\'s history in the app\'s home', { skip: !haveSqlite() }, async () => {
  const home = fs.mkdtempSync(path.join(SCRATCH, 'hb-'));
  makeHome(home, sessions());
  const d = realHeartbeatDeps({ home: fs.mkdtempSync(path.join(SCRATCH, 'root-')), copilotHome: home });
  const p = await d.sessionProgress();
  assert.equal(p.length, 3);
  assert.ok(p.every((s) => s.lastEventAt > 0), JSON.stringify(p));
  assert.deepEqual(p.filter((s) => s.running).map((s) => s.id), [A]);
  assert.equal(typeof p.find((s) => s.id === A).lastType, 'string', 'a running session carries its last event type');
  fs.appendFileSync(path.join(home, 'session-state', A, 'events.jsonl'), `${JSON.stringify({ type: 'hook.start', data: { hookType: 'agentStop', input: { big: 'x'.repeat(100000) } } })}\n`);
  assert.deepEqual((await d.sessionProgress()).find((s) => s.id === A).lastType, null, 'a last line longer than the tail read is unknown, never misread');
  fs.appendFileSync(path.join(home, 'session-state', A, 'events.jsonl'), `${JSON.stringify({ type: 'hook.start', data: { hookType: 'postToolUse' } })}\n`);
  assert.deepEqual(['hook.start', 'postToolUse'], (({ lastType, hookType }) => [lastType, hookType])((await d.sessionProgress()).find((s) => s.id === A)));
  fs.rmSync(home, { recursive: true, force: true });
});

test('a healthy app: both probes answer and nothing happens', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  for (let i = 0; i < 3; i++) assert.equal((await w.beat()).action, 'ok');
  assert.deepEqual(w.kills, []);
  assert.deepEqual(w.told, []);
  await w.done();
});

test('memory is reported with the largest resident-memory users in an actionable agent turn', { skip }, async (t) => {
  const w = await world({ sessions: sessions() });
  t.after(w.done);
  w.deps.memory = {
    pressure: async () => ({ freePercent: 5, short: true }),
    apps: async () => [],
    processes: async () => [{ pid: 1, state: 'S', rssKb: 512000, command: '/System/Library/WindowServer' }],
    probe: async () => 'ok',
    signal: async () => assert.fail('no app should be signaled in this test'),
    record: async () => {},
  };
  w.deps.memoryWindows = { windows: async () => [], words: async () => ({}), closeMemoryWarning: async () => false };
  await w.beat();
  assert.match(w.told[0], /ran short of memory.*WindowServer 500 MB/);
  assert.deepEqual(w.tellOptions[0], { notice: null });
  assert.match(JSON.parse(fs.readFileSync(path.join(w.deps.state, 'heartbeat.json'))).memory_status.problem, /short of memory/);
});

test('drill: a frozen app is never closed: the evidence is saved, the agent hears once with each session\'s last write, and it stays open', { skip }, async (t) => {
  const w = await world({ sessions: sessions(), hung: true, window: 'timeout' }); w.stalled = true;
  t.after(w.done);
  assert.equal((await w.beat()).action, 'watching', 'one run of silence is only watched');
  const r = await w.beat(50000);
  assert.equal(r.action, 'freeze', JSON.stringify(r.lines));
  for (let i = 0; i < 3; i++) assert.equal((await w.beat()).action, 'freeze');
  assert.deepEqual([w.kills, w.opens, w.procs[0].pid], [[], 0, 100]);
  assert.equal(w.told.length, 1, 'told once, not every run');
  assert.match(w.told[0], /looks frozen since .*none of its 3 working sessions has written anything for 30 min\. I left it running; whether to restart it is yours to decide\. Last writes: s1 30 min ago.*main thread is in mach_msg2_trap\. Evidence: .*-freeze\..*files the app's issues/);
  assert.ok(fs.existsSync(path.join(r.evidence, 'sample-main.txt')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.evidence, 'sessions.json'))).length, 3);
  assert.deepEqual(readIncidents(w.deps.state).map((x) => x.kind), ['freeze']);
  // It wakes, then freezes again: that is news.
  w.stalled = false;
  assert.equal((await w.beat()).action, 'ok');
  w.stalled = true;
  await w.beat(); await w.beat(50000);
  assert.deepEqual([w.told.length, w.kills.length], [2, 0]);
});

test('a queued message the app never delivered is told once, not every run', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  w.deps.staleQueued = () => [{ session: A, id: 'm1', createdAt: '2026-11-12T21:31:55.895Z', text: 'was not me!!!' }];
  await w.beat();
  await w.beat(31 * 60000);
  assert.equal(w.told.length, 1, w.told.join(' | '));
  assert.match(w.told[0], /^A message you queued was never delivered by the Copilot app: to aaaaaaaa on 2026-11-12, "was not me!!!"\. .*shepherd send/);
  await w.done();
});

test('a slow socket and window are not a freeze: the sessions are still writing, so nothing is killed', { skip }, async () => {
  const w = await world({ sessions: sessions(), hung: true, window: 'timeout' });
  for (let i = 0; i < 6; i++) assert.equal((await w.beat(40000)).action, 'ok');
  assert.deepEqual(w.kills, []);
  assert.deepEqual(w.told, []);
  await w.done();
});

test('a quiet stretch shorter than ten minutes, or fewer than three working sessions, is not a freeze', () => {
  const now = 1e12, mk = (n, ago) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, running: true, lastEventAt: now - ago }));
  assert.equal(judgeProgress(mk(5, 9 * 60000), now).stalled, false);
  assert.equal(judgeProgress(mk(5, 11 * 60000), now).stalled, true);
  assert.equal(judgeProgress(mk(2, 30 * 60000), now).stalled, false);
  assert.equal(judgeProgress(mk(5, 3 * 3600000), now).stalled, false, 'sessions stuck "working" for hours were never working');
  assert.equal(judgeProgress([...mk(5, 30 * 60000), { id: 'x', running: false, lastEventAt: now - 1000 }], now).stalled, false, 'any session writing means it is alive');
});

test('sessions stuck in a hook are a freeze even while others still write (2026-11-19); hooks that wait for a person are not', () => {
  const now = 1e12;
  const hooked = (n, ago, hookType = 'postToolUse') => Array.from({ length: n }, (_, i) => ({ id: `h${i}`, running: true, lastEventAt: now - ago, lastType: 'hook.start', hookType }));
  const writing = [{ id: 'w1', running: true, lastEventAt: now - 20000, lastType: 'tool.execution_start' }, { id: 'w2', running: true, lastEventAt: now - 60000, lastType: 'hook.end' }];
  const j = judgeProgress([...hooked(21, 6 * 60000), ...writing], now);
  assert.equal(j.stalled, true);
  assert.equal(j.hung.length, 21);
  assert.match(j.why, /21 sessions stuck in a hook/);
  assert.equal(judgeProgress([...hooked(21, 4 * 60000), ...writing], now).stalled, false, 'a hook under five minutes is only slow');
  assert.equal(judgeProgress([...hooked(2, 30 * 60000), ...writing], now).stalled, false, 'two stuck sessions are theirs, not the app');
  assert.equal(judgeProgress([...hooked(5, 30 * 60000, 'permissionRequest'), ...writing], now).stalled, false, 'a permission request waits for a person');
  assert.equal(judgeProgress([...hooked(5, 30 * 60000).map((s) => ({ ...s, lastType: 'tool.execution_start' })), ...writing], now).stalled, false, 'a long tool call is work');
});

test('lastEvent reads the type of the last line, and a hook\'s kind', () => {
  assert.deepEqual(lastEvent('{"type":"a"}\n{"type":"hook.start","data":{"hookType":"agentStop"}}\n'), { lastType: 'hook.start', hookType: 'agentStop' });
  assert.deepEqual(lastEvent('{"type":"a"}\n{"type":"tool.execution_start","data":{"hookType":"x"}}'), { lastType: 'tool.execution_start', hookType: null });
  assert.deepEqual(lastEvent('ated tail of a line"}\n'), { lastType: null, hookType: null });
});

test('a heartbeat that cannot read any history says it is blind', () => {
  const now = 1e12, rows = Array.from({ length: 4 }, (_, i) => ({ id: `s${i}`, running: true, lastEventAt: 0 }));
  assert.equal(judgeProgress(rows, now).blind, true);
  assert.equal(judgeProgress([...rows, { id: 'x', running: false, lastEventAt: now }], now).blind, false);
});

test('replay of 2026-11-15 (every session event, 21:00-23:05 UTC): the 22:27, 22:40 and 22:51 restarts would not have fired; the stop at the reboot would', () => {
  const sec = JSON.parse(fs.readFileSync(new URL('./fixtures/event-seconds-2026-11-15.json', import.meta.url), 'utf8')).map((x) => x * 1000);
  const fires = [];
  for (let now = Date.parse('2026-11-15T21:10:00Z'); now <= Date.parse('2026-11-15T23:20:00Z'); now += 30000) {
    const seen = sec.filter((t) => t <= now);
    const sessions = [1, 2, 3, 4].map((i) => ({ id: `s${i}`, running: true, lastEventAt: seen.at(-1) }));
    if (judgeProgress(sessions, now).stalled) fires.push(new Date(now).toISOString().slice(11, 16));
  }
  assert.ok(!fires.some((f) => f < '23:00'), `fired while sessions were writing: ${fires}`);
  assert.ok(fires.some((f) => f >= '23:15'), 'a real stop of every session does fire');
});

test('drill: an app that dies every time it opens is opened every time, and the agent hears once an hour', { skip }, async (t) => {
  const w = await world({ sessions: sessions() });
  t.after(w.done);
  w.deps.keepOpen = () => true;
  await w.beat();
  for (let i = 1; i <= 6; i++) {
    w.procs = [];
    w.crashes = [{ file: '/x/github-1.ips', at: Date.now() + 1000, summary: { signal: 'SIGKILL', frames: [] } }];
    assert.deepEqual([(await w.beat()).action, w.opens], ['crash', i]);
    await w.beat();
  }
  assert.equal(w.told.length, 1, w.told.join(' | '));
});

test('an unreadable config does not stop the heartbeat', { skip }, async (t) => {
  const w = await world({ sessions: [{ id: B, title: 'idle b', events: DONE }] });
  t.after(w.done);
  w.procs = [];
  w.deps.keepOpen = () => { throw new Error('bad JSON'); };
  const r = await w.beat();
  assert.equal(r.action, 'absent');
  assert.match(r.lines.join(' '), /could not read keep_app_open/);
});

test('drill: a Mac that keeps the app open opens it on the next run after it is gone, every time', { skip }, async (t) => {
  const w = await world({ sessions: [{ id: B, title: 'idle b', events: DONE }] });
  t.after(w.done);
  w.procs = [];
  assert.equal((await w.beat()).action, 'absent', 'off by default');
  w.deps.keepOpen = () => true;
  assert.deepEqual([(await w.beat()).action, w.opens], ['reopen', 1]);
  assert.match(w.told.at(-1), /was not running at .*; I opened it/);
  await w.beat();
  w.procs = [];
  assert.deepEqual([(await w.beat(30000)).action, w.opens], ['reopen', 2]);
});

test('an app already running is never opened again', { skip }, async (t) => {
  const w = await world({ sessions: sessions() });
  t.after(w.done);
  w.deps.keepOpen = () => true;
  for (let i = 0; i < 3; i++) assert.equal((await w.beat()).action, 'ok');
  assert.equal(w.opens, 0);
});

// Stop the fake runner just after the fallback took the app down. No signal leaves this test.
async function interrupted(t, { drop = [] } = {}) {
  const w = await world({ sessions: sessions(), drop });
  t.after(w.done);
  await w.beat();
  const run = {};
  const opts = { ...w.opts, resume: true, skip: [C], also: [B], why: 'an update', t: { ...w.opts.t, quit: 10 } };
  w.deps.restartSnapshot = async () => ({ at: new Date().toISOString(), sessions: [{ id: A }] });
  w.deps.hk = async () => ({ code: 0, json: { actions: [{ name: 'menu', input: { properties: { item: { enum: ['App > Quit Fake'] } } } }] } });
  w.deps.kill = (pid, sig) => {
    assert.deepEqual([pid, sig], [100, 'SIGTERM']);
    w.procs = [];
    throw new Error('runner stopped');
  };
  await assert.rejects(restart(opts, w.deps, () => {}, run), /runner stopped/);
  await stopped({ sig: 'SIGTERM', run, opts, deps: w.deps });
  assert.equal(w.deps.restartState().state, 'failed');
  // The new snapshot alone would lose A and pick C. The accepted quit owes A and the explicit B.
  makeHome(w.home, sessions().map((s) => s.id === A ? { ...s, running: false, events: DONE } : s));
  return w;
}

test('heartbeat finishes the matching planned quit once, using the original resume set and verification', { skip }, async (t) => {
  const w = await interrupted(t);
  const [one, two] = await Promise.all([w.beat(0), w.beat(0)]);
  const r = [one, two].find((x) => x.action === 'planned-restart');
  assert.ok(r, JSON.stringify([one.action, two.action]));
  assert.equal(r.ok, true);
  assert.equal(w.opens, 1);
  assert.equal((await resumeOnly(w.opts, w.deps)).skipped, 'already resumed');
  assert.deepEqual(w.app.received.filter((m) => /restarted at/.test(m.prompt)).map((m) => m.id).sort(), [A, B]);
  assert.deepEqual(readIncidents(w.deps.state).map((i) => i.kind), ['planned-restart']);
  assert.match(w.told.join(' '), /planned restart/i);
  assert.doesNotMatch(w.told.join(' '), /crash|froze/i);
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.deps.state, 'last.json'))).kind, 'planned-restart');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.deps.shepherdState, 'resume-last.json'))).resumed.sort(), [A, B]);
  const record = JSON.parse(fs.readFileSync(path.join(w.deps.state, 'restart-verified.json')));
  assert.equal(record.lastRestartAt, Date.parse(r.restarted_at));
  assert.equal(record.verified.ok, true);
  record.verified = { ok: false, problems: [{ what: 'schedule-missed', why: 'a schedule did not run' }] };
  fs.writeFileSync(path.join(w.deps.state, 'restart-verified.json'), JSON.stringify(record));
  assert.match(renderState(readState(w.deps.state)), /FAILED.*\n.*\n.*schedule did not run/);
  assert.equal(readRecovery(w.deps.state).incidents[0].ok, false);
  w.deps.status({ ...w.deps.restartState(), restarted_at: new Date(record.lastRestartAt + 1000).toISOString() });
  assert.equal(readState(w.deps.state).state, 'done', 'an older schedule failure does not affect a newer restart');
});

test('a planned takeover reports an unverified turn even if Shepherd wrote no new success record', { skip }, async (t) => {
  const w = await interrupted(t, { drop: [A, B] });
  const r = await w.beat(0);
  assert.equal(r.action, 'planned-restart');
  assert.equal(r.ok, false);
  assert.equal(readIncidents(w.deps.state)[0].ok, false);
  const record = JSON.parse(fs.readFileSync(path.join(w.deps.state, 'restart-verified.json')));
  assert.equal(record.lastRestartAt, Date.parse(r.restarted_at));
  assert.equal(record.verified.ok, false);
  assert.deepEqual(record.verified.not_resumed.map((s) => s.id).sort(), [A, B]);
  record.verified.problems.push({ what: 'schedule-missed', why: 'another schedule did not run' });
  fs.writeFileSync(path.join(w.deps.state, 'restart-verified.json'), JSON.stringify(record));
  const status = readState(w.deps.state);
  assert.deepEqual(status.not_resumed.sort(), [A, B]);
  assert.match(renderState(status), /another schedule did not run/);
  assert.equal(readRecovery(w.deps.state).incidents[0].failed.stage, 'verify');
  const incident = renderRecovery(readRecovery(w.deps.state));
  assert.match(incident, /planned-restart FAILED.*another schedule did not run/);
  assert.match(incident, /not resumed: aaaaaaaa, bbbbbbbb/);
});

test('an interrupted runner that already opened the replacement leaves just the planned resumes to finish', { skip }, async (t) => {
  const w = await interrupted(t);
  await w.deps.open();
  const st = w.deps.restartState();
  st.intent.to = `200:${w.startedAt}`;
  w.deps.status(st);
  const [keeper, heartbeat] = await Promise.all([resumeOnly(w.opts, w.deps), w.beat(0)]);
  assert.ok(keeper.ok || heartbeat.ok);
  assert.equal(w.opens, 1);
  assert.deepEqual(w.app.received.filter((m) => /restarted at/.test(m.prompt)).map((m) => m.id).sort(), [A, B]);
  assert.equal(w.deps.restartState().intent, undefined);
  assert.deepEqual(readIncidents(w.deps.state).map((x) => x.kind), ['planned-restart']);
  assert.equal((await w.beat()).action, 'ok');
});

test('login cannot race the planned relaunch; a held history is not a verified turn', { skip }, async (t) => {
  const w = await interrupted(t);
  w.deps.loginClaim = () => true;
  let laps = 0;
  await watch({ ...w.opts, open_at_login: true }, w.deps, () => {}, { stop: () => laps++ >= 1, every: 1 });
  assert.equal(w.opens, 0);
  const size = w.deps.historySize;
  w.deps.historySize = (id) => id === A ? 600 * 1024 * 1024 : size(id);
  const r = await w.beat(0);
  assert.equal(r.ok, false);
  assert.deepEqual(readIncidents(w.deps.state)[0].not_resumed, [A]);
  assert.deepEqual(w.app.received.filter((m) => /restarted at/.test(m.prompt)).map((m) => m.id), [B]);
});

test('an interrupted replacement without a window still needs the heartbeat to finish it', { skip }, async (t) => {
  const w = await interrupted(t);
  await w.deps.open();
  const st = w.deps.restartState();
  st.intent.to = `200:${w.startedAt}`;
  w.deps.status(st);
  w.deps.windowOpen = async () => false;
  assert.equal((await resumeOnly(w.opts, w.deps)).retry, true);
  assert.equal(w.deps.generation.get(), null);
  assert.ok(w.deps.restartState().intent);
});

// 2026-12-21: 25 sessions cut off mid-turn by earlier stops still read as working, and reopening the app listed them all to resume.
test('drill: on a Mac that keeps the app open, a crash or a reboot brings the app back with its own sessions: nothing is resumed or messaged', { skip }, async (t) => {
  for (const kind of ['crash', 'reboot']) {
    const w = await world({ sessions: sessions() });
    t.after(w.done);
    w.deps.keepOpen = () => true;
    w.deps.owed.set([A, C], 'an earlier recovery that did not finish');
    await w.beat();
    w.procs = [];
    if (kind === 'reboot') { const at = Date.now(); w.deps.bootedAt = async () => at; w.deps.loginStartedAt = async () => at; }
    const r = await w.beat(310000);
    assert.equal(w.opens, 1, kind);
    assert.equal(r.ok, true, JSON.stringify(r.failed || r.resume));
    assert.deepEqual([r.resume, w.app.received], [[], []], kind);
    assert.match(w.told.join(' '), /left it to reopen its own sessions/);
    assert.equal((await w.beat()).action, 'ok');
    assert.equal((await resumeOnly(w.opts, w.deps)).resume.length, 0, 'the resume watcher too');
    assert.deepEqual(w.app.received, []);
  }
});

test('crash recovery: a frozen running flag is not an explicit resume request, but earlier debt still counts', { skip }, async (t) => {
  const w = await world({ sessions: [
    { id: A, running: true, events: FINISHED },
    { id: B, running: true, events: FINISHED },
    { id: C, running: true, events: MID_TURN },
  ] });
  t.after(w.done);
  w.deps.owed.set([B], 'an earlier recovery');
  await w.beat();
  w.procs = [];
  const r = await w.beat(310000);
  assert.deepEqual(w.app.received.map((m) => m.id).sort(), [B, C]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.left_alone.map((s) => s.id), [A]);
  assert.match(r.lines.at(-1), /resumed 2.*left alone: 1/);
  assert.match(w.told[0], /aaaaaaaa.*last turn finished/);
  assert.deepEqual(w.deps.owed.get(), []);
});

test('failed relaunch: the keeper rechecks provisional work and honors only genuine earlier debt', { skip }, async (t) => {
  const w = await world({ sessions: [
    { id: A, running: true, events: FINISHED },
    { id: B, events: FINISHED },
    { id: C, running: true, events: MID_TURN },
  ] });
  t.after(w.done);
  w.deps.owed.set([B], 'an earlier recovery');
  await w.beat();
  w.procs = [];
  const open = w.deps.open;
  w.deps.open = async () => ({ code: 1, stderr: 'relaunch failed' });
  assert.equal((await w.beat(310000)).failed.stage, 'relaunch');
  // The new process cleared the flags. C's history no longer proves what happened.
  makeHome(w.home, [{ id: A, events: FINISHED }, { id: B, events: FINISHED }, { id: C, events: [] }]);
  await open();
  const keeper = await resumeOnly(w.opts, w.deps);
  assert.deepEqual(w.app.received.map((m) => m.id).sort(), [B, C]);
  assert.deepEqual(keeper.left_alone.map((s) => s.id), [A]);
  assert.deepEqual(w.deps.owed.get(), []);
});

test('heartbeat report: a turn already continued is not a resume, and JSON includes the reason for leaving a turn alone', { skip }, async (t) => {
  const w = await world({ sessions: [{ id: A, running: true, events: FINISHED }, { id: B, events: MID_TURN }, { id: C, events: MID_TURN }] });
  t.after(w.done);
  await w.beat();
  w.procs = [];
  const open = w.deps.open;
  w.deps.open = async () => {
    const result = await open();
    const turn = ['user.message', 'assistant.turn_start'].map((type) => JSON.stringify({ type, data: {}, timestamp: new Date(w.startedAt + 10).toISOString() }));
    fs.appendFileSync(w.deps.historyPath(C), `${turn.join('\n')}\n`);
    return result;
  };
  const r = await w.beat(310000);
  assert.deepEqual(w.app.received.map((m) => m.id), [B]);
  assert.match(w.told[0], /1 of 2 sessions resumed.*already continued: 1.*aaaaaaaa.*last turn finished/);
  const incident = readIncidents(w.deps.state).find((i) => i.kind === 'crash');
  assert.deepEqual([incident.resumed, incident.already_continued], [1, 1]);
  const json = JSON.parse(JSON.stringify(jsonPass(r)));
  assert.deepEqual([json.ok, json.resume_summary.resumed, json.resume_summary.already_continued, json.resume_summary.left_alone], [true, 1, 1, 1]);
  assert.deepEqual(json.resume.map((s) => [s.id, s.outcome]), [[B, 'resumed'], [C, 'already continued']]);
  assert.equal(json.left_alone[0].id, A);
  assert.match(json.left_alone[0].why, /last turn finished.*no new work/);
});

test('partial crash recovery leaves only failed and held turns owed', { skip }, async (t) => {
  const D = 'dddddddd-0000-4000-8000-000000000004';
  const w = await world({ sessions: [...sessions(), { id: D, running: true, events: FINISHED }], drop: [A] });
  t.after(w.done);
  await w.beat();
  w.procs = [];
  const open = w.deps.open, size = w.deps.historySize;
  w.deps.open = async () => {
    w.deps.historySize = (id) => id === C ? 600 * 1024 * 1024 : size(id);
    return open();
  };
  w.opts.also = [B];
  const r = await w.beat(310000);
  assert.equal(r.ok, false);
  assert.deepEqual(r.left_alone.map((s) => s.id), [D]);
  assert.deepEqual(w.deps.owed.get().sort(), [A, C]);
  const json = jsonPass(r);
  assert.deepEqual([json.resume_summary.held, json.resume_summary.not_resumed], [1, 1]);
  assert.deepEqual(json.held.map((s) => s.id), [C]);
  assert.match(w.told[0], /not: aaaaaaaa.*held: 1 \(cccccccc/);
  assert.equal(w.told[0].match(/cccccccc/g).length, 1);
});

test('a takeover that cannot open the app does not claim a generation or replace earlier verification', { skip }, async (t) => {
  const w = await interrupted(t);
  const file = path.join(w.deps.state, 'restart-verified.json');
  const prior = { lastRestartAt: 1, verified: { ok: true } };
  fs.writeFileSync(file, JSON.stringify(prior));
  w.deps.open = async () => ({ code: 1, stderr: 'refused' });
  const r = await w.beat(0);
  assert.equal(r.failed.stage, 'relaunch');
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), prior);
  assert.equal(w.deps.generation.get(), null);
  assert.equal(readIncidents(w.deps.state)[0].ok, false);
});

test('a missing session fails planned verification even when all requested turns arrived', { skip }, async (t) => {
  const w = await interrupted(t);
  w.deps.restartSnapshot = async () => ({ sessions: [] });
  const r = await w.beat(0);
  assert.equal(r.ok, false);
  assert.equal(r.failed.stage, 'verify');
  assert.equal(readIncidents(w.deps.state)[0].ok, false);
  assert.match(w.told.join(' '), /planned restart.*--status/i);
  const record = JSON.parse(fs.readFileSync(path.join(w.deps.state, 'restart-verified.json')));
  assert.equal(record.verified.ok, false);
  assert.equal(record.verified.problems[0].what, 'session-missing');
});

test('a stopped runner that never got the app to exit leaves no intent for a later crash', { skip }, async (t) => {
  const w = await interrupted(t);
  w.procs = [{ pid: 100, ppid: 1, command: `${BUNDLE}/Contents/MacOS/fake` }];
  w.deps.busyCount = async () => 1;
  const st = w.deps.restartState();
  w.deps.status({ ...st, updated: new Date(Date.now() - 90000).toISOString() });
  assert.equal((await w.beat()).action, 'ok');
  w.procs = [];
  assert.equal((await w.beat(310000)).action, 'crash');
});

test('two heartbeats that see the same crash resume the sessions once', { skip }, async (t) => {
  const w = await interrupted(t);
  w.crashes.push({ at: Date.now(), file: 'fake.ips', summary: { signal: 'SIGABRT', frames: [] } });
  await Promise.all([w.beat(0), w.beat(0)]);
  const sent = w.app.received.filter((m) => /restarted at/.test(m.prompt)).map((m) => m.id);
  assert.equal(new Set(sent).size, sent.length, 'no session is messaged twice');
});

test('a stale plan, another generation or a real crash report cannot turn a crash into a planned restart', { skip }, async (t) => {
  for (const reason of ['old', 'other', 'report']) {
    const w = await interrupted(t);
    if (reason === 'old') {
      const st = w.deps.restartState();
      w.deps.status({ ...st, intent: { ...st.intent, at: Date.now() - 3600000 } });
    }
    if (reason === 'other') {
      const st = w.deps.readState();
      st.app.key = `100:${w.startedAt - 1000}`;
      w.deps.writeState(st);
    }
    if (reason === 'report') w.crashes.push({ at: Date.now(), file: 'fake.ips', summary: { signal: 'SIGABRT', frames: [] } });
    assert.equal((await w.beat(310000)).action, 'crash', reason);
    assert.deepEqual(w.app.received.filter((m) => /restarted at/.test(m.prompt)).map((m) => m.id), [C]);
  }
});

test('a fake crash: a crash report and no app means relaunch and resume; no report and nothing working means it stays closed', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  await w.beat();
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.deps.state, 'heartbeat.json'), 'utf8')).app.pid, 100);
  w.procs = [];
  w.crashes = [{ file: '/x/github-1.ips', at: Date.now() + 1000, summary: { signal: 'SIGABRT', frames: ['-[NSWindow setStyleMask:]', 'NSPerformVisuallyAtomicChange'] } }];
  const r = await w.beat(30000);
  assert.equal(r.action, 'crash', JSON.stringify(r.lines));
  assert.equal(w.opens, 1);
  assert.deepEqual(r.resume.map((x) => x.outcome), ['resumed', 'resumed']);
  assert.match(w.told[0], /^The Copilot app crashed at \d\d:\d\d \(SIGABRT in -\[NSWindow setStyleMask:\] ← NSPerformVisuallyAtomicChange\); I relaunched it and 2 of 2 sessions resumed\./);
  await w.done();
  const q = await world({ sessions: [{ id: B, title: 'idle b', events: DONE }] });
  await q.beat();
  q.procs = [];
  const n = await q.beat(30000);
  assert.equal(n.action, 'absent');
  assert.equal(q.opens, 0, 'an app a person quit stays quit');
  assert.deepEqual(q.told, []);
  await q.done();
  // Sessions working and the app gone: relaunched after five minutes even with no crash report.
  const r2 = await world({ sessions: sessions() });
  await r2.beat();
  assert.equal(JSON.parse(fs.readFileSync(path.join(r2.deps.state, 'heartbeat.json'), 'utf8')).app.busy, 1, 'the beat notes how many sessions are running');
  r2.procs = [];
  assert.equal((await r2.beat(60000)).action, 'absent');
  assert.equal(r2.opens, 0, 'one minute gone is not enough');
  const late = await r2.beat(280000);
  assert.equal(late.action, 'crash');
  assert.equal(r2.opens, 1);
  await r2.done();
});

test('a gap in the runs is the Mac stopping: the cause is recorded, and the person hears once, after the sessions resumed', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  const at = (h, m) => new Date(2026, 10, 15, h, m).getTime();
  const gapTo = Date.now();
  const gapFrom = gapTo - 25 * 60000;
  fs.mkdirSync(w.deps.state, { recursive: true });
  fs.writeFileSync(path.join(w.deps.state, 'heartbeat.json'), JSON.stringify({ beat_at: new Date(gapFrom).toISOString() }));
  w.facts = { boot: gapFrom + 19 * 60000, installs: [{ name: 'macOS 27.2.1', at: gapFrom + 13 * 60000 }], onDemand: gapFrom + 60000 };
  void at;
  const r = await w.beat(0);
  assert.equal(r.action, 'ok');
  const inc = readIncidents(w.deps.state).filter((x) => x.kind === 'stall');
  assert.equal(inc.length, 1);
  assert.equal(inc[0].cause, 'update');
  assert.deepEqual(w.told, [], 'not yet: the sessions have not been resumed');
  w.resumed = { at: new Date(Date.now() + 5000).toISOString(), resumed: [{ id: A, outcome: 'resumed' }, { id: C, outcome: 'resumed' }] };
  await w.beat(30000);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /macOS 27\.2\.1.*housesitter did not schedule it.*Everything came back by launchd, and 2 of 2 sessions resumed\.$/);
  await w.beat(30000);
  assert.equal(w.told.length, 1, 'told once');
  await w.done();
});

test('a new login session with no reboot (a display-change crash) is recorded and told once, after the resume', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  await w.beat(0);
  const login = Date.now() - 5000;
  Object.assign(w.deps, { loginStartedAt: async () => login, bootedAt: async () => Date.now() - 3 * 86400000, sessionCrashes: () => ({ names: ['ControlCenter', 'loginwindow'], display: true }) });
  const r = await w.beat(40000);
  assert.equal(r.action, 'ok');
  const inc = readIncidents(w.deps.state).filter((x) => x.kind === 'stall');
  assert.equal(inc.length, 1);
  assert.equal(inc[0].cause, 'display-crash');
  assert.deepEqual(w.told, [], 'not yet: the sessions have not been resumed');
  w.resumed = { at: new Date(login + 60000).toISOString(), resumed: [{ id: A, outcome: 'resumed' }] };
  await w.beat(30000);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0], /login session restarted at .* without a reboot: macOS crashed while the displays changed.*Crash reports then: ControlCenter, loginwindow\. Everything came back by launchd, and 1 of 1 session resumed\.$/);
  await w.beat(30000);
  assert.equal(w.told.length, 1, 'told once: the same login is not news again');
  await w.done();
});

test('a login that follows a reboot is not a lost login session', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  await w.beat(0);
  Object.assign(w.deps, { loginStartedAt: async () => Date.now(), bootedAt: async () => Date.now() - 1000, sessionCrashes: () => ({}) });
  await w.beat(40000);
  assert.equal(readIncidents(w.deps.state).filter((x) => x.kind === 'stall').length, 0);
  await w.done();
});

test('settleStall tells after ten minutes even if no resume was recorded', { skip }, async () => {
  const told = [];
  const deps = { now: () => 1e12, tell: async (t) => told.push(t), resumed: () => null };
  const st = { stall_pending: { to: new Date(1e12 - 11 * 60000).toISOString(), mins: 25, cause: 'hang', text: 'The Mac stopped.' } };
  assert.equal(await settleStall({ st, deps }), null);
  assert.match(told[0], /^The Mac stopped\. The sessions had not finished resuming/);
});

test('a gap while the job was switched off is "paused", never a hang, and is never told', { skip }, async () => {
  assert.equal(classifyGap({ from: 0, to: 66 * 60000, facts: { paused: true, load: '1' } }).cause, 'paused');
  const w = await world({ sessions: sessions() });
  w.facts = { paused: true };
  await w.beat();
  await w.beat(66 * 60000);
  assert.deepEqual(w.told, [], 'a pause is recorded but nobody is told');
  await w.beat(40000);
  assert.deepEqual(w.told, []);
  await w.done();
});

test('a streak from before the progress rule (socket-timeout) is dropped, not reported', { skip }, async () => {
  const w = await world({ sessions: sessions() });
  await w.beat();
  const f = path.join(w.root, 'state', 'heartbeat.json');
  const o = JSON.parse(fs.readFileSync(f, 'utf8'));
  o.bad = { since: new Date(Date.now() - 4565000).toISOString(), last: new Date(Date.now() - 4000000).toISOString(), count: 5, failures: ['socket-timeout'] };
  fs.writeFileSync(f, JSON.stringify(o));
  const r = await w.beat();
  assert.equal(r.action, 'ok');
  assert.ok(!r.lines.some((l) => /socket-timeout|did not for/.test(l)));
  await w.done();
});
