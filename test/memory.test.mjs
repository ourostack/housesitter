import './setup.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { pressClose, readPicture, readState, target } from '../src/memory-box-kvm.mjs';
import { keepWatching, look, lookAtBoxes, lookAtProcesses, lookAtTable, memoryProblems, memoryProcesses, memoryUsers, QUIET, reading, realDeps, SPEAK, stopWatching, tableOf, tellAgent, WATCH, watch, watchThisMac } from '../src/memory.mjs';
import { imageSize } from '../src/keys.mjs';
import { SCREEN } from '../src/prompts.mjs';
import { installAgent } from '../src/recovery.mjs';
import { memoryReport } from './fixtures/memory-report.mjs';

const MIN = 60000, T0 = Date.parse('2026-12-27T17:00:00Z');

// A Mac whose apps have a turn at every reading, unless they are paused or idle.
function mac({ short = true, boxes = [], memoryBox = false, close = {}, unmarks = false } = {}) {
  const m = { apps: {}, short, boxes, memoryBox, close, unmarks, sent: [], woken: [], closing: 0, letting: 0, held: null, looks: 0, ok: true, spent: 0, slow: 0, state: fs.mkdtempSync(path.join(os.tmpdir(), 'hs-memory-')) };
  const read = () => Object.entries(m.apps).map(([app, a]) => { if (!a.paused && !a.idle) a.turns += 9; if (a.late) { a.late -= 1; a.turns += 1; } return { app, pid: a.pid, started: a.started ?? '1.0', turns: a.turns, traced: !!a.traced, stopped: !!a.paused && !a.kernel, mark: !!(a.mark || (a.paused && a.kernel)) }; });
  const deps = {
    short: async () => m.short,
    look: async (s) => { m.looks += 1; m.at?.(m.looks); if (m.fails === m.looks) throw new Error('too busy'); return { apps: s ? [read(), read()] : [], boxes: [...m.boxes] }; },
    carryOn: (pid) => { m.woken.push(pid); for (const a of Object.values(m.apps)) if (a.pid === pid && !a.stuck) a.paused = false; },
    memoryBox: async () => m.memoryBox,
    unmark: async () => { m.spent += m.slow; if (m.unmarks) for (const a of Object.values(m.apps)) a.mark = false; return m.unmarks; },
    letGo: async () => { m.letting += 1; return m.held; },
    clock: () => m.spent,
    pause: async (ms) => { m.waited = (m.waited ?? 0) + ms; m.spent += ms; },
    close: async (id) => { m.closing += 1; m.spent += m.slow; if (m.close && !m.close.no && !m.refuses?.()) m.boxes = m.boxes.filter((b) => b !== id); return m.close; },
  };
  m.deps = deps;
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

const OPTED = { kvm: 'fictional', mac: { memory_dialog_close_via_kvm: true } };
// Nothing here may use Accessibility, and the KVM's press does what `press` says.
function kvmMac(press = (m) => { m.boxes = []; return {}; }, more = {}) {
  const m = mac({ short: false, boxes: [7], memoryBox: true, close: null, ...more });
  m.apps = { Orca: { pid: 3, turns: 5 }, Messages: { pid: 1, turns: 5 } };
  m.asked = [];
  m.deps.closeWithKvm = async (...a) => { m.asked.push(a); return press(m); };
  m.saved = () => JSON.parse(fs.readFileSync(path.join(m.state, 'memory.json'), 'utf8'));
  return m;
}

test('the KVM closes the memory box only on a Mac whose setting is exactly true, that has a KVM, and where Accessibility is missing', async () => {
  for (const value of [undefined, false, 'true', 1, {}]) {
    const m = kvmMac();
    await m.look(0, { kvm: 'fictional', mac: { memory_dialog_close_via_kvm: value } });
    assert.deepEqual([m.asked, m.boxes], [[], [7]]);
    assert.match(m.sent[0], /Accessibility/);
  }
  const on = kvmMac();
  await on.look(0, OPTED);
  assert.deepEqual([on.asked, on.boxes], [[['fictional', 7]], []]);
  assert.match(on.sent[0], /Housesitter closed it\. It used the KVM's mouse\. Orca and Messages still ran after it\.\n/);
  const none = kvmMac();
  await none.look(0, { ...OPTED, kvm: null });
  assert.deepEqual(none.asked, []);
  assert.match(none.saved().boxes[0].why, /no KVM in the config/);
  for (const close of [{}, { lost: true }, { no: 'it has no close button' }]) {
    const m = kvmMac(undefined, { close });
    await m.look(0, OPTED);
    assert.deepEqual(m.asked, [], 'whatever Accessibility answered, it was there');
  }
  const other = kvmMac(undefined, { memoryBox: false });
  for (const min of [0, 5]) await other.look(min, OPTED);
  assert.deepEqual(other.asked, [], "a person's Force Quit window");
});

test('a press through the KVM counts only once the box is gone; a refusal and a doubtful press are written down and not repeated at once', async () => {
  const stays = kvmMac(() => ({}));
  await stays.look(0, OPTED);
  assert.match(stays.sent[0], /left it open: its close button was pressed, but it was not seen to go/);
  assert.equal(stays.saved().closed, undefined);
  for (const said of [{ no: 'a window of Orca covers its close button; no KVM input was sent' }, { why: "the KVM's mouse button may still be down" }]) {
    const m = kvmMac(() => said, { unmarks: true });
    await m.look(0, OPTED); await m.look(1, OPTED);
    assert.equal(m.asked.length, 1);
    assert.ok(m.saved().boxes[0].why.startsWith(said.no ?? said.why));
    assert.ok(m.sent[0].includes(said.no ?? said.why));
  }
  const twice = kvmMac((m) => (m.asked.length > 1 ? { no: 'it moved; no KVM input was sent' } : {}), { unmarks: true });
  await twice.look(0, OPTED);
  assert.match(twice.saved().boxes[0].why, /^its close button was pressed.*not pressed again: it moved/);
  const doubtful = kvmMac((m) => { m.boxes = []; return { why: 'the program gave no answer' }; });
  await doubtful.look(0, OPTED);
  assert.match(doubtful.sent[0], /It is gone, and Housesitter may have closed it: the program gave no answer\./);
  const unseen = kvmMac((m) => { m.boxes = []; m.fails = m.looks + 1; return {}; });
  await unseen.look(0, OPTED);
  assert.equal(unseen.saved().closed, undefined, 'the look after the press failed');
  const byHand = kvmMac((m) => { m.boxes = []; return { no: 'it is no longer among the windows; no KVM input was sent' }; });
  await byHand.look(0, OPTED);
  assert.deepEqual([byHand.sent, byHand.saved().closed], [[], undefined], 'somebody else closed it');
});

test('after an Accessibility press whose answer was lost, the KVM does not press, and the box is not called closed for certain', async () => {
  const answers = (...list) => { const m = kvmMac(undefined, { unmarks: true }); m.deps.close = async () => { m.closing += 1; return list.shift()(m); }; return m; };
  const m = answers(() => ({ lost: true }), () => null);
  await m.look(0, OPTED);
  assert.deepEqual([m.closing, m.asked], [2, []]);
  assert.match(m.saved().boxes[0].why, /^its close button may have been pressed, .*not pressed again: whether that press arrived is not known, so the KVM was not used/);
  const gone = answers(() => ({ lost: true }), (x) => { x.boxes = []; return { no: 'it is not there' }; });
  await gone.look(0, OPTED);
  assert.match(gone.sent[0], /It is gone, and Housesitter may have closed it: the script that presses its close button gave no answer\./);
});

test('an app that ended after a press through the KVM is told of, whether the box went or not, and nothing says that no app was quit', async () => {
  for (const gone of [true, false]) {
    const m = kvmMac((x) => { if (gone) x.boxes = []; delete x.apps.Orca; x.apps.Messages = { pid: 9, started: '2.0', turns: 1 }; return {}; }, { unmarks: true });
    await m.look(0, OPTED);
    assert.deepEqual([m.saved().closed, m.saved().kvm.ended, m.asked.length], [undefined, ['Orca', 'Messages'], 1]);
    assert.match(m.sent[0], gone ? /Orca and Messages ended after Housesitter began to press .* That box is gone\./ : /Orca and Messages ended after Housesitter began to press .* That box is still open, and/);
    assert.doesNotMatch(m.sent[0], /quit no app|Housesitter closed it/);
    assert.match(m.sent[0], /it is not known whether they ended before that press reached this Mac\./, 'they may have ended during the attempt, before the press');
    assert.match(await m.page(0), /Orca and Messages ended after Housesitter began to press .*its agent has been asked/);
    assert.doesNotMatch(await m.page(0), /no app was quit/);
    if (gone) continue;
    await m.look(6, OPTED);
    assert.equal(m.asked.length, 1, 'that box is not pressed through the KVM again');
    assert.match(m.saved().boxes[0].why, /^Orca and Messages ended after the last press/);
  }
});

test('an app that ends a moment after the press is noticed too', async () => {
  const m = kvmMac((x) => { x.boxes = []; const pause = x.deps.pause; x.deps.pause = async (ms) => { delete x.apps.Orca; return pause(ms); }; return {}; });
  await m.look(0, OPTED);
  assert.match(m.sent[0], /Orca ended after/);
});

test('after a press through the KVM, "no app was quit" is said of nothing but the apps that were read', async () => {
  const m = kvmMac();
  await m.look(0, OPTED);
  assert.ok(m.saved().closed);
  assert.doesNotMatch(m.sent[0], /quit no app/);
  assert.match(await m.page(0), /ran out of memory at .*; Orca and Messages still ran after it/);
  const none = kvmMac(); none.apps = {};
  await none.look(0, OPTED);
  assert.match(await none.page(0), /None of Orca, .* ran before it/);
  const unread = kvmMac();
  unread.fails = 2;
  await unread.look(0, OPTED);
  assert.deepEqual([unread.asked, unread.boxes], [[], [7]], 'without a reading of the apps before it, no press');
});

test('a press whose outcome could not be read is judged at the next look, and until then the page says so', async () => {
  for (const ends of [true, false]) {
    const m = kvmMac((x) => { x.boxes = []; x.fails = x.looks + 1; if (ends) delete x.apps.Orca; return {}; });
    await m.look(0, OPTED);
    m.fails = null;
    assert.match(await m.page(0), /whether the apps still run is not known yet/);
    assert.doesNotMatch(m.sent.join(), /quit no app/);
    await m.look(1, OPTED);
    assert.deepEqual(m.saved().kvm.ended, ends ? ['Orca'] : []);
    assert.doesNotMatch(await m.page(1), /not known yet|no app was quit/);
    if (ends) assert.match(await m.page(1), /Orca ended after/);
  }
  const unread = kvmMac((x) => { x.fails = x.looks + 1; return {}; }, { unmarks: true });
  await unread.look(0, OPTED);
  assert.equal(unread.asked.length, 1, 'no second press before the first is judged');
  const twice = kvmMac((x) => { if (x.asked.length === 1) return {}; x.boxes = []; delete x.apps.Orca; return { no: 'it is no longer among the windows' }; }, { unmarks: true });
  await twice.look(0, OPTED);
  assert.match(twice.sent[0], /Orca ended after/, 'the first press closed it late');
});

// The same Mac as a job that is started again finds it.
const again = (m) => { const n = kvmMac(); fs.cpSync(m.state, n.state, { recursive: true }); return Object.assign(n, { apps: m.apps, boxes: m.boxes, held: m.held, sent: m.sent, asked: m.asked }); };
const STILL_CAN = 'the press has not reached this Mac, and still can';

test('the outcome of a press that can still land is not final: what a late one ended or closed is told once, also after a restart', async () => {
  for (const restarted of [false, true]) for (const gone of [false, true]) for (const ends of [false, true]) {
    let m = kvmMac(() => ({ why: STILL_CAN }), { unmarks: true });
    await m.look(0, OPTED);
    m.held = STILL_CAN;
    await m.look(1, OPTED);
    await m.look(6, OPTED);
    assert.equal(m.asked.length, 1, 'no other press while it can land');
    assert.deepEqual(m.saved().kvm.ended, []);
    assert.match(await m.page(6), /whether the apps still run is not known yet/);
    if (restarted) m = again(m);
    m.held = null;
    if (gone) m.boxes = [];
    // It lands as the look lets go of it, and the app ends a moment later.
    if (ends) { const { pause } = m.deps; m.deps.pause = async (ms) => { delete m.apps.Orca; return pause(ms); }; }
    const before = m.sent.length;
    for (const min of [7, 8]) await m.look(min, OPTED);
    const page = await m.page(8);
    assert.equal(page.match(/Orca ended after/g)?.length ?? 0, ends ? 1 : 0);
    assert.doesNotMatch(page, /not known yet|no app was quit/);
    if (gone && !ends) assert.match(page, /Orca and Messages still ran after it/);
    await m.look(12, OPTED); // messages are at least five minutes apart
    const said = m.sent.slice(before).join('\n');
    assert.equal(said.match(/Orca ended after/g)?.length ?? 0, ends ? 1 : 0);
    assert.equal(said.match(/It is gone, and Housesitter may have closed it/g)?.length ?? 0, gone && !ends ? 1 : 0);
    assert.equal(m.asked.length, gone || ends ? 1 : 2, 'pressed again only once the first is over and did no harm');
  }
});

test('what happens while macOS shows that the press has not arrived is not put down to it', async () => {
  for (const what of ['app', 'box']) {
    const m = kvmMac(() => ({ why: STILL_CAN }), { unmarks: true });
    await m.look(0, OPTED);
    m.held = STILL_CAN;
    await m.look(1, OPTED);
    if (what === 'app') delete m.apps.Orca; else m.boxes = [];
    for (const min of [3, 4]) await m.look(min, OPTED);
    assert.doesNotMatch(await m.page(4), /ended after|still ran/);
    m.held = null; // it lands, and does no harm
    for (const min of [5, 12]) await m.look(min, OPTED);
    assert.doesNotMatch(m.sent.join() + await m.page(12), /ended after|may have closed it|still ran/);
    assert.equal(m.asked.length > 1, what === 'app', 'an open box is not barred');
  }
});

test('a press that may or may not have arrived: the message says so, never both that an app ran and that it ended, and only for ten minutes', async () => {
  const LOST = 'letting go failed: timeout';
  const m = kvmMac(() => ({ why: LOST }));
  await m.look(0, OPTED);
  m.held = LOST;
  m.boxes = [];
  await m.look(1, OPTED);
  assert.match(m.saved().events.find((e) => e.key === 'closed').line, /may have closed it/);
  assert.doesNotMatch(await m.page(1), /still ran/);
  delete m.apps.Orca;
  for (const min of [2, 8]) await m.look(min, OPTED);
  const said = m.sent.slice(1).join();
  assert.match(said, /Orca ended after .* it is not known whether that press reached this Mac\./);
  assert.doesNotMatch(said, /still ran|may have closed it/);
  assert.match(await m.page(8), /Orca ended after .*it is not known whether that press reached this Mac/);
  m.held = null;
  await m.look(9, OPTED);
  assert.match(await m.page(9), /Orca ended after .*it is not known whether it ended before that press reached this Mac/, 'macOS has counted it, but maybe only after Orca ended');

  const away = kvmMac(() => ({ why: LOST }));
  await away.look(0, OPTED);
  away.held = LOST;
  for (const min of [1, 11]) await away.look(min, OPTED);
  away.apps.Orca = { pid: 30, started: '2.0', turns: 5 };
  await away.look(24 * 60, OPTED);
  assert.equal(away.asked.length, 1, 'no other press before the button is let go');
  away.held = null;
  away.deps.closeWithKvm = async () => ({ no: 'not now' });
  await away.look(24 * 60 + 1, OPTED);
  assert.deepEqual(away.saved().kvm.ended, []);
  assert.doesNotMatch(away.sent.join(), /ended after/);
});

test('an app that ended around the time a late press landed is named with that doubt, whichever look missed it', async () => {
  for (const when of ['before', 'unread', 'between']) {
    const m = kvmMac(() => ({ why: STILL_CAN }), { unmarks: true });
    await m.look(0, OPTED);
    m.held = STILL_CAN;
    await m.look(1, OPTED);
    if (when !== 'between') delete m.apps.Orca;
    const { look: read } = m.deps;
    if (when === 'unread') m.deps.look = async (s) => { if (s === 1) throw new Error('too busy'); return read(s); };
    await m.look(2, OPTED);
    m.deps.look = read;
    delete m.apps.Orca;
    m.held = null;
    for (const min of [3, 8]) await m.look(min, OPTED);
    for (const text of [m.sent.join(), await m.page(8)]) {
      assert.match(text, /Orca ended after/);
      assert.match(text, /it is not known whether it ended before that press reached this Mac/i);
    }
  }
});

test('what a press did is said to be unknown when it was read too late, and that box is not pressed again', async () => {
  const m = kvmMac((x) => { x.fails = x.looks + 1; return {}; }, { unmarks: true });
  await m.look(0, OPTED);
  m.fails = null;
  delete m.apps.Orca;
  for (const min of [12, 18]) await m.look(min, OPTED);
  assert.equal(m.asked.length, 1);
  const said = m.sent.join();
  assert.match(said, /what that did could not be read in time\. Orca has ended since, which can have another cause\. That box is still open/);
  assert.doesNotMatch(said, /Orca ended after/);
  assert.match(await m.page(18), /what that did could not be read in time/);

  for (const counted of [true, false]) { // it was read before it landed, but not since; or the Mac slept before macOS could count it
    const late = kvmMac(() => ({ why: STILL_CAN }), { unmarks: true });
    await late.look(0, OPTED);
    late.held = STILL_CAN;
    await late.look(1, OPTED);
    late.held = null;
    delete late.apps.Orca;
    const { look: read } = late.deps;
    late.deps.look = async (s) => { if (s === 1) throw new Error('too busy'); return read(s); };
    if (counted) await late.look(2, OPTED);
    late.deps.look = read;
    for (const min of [12, 18]) await late.look(min, OPTED);
    assert.equal(late.asked.length, 1);
    assert.match(late.sent.join(), counted ? /Housesitter pressed .*could not be read in time\. Orca has ended since/ : /Housesitter may have pressed .*could not be read in time\. Orca has ended since/);
  }
});

test('the watcher of a job that is listed as off looks at nothing but a press that is not over', async () => {
  const looks = async (listed, press) => {
    const m = kvmMac(() => ({ why: STILL_CAN })), did = { short: 0, table: 0, processes: 0 };
    if (press) await m.look(0, OPTED);
    m.letting = m.closing = 0;
    const { short } = m.deps;
    Object.assign(m.deps, {
      short: () => { did.short += 1; return short(); },
      table: async () => { did.table += 1; return { used: 1, limit: 10 }; },
      processes: async () => { did.processes += 1; return [{ pid: 42, name: 'fseventsd', gb: 0.3 }]; },
    });
    await watchThisMac(m.state, { config: () => ({ launchd_disabled: listed ? [WATCH] : [], macs: {} }), deps: m.deps, tell: () => {}, turns: 1, sleep: async () => {} });
    return [did.short, did.table, did.processes, m.letting, m.closing];
  };
  assert.deepEqual(await looks(true, true), [0, 0, 0, 1, 0]);
  assert.deepEqual(await looks(true, false), [0, 0, 0, 0, 0]);
  assert.deepEqual(await looks(false, false), [1, 1, 1, 1, 1]);
});

test('a look that fails as a late press lands leaves its outcome open', async () => {
  const m = kvmMac(() => ({ why: STILL_CAN }), { unmarks: true });
  await m.look(0, OPTED);
  delete m.apps.Orca;
  const { look: read } = m.deps;
  m.deps.look = async (s) => { if (s === 1) throw new Error('too busy'); return read(s); };
  await m.look(6, OPTED);
  assert.deepEqual([m.saved().kvm.ended, m.asked.length], [[], 1]);
  m.deps.look = read;
  await m.look(7, OPTED);
  assert.deepEqual(m.saved().kvm.ended, ['Orca']);
});

test('after a press through the KVM, a box that Accessibility closes later is not said to have cost no app', async () => {
  const m = kvmMac(() => ({}), { unmarks: true });
  await m.look(0, OPTED);
  m.close = {};
  await m.look(6, OPTED);
  assert.deepEqual([m.boxes, m.saved().closedWith], [[], null]);
  assert.match(await m.page(6), /ran out of memory at .*; macOS's box about it is gone/);
  assert.doesNotMatch(await m.page(6) + m.sent.join(), /no app was quit|quit no app/);
});

test('a job that is switched off sees an earlier press through, and otherwise does nothing', async () => {
  const m = kvmMac(() => ({ why: STILL_CAN })), off = () => lookAtBoxes({ state: m.state, deps: m.deps, now: T0 + MIN, kvm: 'fictional', mac: OPTED.mac, off: true });
  assert.deepEqual([await off(), m.letting, m.looks, fs.existsSync(path.join(m.state, 'memory.json'))], [{ tell: false }, 0, 0, false]);
  await m.look(0, OPTED);
  m.held = STILL_CAN;
  await off();
  assert.ok(m.saved().held);
  m.held = null;
  delete m.apps.Orca;
  await off();
  assert.deepEqual([m.saved().held, m.saved().kvm.ended, m.letting, m.asked.length, m.closing], [undefined, ['Orca'], 3, 1, 1]);
  await off();
  assert.equal(m.letting, 3, 'it is over');

  const long = kvmMac(() => ({ why: STILL_CAN })), at = (min) => lookAtBoxes({ state: long.state, deps: long.deps, now: T0 + min * MIN, kvm: 'fictional', off: true });
  await long.look(0, OPTED);
  long.held = 'letting go failed: timeout';
  for (let min = 1; min <= 121; min += 30) await at(min);
  assert.match(await long.page(121), /mouse button may be down, or go down late: letting go failed/, 'the page says it for as long as it is so');
  long.held = null;
  await at(122);
  assert.equal(await long.page(122), '');
});

test('a job started again during an attempt waits its five minutes, and still judges the press', async () => {
  const m = kvmMac();
  let end, started;
  const going = new Promise((r) => { started = r; });
  m.deps.closeWithKvm = (...a) => { m.asked.push(a); started(); return new Promise((r) => { end = r; }); };
  const first = m.look(0, OPTED);
  await going;
  const again = kvmMac();
  fs.copyFileSync(path.join(m.state, 'memory.json'), path.join(again.state, 'memory.json')); // as the new job finds it
  delete again.apps.Orca;
  await again.look(4, OPTED);
  assert.deepEqual(again.asked, []);
  assert.match(again.sent[0], /Orca ended after Housesitter began to press/);
  const quiet = kvmMac();
  fs.copyFileSync(path.join(m.state, 'memory.json'), path.join(quiet.state, 'memory.json'));
  quiet.held = STILL_CAN; // the last attempt had pressed
  await quiet.look(1, OPTED);
  assert.ok(quiet.saved().kvm.late, 'too early to judge');
  quiet.held = null;
  await quiet.look(6, OPTED);
  assert.equal(quiet.asked.length, 1);
  for (const pressed of [true, false]) {
    const open = kvmMac(() => ({ no: 'a window covers it' }));
    fs.copyFileSync(path.join(m.state, 'memory.json'), path.join(open.state, 'memory.json'));
    open.held = pressed ? STILL_CAN : null;
    for (const min of [1, 4]) await open.look(min, OPTED);
    assert.deepEqual([open.asked, open.sent.join().match(/left it open/)], [[], null], 'no reason is known yet');
    if (pressed) await open.look(6, OPTED); // a new try is refused, which is a reason
    open.held = null;
    for (const min of [7, 12]) await open.look(min, OPTED);
    assert.equal(open.sent.join().match(pressed ? /left it open: the last press through the KVM is not over/g : /left it open: a window covers it/g)?.length, 1);
    assert.doesNotMatch(open.sent.join(), /undefined/);
  }
  end({ no: 'over' });
  await first;
  assert.equal(m.saved().kvm, undefined, 'nothing was pressed');
});

test('while a press through the KVM is not over, every look lets go first: with the box gone, the setting off, and after a restart', async () => {
  const m = kvmMac();
  Object.assign(m, { boxes: [], held: 'letting go failed: timeout' });
  for (const min of [0, 1]) await m.look(min, { kvm: 'fictional', mac: {} });
  assert.deepEqual([m.letting, m.asked, m.sent.length], [2, [], 1]);
  assert.match(m.sent[0], /mouse button of this Mac's KVM may be down, or go down late: letting go failed: timeout\..*more than 10 minutes after it was sent is no longer watched for/);
  assert.match(await m.page(1), /mouse button may be down, or go down late.*its agent has been asked/);
  await m.look(2 * 24 * 60, { kvm: 'fictional', mac: {} });
  assert.equal(m.sent.length, 1, 'told once');
  m.held = null;
  await m.look(2 * 24 * 60 + 1, { kvm: 'fictional', mac: {} });
  assert.deepEqual([m.saved().held, await m.page(2 * 24 * 60 + 1)], [undefined, '']);
  const order = kvmMac(), did = [];
  order.deps.letGo = async (kvm) => { did.push(`let go ${kvm}`); return null; };
  order.deps.closeWithKvm = async () => { did.push('press'); return {}; };
  await order.look(0, OPTED);
  assert.deepEqual(did, ['let go fictional', 'press']);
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

test('the minute watcher reports a large fseventsd without a memory box or a filling table', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-system-memory-')), sent = [];
  let reads = 0;
  const deps = {
    clock: () => 0, short: async () => false, look: async () => ({ apps: [], boxes: [] }), letGo: async () => null,
    table: async () => ({ used: 70, limit: 1000 }),
    processes: async () => { reads += 1; return [{ pid: 42, name: 'fseventsd', gb: 8.2, compressedGb: 6.3 }]; },
    carryOn: () => assert.fail('reporting must not signal a process'),
    close: () => assert.fail('reporting must not close a window'),
  };
  await watchThisMac(state, { deps, config: () => ({ macs: {} }), turns: 1, sleep: async () => {}, tell: (r) => sent.push(r) });
  assert.equal(reads, 1, 'one per-program reading per minute, even with normal memory pressure');
  const page = (await memoryProblems(state, Date.now(), () => assert.fail('use the saved sample'))).join('; ');
  assert.match(page, /fseventsd.*8\.2 GB.*6\.3 GB of it compressed/);
  assert.match(page, /earlier size and onset unknown/i);
  assert.equal(sent.length, 1);
  let notice;
  await tellAgent({ state, name: 'Studio', users: async () => [], tell: async (text) => { notice = text; return { ok: true }; } });
  assert.match(notice, /fseventsd.*8\.2 GB.*6\.3 GB of it compressed/);
  assert.match(notice, /cause of swap growth are unknown/);
  assert.doesNotMatch(notice, /14\.5 GB|fseventsd caused|restart fseventsd|memory box/);
});

test('system-memory top readings count compressed memory as part of the total and retain existing program totals', () => {
  const top = 'PID MEM CMPRS COMMAND\n42 8.2G+ 6.3G- fseventsd\n43 3G 0B Google Chrome He\n44 1536M 1G copilot\n45 512M 0 copilot\n46 2801K N/A login';
  assert.deepEqual(memoryProcesses(top).slice(0, 2), [
    { pid: 42, name: 'fseventsd', gb: 8.2, compressedGb: 6.3 },
    { pid: 43, name: 'Google Chrome He', gb: 3, compressedGb: 0 },
  ]);
  assert.deepEqual(memoryUsers(top), [{ name: 'fseventsd', gb: 8.2 }, { name: 'Google Chrome He', gb: 3 }, { name: 'copilot', gb: 2 }]);
  for (const cmprs of ['N/A', '-', '9G', 'NaNG']) {
    assert.deepEqual(memoryProcesses(`PID MEM CMPRS COMMAND\n42 8.2G ${cmprs} fseventsd`), [{ pid: 42, name: 'fseventsd', gb: 8.2 }]);
  }
});

function systemMemory() {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-system-samples-')), sent = [], logs = [];
  let processes = [{ pid: 42, name: 'fseventsd', gb: 8.2, compressedGb: 6.3 }];
  const users = async () => [{ name: 'fseventsd', gb: 8.2 }];
  return {
    state, sent, logs,
    async sample(min, next = processes) {
      processes = next;
      return lookAtProcesses({ state, now: T0 + min * MIN, log: (line) => logs.push(line), deps: { clock: () => 0, processes: async () => { if (next instanceof Error) throw next; return next; } } });
    },
    page: async (min) => (await memoryProblems(state, T0 + min * MIN, () => assert.fail('the report must use its recorded sample'))).join('; '),
    tell: (min, ok = true) => tellAgent({ state, now: T0 + min * MIN, name: 'Studio', users, tell: async (text) => { sent.push(text); return { ok }; } }),
  };
}

test('system-memory duration is only the span of samples, including across a watcher restart', async () => {
  const f = systemMemory();
  await f.sample(0); await f.tell(0);
  assert.match(f.sent[0], /at 2026-12-27 17:00 UTC\. First recorded sample; earlier size and onset unknown/);
  await f.sample(1); await f.tell(1);
  await f.sample(2);
  const page = await f.page(2);
  assert.match(page, /at 2026-12-27 17:02 UTC.*3 samples at or above 1\.0 GB since 17:00 UTC/);
  assert.match(page, /agent has been asked/);
  assert.equal(f.sent.length, 1, 'a fresh load of persisted history does not notify again within the hour');
  await f.sample(6);
  assert.match(await f.page(6), /17:06 UTC.*First recorded sample/);
  assert.doesNotMatch(await f.page(6), /17:00 UTC|3 samples/);
});

test('system-memory sample times retain the date when a span crosses midnight', async () => {
  const f = systemMemory();
  await f.sample(419); await f.sample(420);
  assert.match(await f.page(420), /at 2026-12-28 00:00 UTC.*2 samples at or above 1\.0 GB since 2026-12-27 23:59 UTC/);
});

test('missing, invalid, absent, smaller and changed-PID system samples cannot extend a duration', async () => {
  for (const next of [
    new Error('fictional timeout'), [], [{ pid: 42, name: 'fseventsd', gb: NaN }],
    [{ pid: 7, name: 'normal-program', gb: 12 }],
    [{ pid: 42, name: 'fseventsd', gb: 0.3 }],
    [{ pid: 43, name: 'fseventsd', gb: 8.2 }],
  ]) {
    const f = systemMemory();
    await f.sample(0);
    await f.sample(1, next);
    if (next instanceof Error || !next.length || Number.isNaN(next[0]?.gb)) {
      assert.match(await f.page(1), /could not be read.*17:01:00Z.*last reading/);
      assert.match(f.logs.at(-1), /could not read per-program memory/);
    }
    await f.sample(2, [{ pid: 42, name: 'fseventsd', gb: 8.3 }]);
    assert.match(await f.page(2), /17:02 UTC.*First recorded sample/);
    assert.doesNotMatch(await f.page(2), /samples.*since 17:00 UTC/);
  }
});

test('normal system programs and unrelated large apps cause no independent memory notice', async () => {
  const f = systemMemory();
  for (let min = 0; min < 3; min += 1) {
    assert.deepEqual(await f.sample(min, [{ pid: 42, name: 'fseventsd', gb: 0.3 }, { pid: 7, name: 'copilot', gb: 24 }]), { tell: false });
    await f.tell(min);
    assert.equal(await f.page(min), '');
  }
  assert.deepEqual(f.sent, []);
});

test('system-memory delivery retries a refused message and refreshes its sampled facts after an hour', async () => {
  const f = systemMemory();
  await f.sample(0); await f.tell(0, false); await f.tell(5);
  assert.equal(f.sent.length, 2);
  for (let min = 1; min <= 65; min += 1) await f.sample(min);
  await f.tell(65);
  assert.equal(f.sent.length, 3);
  assert.match(f.sent.at(-1), /at 2026-12-27 18:05 UTC.*66 samples at or above 1\.0 GB since 17:00 UTC/);
});

test('unaccepted system-memory evidence survives an unread, smaller or absent later sample', async () => {
  for (const next of [
    new Error('fictional timeout'),
    [{ pid: 42, name: 'fseventsd', gb: 0.3 }],
    [{ pid: 7, name: 'other-program', gb: 3 }],
  ]) {
    const f = systemMemory();
    await f.sample(0); await f.tell(0, false);
    await f.sample(1, next); await f.tell(5);
    assert.equal(f.sent.length, 2, 'the undelivered, dated observation is still owed');
    assert.match(f.sent[1], /held 8\.2 GB.*at 2026-12-27 17:00 UTC/);
    assert.doesNotMatch(f.sent[1], /samples.*since|17:01 UTC/);
    await f.tell(6);
    assert.equal(f.sent.length, 2, 'accepted historical evidence is not sent twice');
  }
});

test('the saved check-in and notice agree on synthetic system samples and stay silent for a normal control', async () => {
  for (const mode of ['system', 'system-history', 'system-normal']) {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-system-report-'));
    const { record, notice } = await memoryReport(state, mode, T0);
    if (mode === 'system-normal') {
      assert.deepEqual(record.problems, []);
      assert.equal(notice, undefined);
    } else {
      const line = record.problems.find((p) => p.startsWith('fseventsd'));
      assert.ok(notice.includes(line), 'one shared statement for the check-in and agent');
      assert.match(line, /8\.2 GB \(6\.3 GB of it compressed\)/);
      assert.match(notice, /Restart safety is untested; this report takes no action/);
      if (mode === 'system-history') assert.match(line, /at 2026-12-27 17:00 UTC.*3 samples at or above 1\.0 GB since 16:58 UTC/);
      assert.doesNotMatch(notice, /abnormal|leak|14\.5 GB|memory box/);
    }
  }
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
  for (const [answer, said] of [[null, []], ['letting go failed: timeout', [/letting go failed: timeout\..*one click through the KVM lets go/]]]) {
    const lines = [];
    fs.writeFileSync(file(WATCH), '');
    await stopWatching({ keepers: [], home, uninstall: async () => ({ ok: true }), letGo: async () => answer, say: (l) => lines.push(l) });
    assert.equal(lines.length, said.length);
    said.forEach((re, i) => assert.match(lines[i], re));
  }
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
    const [memory, ...more] = (await deps.look(0)).boxes;
    assert.deepEqual(more, []);
    // The KVM's part, played by this Mac: its picture, and a pointer and a button that act at macOS's lowest level.
    const input = [], hand = async (...args) => { execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `ObjC.import("CoreGraphics"); function run([x, y, type]) { $.CGEventPost(0, $.CGEventCreateMouseEvent($(), Number(type), $.CGPointMake(Number(x), Number(y)), 0)); }`, ...args.map(String)]); };
    let aim, shift = 0;
    const kvm = {
      screenshot: async () => { const file = path.join(dir, 'kvm.jpg'); execFileSync('/usr/sbin/screencapture', ['-x', '-C', '-t', 'jpg', file]); const image = fs.readFileSync(file), size = imageSize(image); return { image, ...size, real: size, live: true }; },
      move: async ({ x, y }) => { aim = [x + shift, y]; input.push('move'); await hand(...aim, 5); },
      mouse: async () => ({ online: true, busy: false }),
      button: async ({ down }) => { input.push(down ? 'down' : 'up'); await hand(...aim, down ? 1 : 2); },
    };
    let onFile = null;
    const record = { read: () => onFile, write: (x) => { onFile = x; return x; }, clear: () => { onFile = null; } };
    const press = async (id) => { input.length = 0; const r = await pressClose({ id, state: readState, kvm, read: readPicture, held: record, allowed: () => true, watched: () => true }); t.diagnostic(`through the stand-in KVM: ${JSON.stringify(r)} ${input}`); return r; };
    const real = JSON.parse(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `${SCREEN}function run([id]) { const w = [...pids.loginwindow].flatMap((p) => windows(p)).find((x) => idOf(x) === Number(id)), b = get(w, "AXCloseButton"); return JSON.stringify([ObjC.unwrap(ObjC.castRefToObject($.CFCopyDescription(get(b, "AXPosition")))), ObjC.unwrap(ObjC.castRefToObject($.CFCopyDescription(get(b, "AXSize"))))]); }`, String(memory)], { encoding: 'utf8' })).join(' ');
    const n = (k) => Number(new RegExp(`\\b${k}:([\\d.]+)`).exec(real)?.[1]), s = await readState(memory), at = target(s.windows.find((w) => w.id === memory));
    t.diagnostic(`macOS has the close button at ${real}, and the KVM would press ${JSON.stringify(at)}`);
    assert.ok(Math.abs(n('x') + n('w') / 2 - at.x) <= 2 && Math.abs(n('y') + n('h') / 2 - at.y) <= 2, 'the aim is the middle of the close button');
    shift = 40;
    assert.match((await press(memory)).no, /pointer was sent to .* pressed nothing/);
    assert.deepEqual([input, (await deps.look(0)).boxes], [['move'], [memory]]);
    shift = 0;
    await hand(at.x, at.y, 5); // where an earlier press would have left it
    assert.deepEqual(await press(memory), {});
    assert.equal(onFile, null, 'macOS counted the press, and says that the button is up');
    await wait(2000);
    assert.deepEqual([input, (await deps.look(0)).boxes], [['move', 'move', 'down', 'up'], []], 'the KVM closes it');
    await hand(at.x + 600, at.y, 1);
    const down = await readState(0);
    await hand(at.x + 600, at.y, 2);
    const up = await readState(0);
    assert.deepEqual([down.down, up.down, up.downs === down.downs && down.downs > s.downs + 1], [true, false, true]);
    for (const pid of [stopped, held]) process.kill(pid, 0);

    await forceQuit();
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
    assert.match((await press(window)).no, /doesn't show the memory box's words there; no KVM input was sent/);
    assert.deepEqual(input, []);
    assert.deepEqual(await deps.close(window), { no: 'its words are not the ones Housesitter knows' });
    for (const pid of [stopped, held]) process.kill(pid, 0); // both are still there
  } finally {
    debug.stdin.end('detach\nquit\n');
    for (const pid of [stopped, held]) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
});
