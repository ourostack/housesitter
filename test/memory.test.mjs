import './setup.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { look, memoryProblems, memoryUsers, reading, realDeps, tellAgent } from '../src/memory.mjs';

const MIN = 60000, T0 = Date.parse('2026-12-27T17:00:00Z');

// A Mac whose apps have a turn at every reading, unless they are paused or idle.
function mac({ short = true, boxes = [], memoryBox = false, close = {} } = {}) {
  const m = { apps: {}, short, boxes, memoryBox, close, sent: [], woken: [], closing: 0, looks: 0, ok: true, state: fs.mkdtempSync(path.join(os.tmpdir(), 'hs-memory-')) };
  const read = () => Object.entries(m.apps).map(([app, a]) => { if (!a.paused && !a.idle) a.turns += 9; return { app, pid: a.pid, started: a.started ?? '1.0', turns: a.turns, traced: !!a.traced, paused: !!(a.paused || a.mark) }; });
  const deps = {
    short: async () => m.short,
    look: async (s) => { m.looks += 1; if (m.fails === m.looks) throw new Error('too busy'); return { apps: s ? [read(), read()] : [], boxes: [...m.boxes] }; },
    carryOn: (pid) => { m.woken.push(pid); for (const a of Object.values(m.apps)) if (a.pid === pid && !a.stuck) a.paused = false; },
    memoryBox: async () => m.memoryBox,
    close: async (id) => { m.closing += 1; if (m.close && !m.close.no) m.boxes = m.boxes.filter((b) => b !== id); return m.close; },
  };
  m.look = async (min, o = {}) => {
    const now = T0 + min * MIN;
    m.looks = 0;
    if ((await look({ state: m.state, now, deps, ...o })).tell) await tellAgent({ state: m.state, name: 'mini', now, users: async () => [{ name: 'node', gb: 12.34 }], tell: async (t) => { m.sent.push(t); return { ok: m.ok }; } });
  };
  m.page = (min) => memoryProblems(m.state, T0 + min * MIN).join('; ');
  return m;
}
const paused = (more = {}) => ({ pid: 1, turns: 5, paused: true, ...more });

test('a reading tells a stopped app from an idle one', () => {
  const said = (flags, status) => { const b = Buffer.alloc(232); b.writeUInt32LE(flags, 0); b.writeUInt32LE(status, 4); b.writeInt32LE(7, 216); return reading(b.toString('base64')); };
  assert.deepEqual([said(0x400, 2).paused, said(0x1400, 2).paused, said(0, 4).paused, said(2, 4).traced, said(0, 2).turns], [false, true, true, true, 7]);
});

test('a paused app is told to carry on and the agent hears once; busy, idle and debugged apps are no news', async () => {
  const m = mac();
  m.apps = { Messages: paused(), BlueBubbles: { pid: 2, turns: 5 }, Orca: paused({ pid: 3, traced: true }), 'GitHub Copilot': { pid: 4, turns: 5, idle: true } };
  await m.look(0);
  assert.ok(m.woken.includes(1) && !m.woken.includes(2) && !m.woken.includes(3));
  assert.equal(m.sent.length, 1);
  assert.match(m.sent[0], /macOS had paused Messages while memory was short\. Housesitter told it to carry on\. It runs again\.\nHousesitter quit no app\.\nMost memory now: node 12\.3 GB/);
  assert.match(m.page(59), /macOS paused Messages; it was told to carry on; its agent has been asked/);
  await m.look(1);
  assert.equal(m.sent.length, 1);
  assert.equal(m.page(62), '');
});

test('memory that is short all day is no news, and with enough memory a still app is left alone', async () => {
  const m = mac();
  m.apps = { Messages: { pid: 1, turns: 5, idle: true } };
  await m.look(0); await m.look(1);
  m.short = false; m.apps.Messages.paused = true; m.woken = [];
  await m.look(2);
  assert.deepEqual([m.sent, m.woken, m.page(2)], [[], [], '']);
});

test('a mark that macOS leaves on an app that runs again is not taken for a new pause', async () => {
  const m = mac();
  m.apps = { Messages: paused({ mark: true }) };
  await m.look(0);
  m.apps.Messages.idle = true;
  await m.look(90);
  assert.equal(m.sent.length, 1);
  m.apps.Messages = paused({ pid: 9, started: '2.0' });
  await m.look(91);
  assert.equal(m.sent.length, 2, 'started anew, and paused again');
});

test('an app that does not start again is told as such, stays on the page, and is seen to run even when memory is back', async () => {
  const m = mac();
  m.apps = { Messages: paused({ stuck: true }) };
  await m.look(0);
  assert.match(m.sent[0], /It has not started again/);
  assert.match(m.page(0), /Messages has not started again; its agent has been asked/);
  m.short = false; m.apps.Messages.stuck = false;
  await m.look(1); await m.look(2);
  assert.doesNotMatch(m.page(2), /not started again/);
});

test('what was done is told even when the look after it fails', async () => {
  const m = mac();
  m.apps = { Messages: paused() }; m.fails = 2;
  await m.look(0);
  assert.match(m.sent[0], /told it to carry on\. Whether it runs again could not be read/);
  const n = mac({ short: false, boxes: [7], memoryBox: true });
  n.fails = 2; await n.look(0); await n.look(1);
  assert.match(n.sent.join(), /was not seen to go/);
  assert.deepEqual(n.boxes, []);
});

test('the agent hears at most once an hour of the same app, at once of another, and a message that failed is sent again', async () => {
  const m = mac(), pause = (app) => { m.apps[app] = paused({ pid: app.length }); };
  m.ok = false; pause('Messages'); await m.look(0);
  assert.match(m.page(0), /has not been reached/);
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
  assert.match(m.page(0), /ran out of memory at .*no app was quit/);

  const n = mac({ short: false, boxes: [7], memoryBox: true, close: null });
  for (const min of [0, 1, 2]) await n.look(min, { kvm: 'mini' });
  assert.deepEqual([n.closing, n.sent.length, n.boxes], [1, 1, [7]]);
  assert.match(n.sent[0], /left it open: .*Accessibility.*housesitter click mini .*Never press Force Quit/);
  assert.match(n.page(2), /is open on its screen; its agent has been asked/);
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
  assert.deepEqual([m.closing, m.boxes, m.page(90)], [0, [8], '']);
});

test('the same program counts once among those that use the most memory', () => {
  assert.deepEqual(memoryUsers('PID MEM COMMAND\n12 1536M+ copilot \n13 512M- copilot\n14 3G  Google Chrome He\n15 2801K login'), [{ name: 'Google Chrome He', gb: 3 }, { name: 'copilot', gb: 2 }]);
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
  const forceQuit = async () => { execFileSync('/usr/bin/osascript', ['-e', 'tell application "System Events" to key code 53 using {command down, option down}']); await wait(4000); };
  const stopped = await app('BlueBubbles'), held = await app('Orca');
  const debug = spawn('sudo', ['lldb', '-p', String(held)], { stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    for (let i = 0; i < 20 && !(await one('Orca')).traced; i += 1) await wait(1000);
    assert.deepEqual(await one('Orca'), { runs: false, traced: true }, 'the debugger holds it');
    process.kill(stopped, 'SIGSTOP');
    assert.equal((await one('BlueBubbles')).runs, false);
    const took = await again();
    t.diagnostic(`one look took ${took} ms`);
    assert.ok(took < 55000, 'with a look every minute, within two minutes');
    assert.equal((await one('BlueBubbles')).runs, true);
    assert.deepEqual(await one('Orca'), { runs: false, traced: true });
    assert.match(sent.at(-1), /paused BlueBubbles.*It runs again/);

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
    for (const pid of [stopped, held]) process.kill(pid, 0); // both are still there
  } finally {
    debug.stdin.end('detach\nquit\n');
    for (const pid of [stopped, held]) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
});
