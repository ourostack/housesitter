import './setup.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { heldOn, isThisMac, letGo, letGoWithKvm, pressClose } from '../src/memory-box-kvm.mjs';
import { directTransport, transportOf } from '../src/hands.mjs';

// A Mac at 2560x1440 with the memory box open, and the KVM that drives it. `at(step, m)` runs before each reading of the Mac and
// before each thing the KVM does, so a test can change what the next one meets. The pointer goes to a place beside the button first
// ('aside'). `stalled`: the KVM says yes to all input, and none of it reaches the Mac. `late`: what does so later, and when.
function desk({ at = () => {}, scale = 1 } = {}) {
  const m = {
    now: 1000, input: [], readings: 0, aimOff: 0, slow: 0, screens: 1, live: true, words: ['Force Quit Applications', 'Your system has run out of', 'application memory.'], hit: 7,
    points: [2560 / scale, 1440 / scale], pixels: [2560, 1440], picture: { width: 2560, height: 1440 }, real: { width: 2560, height: 1440 }, pointer: [900, 700],
    box: { id: 7, owner: 'loginwindow', layer: 8, alpha: 1, x: 500, y: 200, w: 392, h: 458 },
    over: [{ id: 1, owner: 'Window Server', layer: 2147483630, alpha: 1, x: 510, y: 210, w: 20, h: 20 }, { id: 2, owner: 'Dock', layer: 20, alpha: 1, x: 0, y: 0, w: 2560, h: 1440 }],
    button: [250, 95, 87], around: [255, 255, 255], log: [], mouse: { online: true, busy: false }, down: false, downs: 40, held: null, late: [], stalled: false, allowed: true, watched: true, random: 0.5, ups: [], cleared: [],
  };
  m.windows = () => [...m.over, m.box, { id: 3, owner: 'Finder', layer: 0, alpha: 1, x: 0, y: 0, w: 2560, h: 1440 }].filter(Boolean).map((w) => ({ ...w }));
  const press = ({ down, timeoutMs, until }) => { arrive(); if (down) m.limits = [timeoutMs, until - m.readAt]; else m.ups.push([m.now, timeoutMs]); m.input.push(down ? 'down' : 'up'); at(down ? 'down' : 'up', m); if (!m.stalled) m.left(down); };
  m.left = (down) => { if (down && !m.down) m.downs += 1; m.down = down; };
  const arrive = () => { for (const l of m.late.filter((x) => x.at <= m.now)) { m.late.splice(m.late.indexOf(l), 1); m.left(l.down); } };
  m.logged = [];
  const mac = {
    clock: () => m.now, pause: async (ms) => { m.now += ms; }, log: (action, d) => { m.log.push([action, d.x, d.y]); m.logged.push(d); },
    held: { read: () => m.held, write: (press) => { at('on file', m); if (m.held) return null; m.held = press; return press; }, clear: (press) => { m.cleared.push(press); if (m.held?.at === press.at) m.held = null; } },
    state: async () => {
      m.readings += 1; arrive(); at(`reading ${m.readings}`, m);
      m.readAt = m.now;
      const s = { at: m.now, screens: m.screens, points: [...m.points], pixels: [...m.pixels], pointer: [...m.pointer], down: m.down, downs: m.downs, windows: m.windows(), hit: m.hit };
      m.now += m.slow;
      return s;
    },
    kvm: {
      screenshot: async ({ maxWidth, passive }) => { m.maxWidth = maxWidth; m.passive = passive; at('picture', m); return { image: 'picture', ...m.picture, real: m.real, live: m.live }; },
      move: async ({ x, y, w, h }) => { const step = x === 516 ? 'move' : 'aside'; m.input.push(step); m.space = [w, h]; if (!m.stalled) m.pointer = [x + m.aimOff, y]; at(step, m); },
      mouse: async () => { at('mouse', m); return m.mouse; },
      button: async (o) => press(o),
    },
  };
  m.letGo = () => letGo({ ...mac, patience: 0 });
  m.go = () => pressClose({
    ...mac, id: 7, allowed: () => m.allowed, watched: () => m.watched, random: () => m.random,
    read: async (image, part, points) => {
      m.part = part; at('words', m);
      const cx = scale * (500 + 16), cy = scale * (200 + 16), px = scale * m.pointer[0], py = scale * m.pointer[1];
      const paint = (x, y) => (m.arrow && x >= px && x < px + 12 * scale && y >= py && y < py + 18 * scale ? [0, 0, 0] : (m.square ? Math.max(Math.abs(x - cx), Math.abs(y - cy)) <= 12 * scale : Math.hypot(x - cx, y - cy) <= 7 * scale) ? m.button : m.around);
      return m.words && { words: m.words, colors: points.map(([x, y]) => paint(x, y).map((v) => v / 255)) };
    },
  });
  return m;
}
const NOTHING = /; no KVM input was sent$/, MOVED = /; the KVM was told to move the pointer, and pressed nothing$/;
const BESIDE = ['aside'], ON = ['aside', 'move'], PRESSED = [...ON, 'down', 'up'];
const refused = async (m, why, input = []) => {
  const r = await m.go();
  assert.match(r.no ?? JSON.stringify(r), why);
  assert.match(r.no, input.length ? MOVED : NOTHING);
  assert.deepEqual(m.input, input);
};

test('the box is pressed once on its close button, at any scale, with the pointer moved first and the button let go', async () => {
  for (const scale of [1, 2]) {
    const m = desk({ scale });
    assert.deepEqual(await m.go(), {});
    assert.deepEqual([m.input, m.pointer, m.space, m.maxWidth, m.passive], [PRESSED, [516, 216], m.points, 2560, true]);
    assert.deepEqual(m.limits, [3000, 3000], 'given up after 3 seconds, and not sent once the last reading is 3 seconds old');
    assert.deepEqual(m.part, [500 / m.points[0], 200 / m.points[1], 392 / m.points[0], 458 / m.points[1]], 'the words are read inside the box only');
    assert.deepEqual(m.log, [['move', 646, 216], ['move', 516, 216], ['click', 516, 216], ['let go', undefined, undefined]]);
    assert.deepEqual([m.held, m.down], [null, false]);
  }
});

const cover = { id: 9, owner: 'Orca', layer: 25, alpha: 1, x: 505, y: 205, w: 300, h: 60 };
const CHANGES = [
  ['gone', (m) => { m.box = null; }, /no longer among the windows/],
  ...['x', 'y', 'w', 'h'].map((k) => [`of another ${k}`, (m) => { m.box[k] += 1; }, /moved while/, 'later']),
  ['covered', (m) => { m.over.push(cover); }, /window of Orca covers/],
  ['covered by a small Dock window', (m) => { m.over.push({ ...cover, owner: 'Dock' }); }, /window of Dock covers/],
  ['covered by a Dock window as wide as the screen', (m) => { m.over.push({ ...cover, owner: 'Dock', x: 0, w: 2560 }); }, /window of Dock covers/],
  ['covered by a Dock window as high as the screen', (m) => { m.over.push({ ...cover, owner: 'Dock', y: 0, h: 1440 }); }, /window of Dock covers/],
  ['one of two boxes', (m) => { m.over.push({ ...m.box, id: 8, x: 1500 }); }, /2 boxes open/],
  ['under something the list does not show', (m) => { m.hit = 3; }, /reach another window/],
  ['there while the mouse button is down', (m) => { m.down = true; }, /mouse button is down/],
  ['there while macOS does not say whether the mouse button is down', (m) => { m.down = null; }, /mouse button is down/],
  ['there after the setting was turned off', (m) => { m.allowed = false; }, /was turned off meanwhile/, 'later'],
  ['on a Mac with two screens', (m) => { m.screens = 2; }, /2 screens/],
  ['on a screen with other pixels', (m) => { m.pixels = [1920, 1080]; }, /changed its size/, 'later'],
  ['on a screen that changed its size', (m) => { m.points = [1280, 720]; m.over = []; }, /changed its size/, 'later'],
];
for (const [what, change, why, when] of CHANGES) {
  test(`a box that is ${what} is refused: from the start, after the picture was read, with the pointer beside it, and right before the press`, async () => {
    for (const n of when === 'later' ? [2, 3, 4] : [1, 2, 3, 4]) await refused(desk({ at: (step, m) => { if (step === `reading ${n}`) change(m); } }), why, { 3: BESIDE, 4: ON }[n] ?? []);
  });
}

test('a window that is see-through, elsewhere or behind the box does not hold the press back', async () => {
  const m = desk();
  m.over.push({ ...cover, alpha: 0 }, { ...cover, x: 700 }, { ...m.box, id: 10, layer: 2000, x: 1500 });
  assert.deepEqual(await m.go(), {});
});

test("without the box's words, a round button or live video in the KVM's picture nothing is sent", async () => {
  const cases = [
    [(m) => { m.words = ['Force Quit Applications', 'If an app doesn\'t respond for a while']; }, /doesn't show the memory box's words/],
    [(m) => { m.words = null; }, /doesn't show the memory box's words/],
    [(m) => { m.button = m.around; }, /no round close button/],
    [(m) => { m.around = m.button; }, /no round close button/],
    [(m) => { m.live = false; }, /no live video/],
    [(m) => { m.live = undefined; }, /no live video/],
    [(m) => { m.square = true; }, /no round close button/],
    [(m) => { m.box.h = 120; }, /too small/],
    [(m) => { m.box.w = 120; }, /too small/],
  ];
  for (const [change, why] of cases) { const m = desk(); change(m); await refused(m, why); }
});

test('a picture of another size than the screen is refused, whichever of its two sizes is off', async () => {
  for (const change of [(m) => { m.picture = { width: 1280, height: 720 }; }, (m) => { m.real = { width: 1920, height: 1080 }; }, (m) => { m.real = undefined; }, (m) => { m.picture = { width: 2560, height: 1600 }; }, (m) => { m.picture = { width: 3440, height: 1440 }; }]) {
    const m = desk(); change(m);
    await refused(m, /scale is not certain/);
  }
});

test('an old picture is refused, before the pointer moves and after', async () => {
  await refused(desk({ at: (step, m) => { if (step === 'words') m.now += 181000; } }), /over 3 minutes old/);
  await refused(desk({ at: (step, m) => { if (step === 'move') m.now += 181000; } }), /over 3 minutes old/, ON);
});

test('an old reading of the windows is taken again, and never pressed on', async () => {
  const always = desk({ at: (step, m) => { if (step === 'move') m.slow = 3001; } });
  await refused(always, /over 3 seconds/, ON);
  assert.equal(always.readings, 6);
  const once = desk({ at: (step, m) => { m.slow = step === 'reading 4' ? 3001 : 0; } });
  assert.deepEqual([await once.go(), once.readings, once.input], [{}, 6, PRESSED]);
});

test('the button stays up unless the pointer is on the target on this very Mac; one that arrives late is waited for', async () => {
  const off = desk(); off.aimOff = 3;
  await refused(off, /the pointer was sent to 646,216 and is at 649,216/, BESIDE);
  await refused(desk({ at: (step, m) => { if (step === 'aside') m.pointer = [646, 219]; } }), /sent to 646,216 and is at 646,219/, BESIDE);
  await refused(desk({ at: (step, m) => { if (step === 'move') m.pointer = [519, 216]; } }), /sent to 516,216 and is at 519,216/, ON);
  await refused(desk({ at: (step, m) => { if (step === 'move') m.pointer = [516, 219]; } }), /sent to 516,216 and is at 516,219/, ON);
  const late = desk({ at: (step, m) => { if (step === 'move') m.pointer = [900, 700]; if (step === 'reading 5') m.pointer = [516, 216]; } });
  assert.deepEqual([await late.go(), late.input], [{}, PRESSED]);
  await refused(desk({ at: (step, m) => { if (step === 'mouse') m.mouse = { online: false, busy: false }; if (step === 'reading 5') m.pointer = [900, 700]; } }), /left its close button/, ON);
});

test('a pointer that is on the button already proves nothing: without input of this very try on the Mac there is no press', async () => {
  const stalled = desk();
  Object.assign(stalled, { stalled: true, pointer: [516, 216] });
  for (const input of [BESIDE, [...BESIDE, ...BESIDE]]) await refused(stalled, /input does not reach this Mac as it should.*sent to 646,216 and is at 516,216/, input);
  const there = desk();
  Object.assign(there, { stalled: true, pointer: [646, 216] });
  await refused(there, /sent to 666,216 and is at 646,216/, BESIDE);
  const after = desk({ at: (step, m) => { if (step === 'reading 4') m.stalled = true; } });
  assert.match((await after.go()).why, /has not reached this Mac/);
  assert.equal(after.input.filter((x) => x === 'down').length, 1);
  after.input.length = 0;
  assert.match((await after.go()).no, /earlier press is not over.*only told to let go/);
  assert.deepEqual(after.input, ['up'], 'a press that did not arrive is not followed by more');
});

test('the button is let go also when the press or the first letting go fails, and neither counts as a clean press', async () => {
  let ups = 0;
  const retried = desk({ at: (step) => { if (step === 'up' && ++ups < 3) throw new Error('timeout'); } });
  assert.deepEqual([await retried.go(), retried.input, retried.held, retried.down], [{}, [...PRESSED, 'up', 'up'], null, false]);
  const lost = desk({ at: (step, m) => { if (step === 'down') { m.left(true); throw new Error('timeout'); } } });
  assert.match((await lost.go()).why, /no good answer to the press: timeout$/);
  assert.deepEqual([lost.input, lost.held, lost.down], [PRESSED, null, false], 'macOS saw it, so it cannot come late');
});

test('a KVM that takes a minute to fail at letting go is asked again, before the pointer moves and also with the box gone', async () => {
  for (const gone of [false, true]) {
    let broken = true;
    const m = desk({ at: (step, x) => { if (step === 'up' && broken) { x.now += 60000; throw new Error('timeout'); } } });
    assert.match((await m.go()).why, /button may be down, or go down late: letting go failed: timeout/);
    assert.deepEqual([m.input, m.down, m.held.downs], [[...PRESSED, 'up'], true, 40]);
    m.input.length = 0;
    assert.match((await m.go()).no, /letting go failed: timeout; the KVM was only told to let go of its mouse button$/);
    assert.deepEqual(m.input, ['up'], 'no move while the button may be down');
    broken = false; m.input.length = 0;
    if (gone) { m.box = null; assert.match((await m.go()).no, /no longer among/); } else assert.deepEqual(await m.go(), {});
    assert.deepEqual([m.input, m.down, m.held], [gone ? ['up'] : ['up', ...PRESSED], false, null]);
  }
});

test('a press that arrives long after its time ran out is let go', async () => {
  const late = (ms) => desk({ at: (step, m) => { if (step === 'down') { m.late.push({ at: m.now + ms, down: true }); m.now += 3000; throw new Error('timeout'); } } });
  const soon = late(23000);
  const said = await soon.go();
  assert.deepEqual([soon.downs, soon.down, soon.held], [41, false, null]);
  assert.match(said.why, /no good answer to the press: timeout$/);
  assert.ok(soon.ups.length > 1 && soon.ups.every(([at, limit], i) => limit === 8000 && (i === 0 || at - soon.ups[i - 1][0] >= 5000)), 'each has 8 seconds, with 5 between two');

  const m = late(300000);
  assert.match((await m.go()).why, /no good answer.*may be down, or go down late: the press has not reached this Mac, and still can/);
  assert.ok(m.now < 200000, 'it does not wait for ever');
  assert.deepEqual([m.downs, m.down, m.held.downs], [40, false, 40]);
  m.now = 310000;
  assert.deepEqual([await m.letGo(), m.downs, m.down, m.held], [null, 41, false, null], 'what a later look does');
});

test('a press that never arrives is on file for ten minutes, and no longer than the button is down', async () => {
  const m = desk();
  m.held = { at: 1000, downs: 40 };
  m.now = 600000;
  assert.match(await m.letGo(), /has not reached this Mac/);
  m.now = 601000; m.stalled = true; m.down = true;
  assert.match(await m.letGo(), /macOS says that it is down/);
  m.stalled = false;
  assert.deepEqual([await m.letGo(), m.held, m.down, m.input], [null, null, false, ['up', 'up', 'up']]);
  assert.deepEqual([await m.letGo(), m.input.length], [null, 3], 'nothing on file, nothing to do');
});

test('a press that cannot be put on file is not made', async () => {
  await refused(desk({ at: (step) => { if (step === 'on file') throw new Error('the disk is full'); } }), /disk is full/, ON);
});

test('the setting turned off while the KVM is asked for the state of its mouse still stops the press', async () => {
  await refused(desk({ at: (step, m) => { if (step === 'mouse') m.allowed = false; } }), /was turned off meanwhile/, ON);
});

test('the pointer that an earlier press left on the button does not hide it', async () => {
  const m = desk();
  m.arrow = true;
  assert.deepEqual([await m.go(), await m.go(), m.input.length], [{}, {}, 8]);
});

test('a pointer that hides the button is not read as the button', async () => {
  const m = desk();
  Object.assign(m, { arrow: true, button: m.around, pointer: [510, 207] });
  await refused(m, /no round close button/);
});

test('a KVM whose mouse is offline or busy gets no press, and one that does not report it is written down', async () => {
  for (const [mouse, why] of [[{ online: false, busy: false }, /mouse is offline/], [{ online: true, busy: true }, /mouse is busy/]]) {
    const m = desk(); m.mouse = mouse;
    await refused(m, why, ON);
  }
  const quiet = desk(); quiet.mouse = {};
  assert.deepEqual([await quiet.go(), quiet.logged.at(-2).not_reported_by_kvm], [{}, ['online', 'busy']]);
  const says = desk(); await says.go();
  assert.equal(says.logged.at(-2).not_reported_by_kvm, undefined);
  await refused(desk({ at: (step) => { if (step === 'mouse') throw new Error('HTTP 502'); } }), /HTTP 502/, ON);
});

test('a press that was never sent needs a new reading of the Mac before the next, and is given up after three', async () => {
  const unsent = () => { throw Object.assign(new Error('it was too late to send it'), { unsent: true }); };
  const never = desk({ at: (step) => { if (step === 'down') unsent(); } });
  assert.match((await never.go()).no, /the press was not sent: it was too late to send it; the KVM was told to move the pointer, and pressed nothing$/);
  assert.deepEqual([never.input, never.readings, never.logged.at(-1).sent, never.held], [[...ON, 'down', 'down', 'down'], 6, false, null]);
  let n = 0;
  const moved = desk({ at: (step, m) => { if (step === 'down' && ++n === 1) { m.box.x += 1; unsent(); } } });
  assert.match((await moved.go()).no, /moved while/);
  assert.deepEqual(moved.input, [...ON, 'down']);
});

test('the KVM says for itself whether its mouse and its video work', async () => {
  const says = (hid) => directTransport({ hid: async () => hid }).mouse();
  assert.deepEqual(await says({ online: true, busy: false, mouse: { online: false } }), { online: false, busy: false });
  assert.deepEqual(await says({ online: false, busy: true, mouse: { online: true } }), { online: false, busy: true });
  assert.deepEqual(await says({ online: true, busy: false }), { online: true, busy: false });
  assert.deepEqual(await says({}), { online: undefined, busy: undefined });
});

test('an old sitter is never asked for the kind of picture that can move the pointer', async () => {
  const asked = [], says = { '/api/info': {}, '/api/streamer': {} };
  const request = async ({ url }) => { const p = new URL(url).pathname; return p in says ? { status: 200, headers: {}, body: Buffer.from('{"result":{}}') } : { status: 503, headers: {}, body: Buffer.from('') }; };
  const kvm = await transportOf('direct', { name: 'studio', kvm: { endpoints: [{ url: 'https://kvm.test' }] } }, { request, warm: false, password: () => 'x', sitter: { op: async (op) => { asked.push(op); return { ok: false, code: 'action-unavailable', result: `unknown op ${op}` }; } } });
  await assert.rejects(kvm.screenshot({ maxWidth: 2560, passive: true }), /unknown op observe_screen/);
  assert.deepEqual(asked, ['observe_screen']);
});

test('a refusal never says that nothing was sent when something may have been', async () => {
  await refused(desk({ at: (step) => { if (step === 'picture') throw new Error('HTTP 502'); } }), /HTTP 502/);
  const lost = desk({ at: (step) => { if (step === 'move') throw new Error('timeout'); } });
  await refused(lost, /timeout/, ON);
  assert.deepEqual(lost.log, [['move', 646, 216], ['move', 516, 216]], 'the move that failed is in the action log');
});

test('being told to stop while the button is down lets it go first', async () => {
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'], count = () => signals.map((s) => process.listenerCount(s)), held = [], before = count();
  const m = desk({ at: (step) => { if (step === 'down' || step === 'up') held.push(count().map((n, i) => n - before[i])); } });
  assert.deepEqual([await m.go(), held, count()], [{}, [[1, 1, 1], [1, 1, 1]], before]);
});

test('the program itself sends nothing for a Mac whose setting is not exactly true', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-box-')), 'config.json');
  const said = (value) => {
    fs.writeFileSync(file, JSON.stringify({ macs: { studio: { watch: { by: os.hostname() }, memory_dialog_close_via_kvm: value, kvm: { endpoints: [] } } } }));
    return JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../src/memory-box-kvm.mjs', import.meta.url)), 'studio', '7'], { env: { ...process.env, HOUSESITTER_CONFIG: file }, encoding: 'utf8' })).no;
  };
  for (const value of [undefined, false, 'true']) assert.match(said(value), /setting memory_dialog_close_via_kvm is off/);
  assert.match(said(true), /could not be reached/);
});

test("run for another Mac, the program uses no KVM: neither to press nor to let go", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-box-')), 'config.json'), mac = { memory_dialog_close_via_kvm: true, kvm: { endpoints: [] } };
  fs.writeFileSync(file, JSON.stringify({ macs: { studio: { ...mac, watch: { by: os.hostname() } }, laptop: { ...mac, watch: { by: 'another-mac' } } } }));
  for (const args of [['laptop', '7'], ['--let-go', 'laptop']]) assert.match(JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../src/memory-box-kvm.mjs', import.meta.url)), ...args], { env: { ...process.env, HOUSESITTER_CONFIG: file }, encoding: 'utf8' })).no, /laptop is not the Mac this runs on.*no KVM input was sent/);
  const own = (macs) => isThisMac('studio', { macs }, 'Studio.local');
  assert.deepEqual([own({ studio: {} }), own({ studio: { watch: { by: 'other' } } }), own({ studio: {}, desk: { watch: { by: 'studio' } } }), own({ mini: { watch: { by: 'studio' } }, studio: { watch: { by: 'other' } } })], [true, false, false, false]);
});

test('an attempt whose watcher has ended sends nothing more, except to let go', async () => {
  const ends = (when) => desk({ at: (step, m) => { if (step === when) m.watched = false; } }), why = /the watcher that asked for it has ended/;
  for (const [when, input] of [['reading 1', []], ['words', []], ['aside', BESIDE], ['reading 3', BESIDE], ['move', ON], ['mouse', ON]]) {
    const m = ends(when);
    await refused(m, why, input);
    assert.equal(m.held, null, when);
  }
  const pressing = ends('down');
  assert.deepEqual([await pressing.go(), pressing.input, pressing.held, pressing.down], [{}, PRESSED, null, false]);
  const earlier = desk();
  Object.assign(earlier, { watched: false, held: { at: -5000, downs: 39 }, down: true });
  assert.match((await earlier.go()).no, why);
  assert.deepEqual([earlier.input, earlier.down, earlier.held], [['up'], false, null]);
});

test('of two attempts at once, only the one that puts its press on file first presses', async () => {
  const other = { at: 1, downs: 40 }, m = desk({ at: (step, m) => { if (step === 'on file') m.held = other; } });
  await refused(m, /another press may still be on its way/, ON);
  assert.equal(m.held, other, "the other one's press stays on file");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-box-')), [a, b] = [heldOn(dir), heldOn(dir)], first = a.write({ at: 1 });
  assert.deepEqual([b.write({ at: 2 }), b.read(), fs.readdirSync(dir)], [null, first, [first.name]]);
  a.clear(first);
  assert.deepEqual([b.write({ at: 2 }).at, a.read().at], [2, 2]);
});

test('an attempt lets go of its own press when that is no longer on file', async () => {
  const m = desk({ at: (step, m) => { if (step === 'down') m.held = null; } });
  assert.deepEqual([await m.go(), m.input, m.down], [{}, PRESSED, false]);
});

test("a reading from while another attempt's press could still be sent does not end it, however late its answer", async () => {
  const m = desk(), press = { at: 0, downs: 39 };
  Object.assign(m, { held: press, slow: 5000 });
  assert.match(await m.letGo(), /has not reached this Mac, and still can/);
  assert.equal(m.held, press);
  assert.deepEqual([await m.letGo(), m.held], [null, null]);
});

test('letting go of one press leaves a newer one on file', async () => {
  const old = { at: -5000, downs: 39 }, first = { at: 0, downs: 39 }, newer = { at: 900, downs: 40 }, m = desk({ at: (step, m) => { if (step === 'reading 1') m.held = newer; } });
  m.held = old;
  assert.deepEqual([await m.letGo(), m.held, m.cleared], [null, newer, [old]]);
  const held = heldOn(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-box-'))), was = held.write(first);
  await letGoWithKvm(null, held, async () => { held.clear(was); held.write(newer); return { at: Date.now(), down: false, downs: 40 }; });
  held.clear(was);
  assert.equal(held.read().at, newer.at);
});

test('the program sees that its watcher has ended, and a lock left by an older version stops nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-box-')), config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ macs: { studio: { watch: { by: os.hostname() }, memory_dialog_close_via_kvm: true, kvm: { endpoints: [] } } } }));
  fs.writeFileSync(path.join(dir, 'memory-box-kvm.pid'), String(process.pid));
  const env = { ...process.env, HOUSESITTER_CONFIG: config, HOUSESITTER_ACTION_LOG: path.join(dir, 'actions.jsonl') }, program = fileURLToPath(new URL('../src/memory-box-kvm.mjs', import.meta.url));
  // The shell is the watcher. It ends before the program starts, or waits for it.
  const ENDS = '(sleep 1; exec "$@") &', WAITS = '"$@"; :';
  const says = (watcher, ...args) => JSON.parse(execFileSync('/bin/sh', ['-c', `export HOUSESITTER_WATCHER=$$; ${watcher}`, 'sh', process.execPath, program, ...args], { env, encoding: 'utf8' })).no;
  assert.match(says(ENDS, 'studio', '7'), /the watcher that asked for it has ended; no KVM input was sent/);
  assert.match(says(ENDS, '--let-go', 'studio'), /could not be reached/, 'letting go does not need it');
  assert.match(says(WAITS, 'studio', '7'), /could not be reached/);
});

test('a press on file outlives the process, also one that cannot be read', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-box-')), 'on'), held = heldOn(dir);
  assert.equal(held.read(), null);
  const { name } = held.write({ at: 5, downs: 40 });
  assert.deepEqual(heldOn(dir).read(), { at: 5, downs: 40, name });
  fs.writeFileSync(path.join(dir, name), '{"at');
  assert.ok(Math.abs(held.read().at - Date.now()) < 60000);
  held.clear(held.read());
  assert.deepEqual([held.read(), await letGoWithKvm('studio', held)], [null, null]);
});

test('without a KVM in the config, a press on file ends once the button is up and the press has landed or is too old to', async () => {
  const held = heldOn(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-box-'))), OLD = Date.now() - 601000;
  const says = (press, s) => { const last = held.read(); if (last) held.clear(last); held.write(press); return letGoWithKvm(null, held, async () => { if (!s) throw new Error('the windows could not be read'); return { at: Date.now(), ...s }; }); };
  for (const [press, s, why] of [
    [{ at: Date.now(), downs: 40 }, { down: false, downs: 41 }, /has not reached this Mac, and still can/],
    [{ at: Date.now() - 4000, downs: 40 }, { down: false, downs: 40 }, /has not reached this Mac, and still can, and this Mac has no KVM in the config/],
    [{ at: OLD, downs: 40 }, { down: true, downs: 41 }, /macOS says that it is down, and this Mac has no KVM/],
    [{ at: OLD, downs: 40 }, null, /could not be read, and this Mac has no KVM/],
  ]) { assert.match(await says(press, s), why); assert.ok(held.read()); }
  for (const [at, downs] of [[Date.now() - 4000, 41], [OLD, 40]]) assert.deepEqual([await says({ at, downs: 40 }, { down: false, downs }), held.read()], [null, null]);
});

test("the KVM's own picture is live only while video comes in", async () => {
  const jpeg = Buffer.from('ffd8ffc0000b080438078001011100ffd9', 'hex');
  const live = async (source) => (await directTransport({ base: 'x', raw: async () => ({ status: 200, body: jpeg }), streamer: async () => (source ? { streamer: { source } } : Promise.reject(new Error('no answer'))) }, { shrink: (i) => i }).screenshot()).live;
  assert.deepEqual([await live({ online: true, captured_fps: 30 }), await live({ online: true, captured_fps: 0 }), await live({ online: false }), await live(null)], [true, false, false, false]);
});
