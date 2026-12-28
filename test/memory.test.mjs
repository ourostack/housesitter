import './setup.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { look, memoryProblems, memoryUsers, realDeps } from '../src/memory.mjs';

const MIN = 60000, T0 = Date.parse('2026-12-27T17:00:00Z');

// A Mac whose apps have a turn at every reading, unless they are paused.
function mac({ short = true, boxes = [], memoryBox = false, close = {} } = {}) {
  const m = { apps: {}, short, boxes, memoryBox, close, sent: [], woken: [], closing: 0, ok: true, state: fs.mkdtempSync(path.join(os.tmpdir(), 'hs-memory-')) };
  const read = () => Object.entries(m.apps).map(([app, a]) => { if (!a.paused) a.turns += 9; return { app, pid: a.pid, started: a.started ?? '1.0', turns: a.turns, traced: !!a.traced }; });
  const deps = {
    short: async () => m.short,
    look: async (s) => ({ apps: s ? [read(), read()] : [], boxes: [...m.boxes] }),
    carryOn: (pid) => { m.woken.push(pid); for (const a of Object.values(m.apps)) if (a.pid === pid && !a.stuck) a.paused = false; },
    memoryBox: async () => m.memoryBox,
    close: async (id) => { m.closing += 1; if (m.close && !m.close.no) m.boxes = m.boxes.filter((b) => b !== id); return m.close; },
    users: async () => [{ name: 'node', gb: 12.34 }],
  };
  m.look = (min, o = {}) => look({ state: m.state, name: 'mini', now: T0 + min * MIN, deps, tell: async (t) => { m.sent.push(t); return { ok: m.ok }; }, ...o });
  return m;
}

test('a paused app is told to carry on and the agent hears once; a busy app and one that a debugger holds are left alone', async () => {
  const m = mac();
  m.apps = { Messages: { pid: 1, turns: 5, paused: true }, BlueBubbles: { pid: 2, turns: 5 }, Orca: { pid: 3, turns: 5, paused: true, traced: true } };
  await m.look(0);
  assert.deepEqual(m.woken, [1]);
  assert.equal(m.sent.length, 1);
  assert.match(m.sent[0], /paused Messages because memory ran out.*it runs again/);
  assert.match(m.sent[0], /No app was quit\.\nMost memory now: node 12\.3 GB/);
  assert.match(memoryProblems(m.state, T0 + 59 * MIN).join(), /macOS paused Messages; it runs again/);
  await m.look(1);
  assert.deepEqual([m.woken, m.sent.length], [[1], 1]);
  assert.deepEqual(memoryProblems(m.state, T0 + 61 * MIN), []);
});

test('memory that is short all day is no news, and with enough memory a still app is left alone', async () => {
  const m = mac();
  m.apps = { Messages: { pid: 1, turns: 5 } };
  await m.look(0); await m.look(1);
  m.short = false; m.apps.Messages.paused = true;
  await m.look(2);
  assert.deepEqual([m.sent, m.woken, memoryProblems(m.state, T0 + 2 * MIN)], [[], [], []]);
});

test('an app that stays still is told of the second time, never as one that runs again', async () => {
  const m = mac();
  m.apps = { Messages: { pid: 1, turns: 5, paused: true, stuck: true } };
  await m.look(0);
  assert.deepEqual([m.sent, memoryProblems(m.state, T0)], [[], []]);
  await m.look(1);
  assert.match(m.sent[0], /Messages stood still while memory was short, and did not carry on/);
});

test('the agent hears at most once an hour of the same thing, and a message that failed is sent again', async () => {
  const m = mac(), pause = () => { m.apps.Messages = { pid: 1, turns: 5, paused: true }; };
  m.ok = false; pause(); await m.look(0);
  m.ok = true; await m.look(1); assert.equal(m.sent.length, 1, 'not every minute');
  await m.look(5); assert.equal(m.sent.length, 2);
  pause(); await m.look(20); pause(); await m.look(30); assert.equal(m.sent.length, 2);
  await m.look(66); assert.equal(m.sent[2].match(/had paused Messages/g).length, 2, 'both, in one message');
  await m.look(130); assert.equal(m.sent.length, 3);
});

test('the memory box is closed; where it cannot be, the agent hears how to and it is tried again', async () => {
  const m = mac({ short: false, boxes: [7], memoryBox: true });
  await m.look(0);
  assert.match(m.sent[0], /Housesitter closed it/);
  assert.match(memoryProblems(m.state, T0).join(), /ran out of memory at .*no app was quit/);

  const n = mac({ short: false, boxes: [7], memoryBox: true, close: null });
  for (const min of [0, 1, 2]) await n.look(min, { kvm: 'mini' });
  assert.deepEqual([n.closing, n.sent.length, n.boxes], [1, 1, [7]]);
  assert.match(n.sent[0], /left it open: .*Accessibility.*housesitter click mini .*Never press Force Quit/);
  assert.match(memoryProblems(n.state, T0 + 2 * MIN).join(), /is open on its screen/);
  n.close = {}; await n.look(5);
  assert.deepEqual(n.boxes, []);
});

test('any other box of the login window stays open, and the agent hears once after five minutes', async () => {
  const m = mac({ short: false, boxes: [8] });
  for (const min of [0, 4]) await m.look(min);
  assert.deepEqual(m.sent, []);
  for (const min of [5, 6, 90]) await m.look(min);
  assert.equal(m.sent.length, 1);
  assert.match(m.sent[0], /may be the Force Quit window, opened by a person, so it was left open/);
  assert.deepEqual([m.closing, m.boxes, memoryProblems(m.state, T0 + 90 * MIN)], [0, [8], []]);
});

test('the same program counts once among those that use the most memory', () => {
  assert.deepEqual(memoryUsers('PID MEM COMMAND\n12 1536M+ copilot \n13 512M- copilot\n14 3G  Google Chrome He\n15 2801K login'), [{ name: 'Google Chrome He', gb: 3 }, { name: 'copilot', gb: 2 }]);
});

// Only on a Mac nobody uses: it pauses stand-in apps, has a debugger hold one, and opens macOS's own memory box and Force Quit window.
test('on a real Mac', { skip: !process.env.REAL_MEMORY && 'set REAL_MEMORY=1 on a Mac nobody uses' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-apps-')), state = path.join(dir, 'state'), deps = { ...realDeps(), short: async () => true }, sent = [];
  let now = Date.now();
  const again = async (ms = MIN) => { now += ms; const from = Date.now(); await look({ state, name: 'test', deps, now, log: (l) => t.diagnostic(l), tell: async (x) => { sent.push(x); return { ok: true }; } }); return Date.now() - from; };
  const app = (name) => (async () => {
    execFileSync('/usr/bin/osacompile', ['-s', '-o', path.join(dir, `${name}.app`), '-e', 'on idle\nreturn 1\nend idle']);
    execFileSync('/usr/bin/open', ['-g', path.join(dir, `${name}.app`)]);
    for (let i = 0; i < 30; i += 1) { const a = (await deps.look(1)).apps.at(-1).find((x) => x.app === name); if (a) return a.pid; }
    throw new Error(`${name} did not start`);
  })();
  const one = async (name) => { const [a, b] = (await deps.look(5)).apps.map((l) => l.find((x) => x.app === name)); return { runs: a.turns !== b.turns, traced: b.traced }; };
  const forceQuit = async () => { execFileSync('/usr/bin/osascript', ['-e', 'tell application "System Events" to key code 53 using {command down, option down}']); await wait(4000); };
  const paused = await app('BlueBubbles'), held = await app('Orca');
  const debug = spawn('sudo', ['lldb', '-p', String(held)], { stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    for (let i = 0; i < 20 && !(await one('Orca')).traced; i += 1) await wait(1000);
    assert.deepEqual(await one('Orca'), { runs: false, traced: true }, 'the debugger holds it');
    process.kill(paused, 'SIGSTOP');
    assert.equal((await one('BlueBubbles')).runs, false);
    const took = await again();
    t.diagnostic(`one look took ${took} ms`);
    assert.ok(took < 55000, 'with a look every minute, within two minutes');
    assert.equal((await one('BlueBubbles')).runs, true);
    assert.deepEqual(await one('Orca'), { runs: false, traced: true });
    assert.match(sent.at(-1), /paused BlueBubbles/);

    execFileSync('/usr/bin/defaults', ['write', 'com.apple.loginwindow', 'DebugShowLowMemoryPanel', '-bool', 'true']);
    await forceQuit();
    if (process.env.SHOTS) execFileSync('/usr/sbin/screencapture', ['-x', path.join(process.env.SHOTS, 'memory-box.png')]);
    assert.equal((await deps.look(0)).boxes.length, 1);
    await again();
    assert.deepEqual((await deps.look(0)).boxes, []);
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
    for (const pid of [paused, held]) process.kill(pid, 0); // both are still there
  } finally {
    debug.stdin.end('detach\nquit\n');
    for (const pid of [paused, held]) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
});
