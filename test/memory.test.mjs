import './setup.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { keepWatching, look, lookAtTable, memoryProblems, memoryUsers, QUIET, reading, realDeps, SPEAK, stopWatching, tableOf, tellAgent, WATCH, watch } from '../src/memory.mjs';
import { installAgent } from '../src/recovery.mjs';
import { memoryReport } from './fixtures/memory-report.mjs';

const MIN = 60000, T0 = Date.parse('2026-12-27T17:00:00Z');

// A Mac whose apps have a turn at every reading, unless they are paused or idle.
function mac({ short = true, boxes = [], memoryBox = false, close = {}, unmarks = false } = {}) {
  const m = { apps: {}, short, boxes, memoryBox, close, unmarks, sent: [], woken: [], closing: 0, looks: 0, ok: true, spent: 0, slow: 0, state: fs.mkdtempSync(path.join(os.tmpdir(), 'hs-memory-')) };
  const read = () => Object.entries(m.apps).map(([app, a]) => { if (!a.paused && !a.idle) a.turns += 9; if (a.late) { a.late -= 1; a.turns += 1; } return { app, pid: a.pid, started: a.started ?? '1.0', turns: a.turns, traced: !!a.traced, stopped: !!a.paused && !a.kernel, mark: !!(a.mark || (a.paused && a.kernel)) }; });
  const deps = {
    short: async () => m.short,
    look: async (s) => { m.looks += 1; m.at?.(m.looks); if (m.fails === m.looks) throw new Error('too busy'); return { apps: s ? [read(), read()] : [], boxes: [...m.boxes] }; },
    carryOn: (pid) => { m.woken.push(pid); for (const a of Object.values(m.apps)) if (a.pid === pid && !a.stuck) a.paused = false; },
    memoryBox: async () => m.memoryBox,
    unmark: async () => { m.spent += m.slow; if (m.unmarks) for (const a of Object.values(m.apps)) a.mark = false; return m.unmarks; },
    clock: () => m.spent,
    pause: async (ms) => { m.waited = (m.waited ?? 0) + ms; m.spent += ms; },
    close: async (id) => { m.closing += 1; m.spent += m.slow; if (m.close && !m.close.no && !m.refuses?.()) m.boxes = m.boxes.filter((b) => b !== id); return m.close; },
  };
  m.look = async (min, o = {}) => {
    const now = T0 + min * MIN;
    m.looks = 0;
    if ((await look({ state: m.state, now, deps, ...o })).tell) await tellAgent({ state: m.state, name: 'mini', now, users: async () => [{ name: 'node', gb: 12.34 }], tell: async (t) => { m.sent.push(t); return { ok: m.ok }; } });
  };
  m.page = async (min) => (await memoryProblems(m.state, T0 + min * MIN, async () => [{ name: 'node', gb: 12.34 }])).join('; ');
  return m;
}
const paused = (more = {}) => ({ pid: 1, turns: 5, paused: true, ...more });

test('a reading tells a stopped app from an idle one', () => {
  const said = (flags, status) => { const b = Buffer.alloc(232); b.writeUInt32LE(flags, 0); b.writeUInt32LE(status, 4); b.writeInt32LE(7, 216); return reading(b.toString('base64')); };
  assert.deepEqual([said(0x400, 2).mark, said(0x1400, 2).mark, said(0, 2).stopped, said(0, 4).stopped, said(2, 4).traced, said(0, 2).turns], [false, true, false, true, true, 7]);
});

test('a paused app is told to carry on and the agent hears once; busy, idle and debugged apps are no news', async () => {
  const m = mac();
  m.apps = { Messages: paused(), BlueBubbles: { pid: 2, turns: 5 }, Orca: paused({ pid: 3, traced: true }), 'GitHub Copilot': { pid: 4, turns: 5, idle: true } };
  await m.look(0);
  assert.deepEqual(m.woken, [1]);
  assert.equal(m.sent.length, 1);
  assert.match(m.sent[0], /Messages was found paused while memory was short\. Housesitter told it to carry on\. It runs again\.\nHousesitter quit no app\.\nMost memory now: node 12\.3 GB/);
  assert.match(await m.page(59), /Messages was found paused; it was told to carry on; its agent has been asked/);
  await m.look(1);
  assert.equal(m.sent.length, 1);
  assert.equal(await m.page(62), '');
});

test('a stopped app that takes its last turn during the look is found paused in that look', async () => {
  const m = mac();
  m.apps = { Messages: paused({ late: 2 }) };
  await m.look(0);
  assert.deepEqual(m.woken, [1]);
  assert.match(m.sent[0], /Messages was found paused.*It runs again/);
});

test('memory that is short all day is no news, and with enough memory a still app is left alone', async () => {
  const m = mac();
  m.apps = { Messages: { pid: 1, turns: 5, idle: true } };
  await m.look(0); await m.look(1);
  m.short = false; m.apps.Messages.paused = true; m.woken = [];
  await m.look(2);
  assert.deepEqual([m.sent, m.woken, await m.page(2)], [[], [], '']);
});

test('a mark that macOS leaves on an app that runs again is not taken for a new pause; a stop, a long stand and a new start are', async () => {
  const m = mac();
  m.apps = { Messages: paused({ kernel: true, mark: true }) };
  await m.look(0);
  m.apps.Messages.idle = true;
  for (const min of [2, 4]) { m.apps.Messages.turns += 1; await m.look(min); }
  await m.look(6);
  assert.deepEqual(m.woken, [1]);
  m.apps.Messages.kernel = false; m.apps.Messages.paused = true; await m.look(7);
  assert.equal(m.woken.length, 2, 'a signal stopped it');
  m.apps.Messages.turns += 1; await m.look(20); await m.look(26);
  assert.equal(m.woken.length, 3, 'no turn in all of five minutes');
  m.apps.Messages = paused({ pid: 9, kernel: true, started: '2.0' }); await m.look(27);
  assert.equal(m.woken.at(-1), 9);
});

test('an app that does not start again counts as one pause, stays on the page, and is looked at until it runs', async () => {
  const m = mac();
  m.apps = { Messages: paused({ stuck: true }) };
  await m.look(0);
  assert.match(m.sent[0], /It has not started again/);
  m.short = false;
  for (let min = 1; min <= 61; min += 1) await m.look(min);
  assert.equal(m.sent.length, 2);
  assert.match(m.sent[1], /Messages has stood still since .*It has not started again/);
  assert.doesNotMatch(m.sent[1], /times/);
  assert.match(await m.page(61), new RegExp(`short of memory at ${/since (\d+:\d+)/.exec(m.sent[1])[1]}, .*Messages has not started again; its agent has been asked`));
  m.apps.Messages.stuck = false;
  await m.look(62); await m.look(63);
  assert.equal(await m.page(63), '');
  assert.equal(m.woken.length, 63);
});

test('what was over before it could be told is not told as if it still were so', async () => {
  const m = mac();
  m.apps = { Messages: paused({ stuck: true, kernel: true, mark: true }) };
  await m.look(0); await m.look(1);
  Object.assign(m.apps.Messages, { stuck: false, paused: false });
  await m.look(2); await m.look(61);
  assert.match(m.sent[1], /Messages was found paused at .* It runs again\./);
  assert.doesNotMatch(m.sent[1], /not started again/);
  m.apps.Messages.idle = true; await m.look(62); m.apps.Messages.turns += 1; await m.look(130);
  assert.deepEqual([m.sent.length, await m.page(130)], [2, ''], 'the mark it kept is no new pause');

  const n = mac({ short: false, boxes: [7], memoryBox: true, close: null });
  n.ok = false; await n.look(0); n.boxes = []; n.ok = true; await n.look(6);
  assert.equal(n.sent.length, 1);
});

test('what was done is told even when the look after it fails', async () => {
  const m = mac();
  m.apps = { Messages: paused() }; m.fails = 2;
  await m.look(0);
  assert.match(m.sent[0], /told it to carry on\. Whether it runs again could not be read/);
  assert.match(await m.page(0), /was told to carry on, and not yet seen to/);
  m.fails = 0; m.short = false; m.apps.Messages.paused = true; await m.look(1);
  assert.equal(m.woken.length, 2, 'and it is looked at again');
  assert.doesNotMatch(await m.page(1), /not yet seen/);
  const n = mac({ short: false, boxes: [7], memoryBox: true });
  n.fails = 2; await n.look(0); await n.look(1);
  assert.match(n.sent.join(), /was not seen to go/);
  assert.deepEqual(n.boxes, []);
});

test('the agent hears at most once an hour of the same app, at once of another, and a message that failed is sent again', async () => {
  const m = mac(), pause = (app) => { m.apps[app] = paused({ pid: app.length }); };
  m.ok = false; pause('Messages'); await m.look(0);
  assert.match(await m.page(0), /has not been told of this yet/);
  m.ok = true; await m.look(1); assert.equal(m.sent.length, 1, 'not every minute');
  await m.look(5); assert.equal(m.sent.length, 2);
  pause('Messages'); await m.look(20); pause('Messages'); await m.look(30); assert.equal(m.sent.length, 2);
  pause('BlueBubbles'); await m.look(31); assert.equal(m.sent.length, 3);
  assert.doesNotMatch(m.sent[2], /Messages/);
  await m.look(66); assert.match(m.sent[3], /Messages.*latest of 2 times/);
  await m.look(130); assert.equal(m.sent.length, 4);
});

test('the memory box is closed; where it cannot be, the agent hears how to and it is tried again', async () => {
  const m = mac({ short: false, boxes: [7], memoryBox: true });
  await m.look(0);
  assert.match(m.sent[0], /Housesitter closed it/);
  assert.match(await m.page(0), /ran out of memory at .*no app was quit/);

  const n = mac({ short: false, boxes: [7], memoryBox: true, close: null });
  for (const min of [0, 1, 2]) await n.look(min, { kvm: 'mini' });
  assert.deepEqual([n.closing, n.sent.length, n.boxes], [1, 1, [7]]);
  assert.match(n.sent[0], /left it open: .*Accessibility.*housesitter click mini .*Never press Force Quit/);
  assert.match(await n.page(2), /is open on its screen; most memory now: node 12\.3 GB; its agent has been asked/);
  n.close = {}; await n.look(5);
  assert.deepEqual(n.boxes, []);

  const lost = mac({ short: false, boxes: [7], memoryBox: true, close: { lost: true } });
  await lost.look(0);
  assert.match(lost.sent[0], /Housesitter closed it/);
});

test('any other box of the login window stays open, and the agent hears once after five minutes', async () => {
  const m = mac({ short: false, boxes: [8] });
  for (const min of [0, 4]) await m.look(min);
  assert.deepEqual(m.sent, []);
  for (const min of [5, 6, 90]) await m.look(min);
  assert.equal(m.sent.length, 1);
  assert.match(m.sent[0], /may be the Force Quit window, opened by a person, so it was left open/);
  assert.deepEqual([m.closing, m.boxes, await m.page(90)], [0, [8], '']);
});

test('a box that the log gives no answer about is asked about again, also after the agent has heard of it', async () => {
  const m = mac({ short: false, boxes: [9], memoryBox: null });
  for (const min of [0, 4, 5]) await m.look(min);
  assert.deepEqual([m.closing, m.boxes, m.sent.length], [0, [9], 1]);
  assert.match(m.sent[0], /has not yet answered whether it is the one about memory\. Housesitter goes on asking.*left open/);
  m.memoryBox = true;
  await m.look(6);
  assert.deepEqual(m.boxes, [9]);
  await m.look(10);
  assert.deepEqual([m.closing, m.boxes], [1, []]);

  const n = mac({ short: false, boxes: [9], memoryBox: null });
  for (const min of [0, 5]) await n.look(min);
  n.memoryBox = false; await n.look(10);
  n.memoryBox = true; await n.look(90);
  assert.deepEqual([n.closing, n.boxes, n.sent.length], [0, [9], 1]);

  const o = mac({ short: false, boxes: [9], memoryBox: null, close: null });
  for (const min of [0, 5]) await o.look(min);
  o.memoryBox = true;
  for (const min of [10, 11, 90]) await o.look(min);
  assert.equal(o.sent.length, 2);
  assert.match(o.sent[1], /run out of application memory.*Never press Force Quit/);
  assert.doesNotMatch(o.sent[1], /not yet answered/);
});

test('a box that macOS keeps up while it counts an app as paused is not called closed, and goes once the mark does', async () => {
  const m = mac({ short: false, boxes: [9], memoryBox: true });
  m.apps = { Orca: { pid: 3, turns: 5, mark: true } };
  m.refuses = () => m.apps.Orca.mark;
  await m.look(0); await m.look(5);
  assert.deepEqual([m.closing, m.boxes, m.sent.length], [2, [9], 1]);
  assert.match(m.sent[0], /left it open: its close button was pressed, but it was not seen to go\. .*fleet check-in --install adds it/);
  assert.doesNotMatch(await m.page(5), /no app was quit/);
  m.apps.Orca.mark = false; await m.look(10);
  assert.deepEqual([m.closing, m.boxes, m.woken], [3, [], []]);
  assert.match(await m.page(10), /ran out of memory at .*no app was quit/);
});

test('a box that macOS keeps up goes at the first press where the job that clears the mark is installed', async () => {
  const m = mac({ short: false, boxes: [9], memoryBox: true, unmarks: true });
  m.apps = { Orca: { pid: 3, turns: 5, mark: true } };
  m.refuses = () => m.apps.Orca.mark;
  await m.look(0);
  assert.deepEqual([m.closing, m.boxes], [1, []]);

  const n = mac({ short: false, boxes: [9], memoryBox: true, unmarks: true, close: null });
  await n.look(0);
  assert.doesNotMatch(n.sent[0], /--install/, 'it has the job, so that is not what is missing');
});

test('a press that does nothing just after the mark is cleared is repeated within the same look', async () => {
  const box = () => mac({ short: false, boxes: [9], memoryBox: true, unmarks: true });
  const m = box();
  m.refuses = () => m.closing < 3;
  await m.look(0);
  assert.deepEqual([m.closing, m.boxes, m.waited], [3, [], 10000]);
  assert.match(await m.page(0), /ran out of memory at .*no app was quit/);

  const late = box(); // the second press finds no box: the first one worked after all
  late.refuses = () => { if (late.closing === 2) { late.boxes = []; late.close = { no: 'it could not be found among the windows' }; } return true; };
  await late.look(0);
  assert.equal(late.closing, 2);
  assert.match(await late.page(0), /ran out of memory at .*no app was quit/);

  const never = box();
  never.refuses = () => true;
  await never.look(0); await never.look(1);
  assert.deepEqual([never.closing, never.waited, never.sent.length], [5, 20000, 1], 'then it is left for five minutes, and the agent hears of it once');
  assert.match(never.sent[0], /was not seen to go/);
});

test('on a slow Mac the presses stop after a minute, and the message is not sent again while it may still be on its way', async () => {
  const m = mac({ short: false, boxes: [9], memoryBox: true, unmarks: true });
  m.refuses = () => true; m.slow = 2 * MIN; m.ok = false;
  await m.look(0); // sent after 4 minutes
  assert.deepEqual([m.closing, m.sent.length], [1, 1]);
  m.slow = 0; m.boxes = [9]; await m.look(6);
  assert.equal(m.sent.length, 1);
  await m.look(10);
  assert.equal(m.sent.length, 2);
});

test('a memory box that an older version told the agent about is not told again', async () => {
  const m = mac({ short: false, boxes: [9], close: null });
  fs.writeFileSync(path.join(m.state, 'memory.json'), JSON.stringify({ boxes: [{ id: 9, since: '2026-12-27T14:00:00Z', memory: true, said: true }], events: [] }));
  for (const min of [0, 90]) await m.look(min);
  assert.deepEqual([m.closing, m.sent], [2, []]);
});

test('the same program counts once among those that use the most memory', () => {
  assert.deepEqual(memoryUsers('PID MEM COMMAND\n12 1536M+ copilot \n13 512M- copilot\n14 3G  Google Chrome He\n15 2801K login'), [{ name: 'Google Chrome He', gb: 3 }, { name: 'copilot', gb: 2 }]);
});

test('the page and notice name actual program totals, not repeated dialog group figures', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-memory-report-'));
  const { record, notice, dialog } = await memoryReport(state, 'open', T0);
  assert.deepEqual(dialog.map((app) => app.gb), [44.4, 44.4]);
  assert.match(record.problems.join('; '), /box.*is open.*most memory now: copilot 24\.0 GB, claude 6\.0 GB/);
  assert.match(notice, /Most memory now: copilot 24\.0 GB, claude 6\.0 GB/);
  assert.match(notice, /count everything started from the same place, not just the named app/);
  assert.match(notice, /same group total can appear beside several apps.*named app may use very little itself/);
  assert.match(notice, /Go by "Most memory now" for per-program usage, not the box's figures/);
  for (const text of [record.problems.join(' '), notice]) assert.doesNotMatch(text, /44\.4|Playwright.*GB|Chrome for Testing.*GB/);
});

test('unavailable readings are explicit; closed, unknown and stale boxes do not trigger a page reading', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-memory-unavailable-'));
  const unavailable = await memoryReport(state, 'unavailable', T0);
  assert.match(unavailable.record.problems.join(' '), /box.*is open.*per-program memory usage could not be read/);
  assert.match(unavailable.notice, /Most memory now: unavailable; per-program usage could not be read/);
  const closed = await memoryReport(state, 'closed', T0);
  assert.doesNotMatch(closed.record.problems.join(' '), /most memory|is open|could not be read/);
  const file = path.join(state, 'memory.json');
  for (const saved of [
    { at: new Date(T0).toISOString(), boxes: [] },
    { at: new Date(T0).toISOString(), boxes: [{ id: 7, memory: null }] },
    { at: new Date(T0 - 61 * MIN).toISOString(), boxes: [{ id: 7, memory: true }] },
  ]) {
    fs.writeFileSync(file, JSON.stringify(saved));
    assert.deepEqual(await memoryProblems(state, T0, () => assert.fail('no known-open current memory box')), []);
  }
});

test('a page reading has a short budget and cannot outlive its box generation', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-memory-race-'));
  const file = path.join(state, 'memory.json'), at = new Date(T0).toISOString();
  for (const boxes of [[], [{ id: 8, since: at, memory: true }], [{ id: 7, since: new Date(T0 + MIN).toISOString(), memory: true }]]) {
    fs.writeFileSync(file, JSON.stringify({ at, boxes: [{ id: 7, since: at, memory: true }] }));
    const problems = await memoryProblems(state, T0, async (budget) => {
      assert.equal(budget, 3000);
      fs.writeFileSync(file, JSON.stringify({ at, boxes }));
      return [{ name: 'old-reading', gb: 30 }];
    });
    assert.doesNotMatch(problems.join(' '), /old-reading/);
    if (!boxes.length) assert.deepEqual(problems, []);
    else assert.match(problems.join(' '), /usage could not be read/);
  }
  fs.writeFileSync(file, JSON.stringify({ at, boxes: [{ id: 7, since: at, memory: true }] }));
  const long = await memoryProblems(state, T0, async () => Array.from({ length: 5 }, (_, i) => ({ name: `${i}${'x'.repeat(200)}`, gb: 12.34 })));
  assert.ok(long.every((line) => line.length <= 300));
  assert.match(long.join(' '), /0x+\.\.\. 12\.3 GB.*4x+\.\.\. 12\.3 GB/);
  assert.match((await memoryProblems(state, T0, async () => [])).join(' '), /usage could not be read/);
});

test('a look that fails is tried again within seconds, and one that keeps failing does not run hot', async () => {
  const waits = [], said = [], ends = ['ok', 'fails', 'ok', ...Array(7).fill('fails'), 'ok'];
  let i = 0;
  await watch({ turns: ends.length, once: async () => { if (ends[i++] === 'fails') throw new Error('too busy'); }, sleep: async (ms) => { waits.push(ms / 1000); }, log: (l) => said.push(l) });
  assert.deepEqual(waits, [10, 5, 10, 5, 5, 5, 5, 5, 10, 10, 10]);
  assert.match(said[0], /could not look at the memory: too busy/);
});

test('the job is added, reloaded only when it changed or is gone, and stays off where it was switched off', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-memory-job-')), did = [];
  let held = [], loaded = false;
  const launchctl = async ([verb]) => { did.push(verb); if (verb === 'bootstrap') loaded = true; return { code: 0, stdout: '', stderr: '' }; };
  const keep = async (program) => { did.length = 0; const r = await keepWatching({ node: '/node', program, state: '/state', loaded: async () => loaded, install: (job) => installAgent({ ...job, home, held, launchctl, uid: 1 }) }); return [r.ok, did.includes('bootstrap')]; };
  assert.deepEqual(await keep('/a/memory.mjs'), [true, true]);
  assert.match(fs.readFileSync(path.join(home, 'Library', 'LaunchAgents', `${WATCH}.plist`), 'utf8'), /<string>\/a\/memory\.mjs<\/string>\s*<string>--watch<\/string>\s*<string>\/state<\/string>/);
  assert.deepEqual(await keep('/a/memory.mjs'), [true, false]);
  assert.deepEqual(await keep('/b/memory.mjs'), [true, true]);
  loaded = false;
  assert.deepEqual(await keep('/b/memory.mjs'), [true, true]);
  loaded = false; held = [WATCH];
  assert.deepEqual(await keep('/b/memory.mjs'), [true, false]);
});

test('an app paused while another one is being watched is told to carry on without waiting for it', async () => {
  const m = mac();
  m.apps = { Orca: paused({ stuck: true }), Messages: { pid: 2, turns: 5 } };
  m.at = (n) => { if (n === 3) m.apps.Messages.paused = true; }; // it ran at the second look
  await m.look(0);
  assert.deepEqual(m.woken, [1, 2]);
  assert.equal(m.sent.length, 1);
  assert.doesNotMatch(m.sent[0], /Messages/, 'whether it runs again is not known yet');
  m.at = null;
  await m.look(1); await m.look(6);
  assert.match(m.sent.at(-1), /Messages was found paused at .* It runs again/);
});

test('the job goes only with the last of the jobs that add it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-memory-stop-')), agents = path.join(home, 'Library', 'LaunchAgents'), gone = [];
  const file = (label) => path.join(agents, `${label}.plist`), stop = () => stopWatching({ keepers: ['check-in', 'heartbeat'], home, uninstall: async ({ label }) => { gone.push(label); return { ok: true }; } });
  fs.mkdirSync(agents, { recursive: true });
  for (const l of [WATCH, 'heartbeat']) fs.writeFileSync(file(l), '');
  await stop();
  assert.deepEqual(gone, []);
  fs.rmSync(file('heartbeat'));
  await stop();
  assert.deepEqual(gone, [WATCH]);
});

// A Mac whose table of compressed memory has 1000 segments. A share is what is in use; null: sysctl fails; an object: what it gave.
function table() {
  const f = { sent: [], state: fs.mkdtempSync(path.join(os.tmpdir(), 'hs-table-')), st: { boxes: [], events: [], paused: {}, marked: {} } };
  const users = async () => [{ name: 'node', gb: 12.34 }, { name: 'Google Chrome', gb: 3 }];
  const deps = { clock: () => 0, table: async () => { if (f.share === null) throw new Error('sysctl failed'); return typeof f.share === 'object' ? f.share : { used: Math.round(f.share * 1000), limit: 1000 }; } };
  f.look = async (min, share) => {
    const now = T0 + min * MIN;
    f.share = share;
    if (f.st) f.st.at = new Date(now).toISOString(); // as the apps' own look does
    if ((await lookAtTable({ state: f.state, now, deps, ...(f.st ? { st: f.st } : {}) })).tell) await tellAgent({ state: f.state, name: 'mini', now, users, tell: async (t) => { f.sent.push(t); return { ok: true }; } });
  };
  f.page = async (min) => (await memoryProblems(f.state, T0 + min * MIN, users)).join('; ');
  f.readings = () => fs.readFileSync(tableOf(f.state), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return f;
}

test('each look writes down how full the table of compressed memory is, and two days of it can be read back', async () => {
  const f = table();
  for (let min = 0; min <= 3 * 24 * 60; min += 10) await f.look(min, min === 600 * 6 ? null : 0.07 + (min % 300) / 1000);
  const said = f.readings(), last = Date.parse(said.at(-1).at);
  assert.equal(said.length, 2 * 24 * 6 + 1);
  assert.equal(last - Date.parse(said[0].at), 48 * 60 * MIN);
  assert.deepEqual(said.at(-1), { at: new Date(T0 + 3 * 24 * 60 * MIN).toISOString().replace('.000', ''), used: 190, limit: 1000 });
  assert.deepEqual(said.filter((r) => r.unread).map((r) => r.at), [new Date(T0 + 3600 * MIN).toISOString().replace('.000', '')]);
  assert.deepEqual([f.sent, await f.page(3 * 24 * 60)], [[], '']);
});

test('the agent hears once as the table fills, with the programs that hold the most memory, and not while it stays low', async () => {
  const f = table();
  for (const [min, share] of [[0, 0.07], [1, 0.2], [2, 0.35], [3, 0.4], [4, 0.49]]) await f.look(min, share);
  assert.deepEqual([f.sent, await f.page(4)], [[], '']);
  for (const [min, share] of [[5, 0.55], [6, 0.69], [7, SPEAK], [8, 0.8], [70, 0.9], [200, 0.97], [300, 0.99]]) await f.look(min, share);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /^Memory on mini:\n- At \d\d:\d\d macOS's table of compressed memory was 70% full \(700 of 1000 segments\)\. Near 98% macOS stops programs/);
  assert.match(f.sent[0], /Most memory now: node 12\.3 GB, Google Chrome 3\.0 GB\./);
  assert.doesNotMatch(f.sent[0], /memory box/, 'there is no box to explain');
  assert.equal(await f.page(300), "its compressed memory is 99% full (at " + new Date(T0 + 300 * MIN).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false }) + '); when it is full, macOS stops programs and the Mac can restart; most memory now: node 12.3 GB, Google Chrome 3.0 GB; its agent has been asked to find out why');
  await f.look(301, QUIET - 0.01);
  assert.equal(await f.page(301), '');
});

test('a table that hovers around the point is told once, and again only after it has emptied', async () => {
  const f = table();
  for (const [i, share] of [0.69, 0.71, 0.68, 0.72, 0.69, 0.55, 0.73, 0.51, 0.7].entries()) await f.look(i * 30, share);
  assert.equal(f.sent.length, 1);
  await f.look(300, 0.45); await f.look(330, 0.75);
  assert.equal(f.sent.length, 2);
});

test('a table that cannot be read is written down as unread and changes nothing', async () => {
  const f = table();
  for (const [min, share] of [[0, null], [1, { used: 5, limit: 0 }], [2, { used: NaN, limit: NaN }], [3, { used: 1200, limit: 1000 }], [4, { used: 900 }]]) await f.look(min, share);
  assert.deepEqual([f.sent, await f.page(4)], [[], '']);
  await f.look(5, 0.75);
  for (const [min, share] of [[6, null], [7, { used: 0, limit: 0 }], [70, null], [71, 0.75]]) await f.look(min, share);
  assert.equal(f.sent.length, 1, 'a reading that is missing is not taken for an empty table');
  assert.deepEqual(f.readings().map((r) => r.unread ? 'unread' : r.used), ['unread', 'unread', 'unread', 'unread', 'unread', 750, 'unread', 'unread', 'unread', 750]);
});

test('a watcher that starts again does not tell again', async () => {
  const f = table();
  await f.look(0, 0.75);
  f.st = null; // the next look reads what the last one saved, as after a restart
  for (const [min, share] of [[1, 0.8], [90, 0.85], [200, 0.9]]) await f.look(min, share);
  assert.equal(f.sent.length, 1);
});

test('a real Mac says how full its table of compressed memory is without root', { skip: !process.env.REAL_MEMORY && 'set REAL_MEMORY=1 on a Mac' }, async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-table-real-'));
  assert.notEqual(process.getuid(), 0);
  const r = await realDeps().table();
  t.diagnostic(`segments in use: ${r.used} of ${r.limit}`);
  assert.ok(Number.isInteger(r.used) && Number.isInteger(r.limit) && r.limit > 0 && r.used >= 0 && r.used <= r.limit, JSON.stringify(r));
  await lookAtTable({ state, log: (l) => t.diagnostic(l) });
  assert.deepEqual(Object.keys(fs.readFileSync(tableOf(state), 'utf8').trim().split('\n').map((l) => JSON.parse(l))[0]), ['at', 'used', 'limit']);
});

// Only on a Mac nobody uses: it pauses stand-in apps, has a debugger hold one, and opens macOS's own memory box and Force Quit window.
test('on a real Mac', { skip: !process.env.REAL_MEMORY && 'set REAL_MEMORY=1 on a Mac nobody uses' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-apps-')), state = path.join(dir, 'state'), deps = { ...realDeps(), short: async () => true }, sent = [];
  let now = Date.now();
  const again = async (ms = MIN) => { now += ms; const from = Date.now(); const { tell } = await look({ state, deps, now, log: (l) => t.diagnostic(l) }), took = Date.now() - from; if (tell) await tellAgent({ state, name: 'test', now, tell: async (x) => { sent.push(x); return { ok: true }; } }); return took; };
  const app = (name) => (async () => {
    execFileSync('/usr/bin/osacompile', ['-s', '-o', path.join(dir, `${name}.app`), '-e', 'on idle\nreturn 1\nend idle']);
    execFileSync('/usr/bin/open', ['-g', path.join(dir, `${name}.app`)]);
    for (let i = 0; i < 30; i += 1) { const a = (await deps.look(1)).apps.at(-1).find((x) => x.app === name); if (a) return a.pid; }
    throw new Error(`${name} did not start`);
  })();
  const one = async (name) => { const [a, b] = (await deps.look(5)).apps.map((l) => l.find((x) => x.app === name)); return { runs: a.turns !== b.turns, traced: b.traced }; };
  const halted = async (name) => { const [a, b] = (await deps.look(5)).apps.map((l) => l.find((x) => x.app === name)); t.diagnostic(`the stopped app: ${JSON.stringify(b)}`); return a.stopped && b.stopped && a.turns === b.turns; };
  const forceQuit = async () => { execFileSync('/usr/bin/osascript', ['-e', 'tell application "System Events" to key code 53 using {command down, option down}']); await wait(4000); };
  const stopped = await app('BlueBubbles'), held = await app('Orca');
  const debug = spawn('sudo', ['lldb', '-p', String(held)], { stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    // It counts as traced from the start of the attach, which halts it a little later.
    let orca = {};
    for (let i = 0; i < 20 && !(orca.traced && !orca.runs); i += 1) { orca = await one('Orca'); t.diagnostic(`the debugged app: ${JSON.stringify(orca)}`); }
    assert.deepEqual(orca, { runs: false, traced: true }, 'the debugger holds it');
    process.kill(stopped, 'SIGSTOP');
    // Stopping takes the app one last turn, which a busy Mac gives it late: until then it is still, and not yet stopped.
    let paused = false;
    for (let i = 0; i < 20 && !paused; i += 1) paused = await halted('BlueBubbles');
    assert.ok(paused, 'the signal pauses it');
    const took = await again();
    t.diagnostic(`one look took ${took} ms`);
    assert.ok(took < 55000, 'with a look every minute, within two minutes');
    assert.equal((await one('BlueBubbles')).runs, true);
    assert.deepEqual(await one('Orca'), { runs: false, traced: true });
    assert.match(sent.at(-1), /BlueBubbles was found paused.*It runs again/);

    execFileSync('/usr/bin/defaults', ['write', 'com.apple.loginwindow', 'DebugShowLowMemoryPanel', '-bool', 'true']);
    await forceQuit();
    if (process.env.SHOTS) execFileSync('/usr/sbin/screencapture', ['-x', path.join(process.env.SHOTS, 'memory-box.png')]);
    assert.equal((await deps.look(0)).boxes.length, 1);
    await again();
    assert.deepEqual((await deps.look(0)).boxes, []);
    await again(6 * MIN); // the agent heard of BlueBubbles a minute before
    assert.match(sent.at(-1), /Housesitter closed it/);

    execFileSync('/usr/bin/defaults', ['delete', 'com.apple.loginwindow', 'DebugShowLowMemoryPanel']);
    await wait(16000); // the memory box's last line in the log
    await forceQuit();
    const [window] = (await deps.look(0)).boxes;
    assert.ok(window);
    await again(); await again(6 * MIN);
    assert.deepEqual((await deps.look(0)).boxes, [window], "a person's Force Quit window stays");
    assert.match(sent.at(-1), /may be the Force Quit window/);
    assert.deepEqual(await deps.close(window), { no: 'its words are not the ones Housesitter knows' });
    for (const pid of [stopped, held]) process.kill(pid, 0); // both are still there
  } finally {
    debug.stdin.end('detach\nquit\n');
    for (const pid of [stopped, held]) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
});
