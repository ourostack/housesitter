import './setup.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pressClose } from '../src/memory-box-kvm.mjs';
import { directTransport, transportOf } from '../src/hands.mjs';

// A Mac at 2560x1440 with the memory box open, and the KVM that drives it. `at(step, m)` runs before each reading of the Mac and
// before each thing the KVM does, so a test can change what the next one meets.
function desk({ at = () => {}, scale = 1 } = {}) {
  const m = {
    now: 1000, input: [], readings: 0, aimOff: 0, slow: 0, screens: 1, live: true, words: ['Force Quit Applications', 'Your system has run out of', 'application memory.'], hit: 7,
    points: [2560 / scale, 1440 / scale], pixels: [2560, 1440], picture: { width: 2560, height: 1440 }, real: { width: 2560, height: 1440 }, pointer: [900, 700],
    box: { id: 7, owner: 'loginwindow', layer: 8, alpha: 1, x: 500, y: 200, w: 392, h: 458 },
    over: [{ id: 1, owner: 'Window Server', layer: 2147483630, alpha: 1, x: 510, y: 210, w: 20, h: 20 }, { id: 2, owner: 'Dock', layer: 20, alpha: 1, x: 0, y: 0, w: 2560, h: 1440 }],
    button: [250, 95, 87], around: [255, 255, 255], log: [], mouse: { online: true, busy: false },
  };
  m.windows = () => [...m.over, m.box, { id: 3, owner: 'Finder', layer: 0, alpha: 1, x: 0, y: 0, w: 2560, h: 1440 }].filter(Boolean).map((w) => ({ ...w }));
  const press = ({ down, timeoutMs, until }) => { if (down) m.limits = [timeoutMs, until - m.readAt]; m.input.push(down ? 'down' : 'up'); at(down ? 'down' : 'up', m); };
  m.logged = [];
  m.go = () => pressClose({
    id: 7, clock: () => m.now, pause: async (ms) => { m.now += ms; }, log: (action, d) => { m.log.push([action, d.x, d.y]); m.logged.push(d); },
    state: async () => {
      m.readings += 1; at(`reading ${m.readings}`, m);
      m.readAt = m.now;
      const s = { at: m.now, screens: m.screens, points: [...m.points], pixels: [...m.pixels], pointer: [...m.pointer], windows: m.windows(), hit: m.hit };
      m.now += m.slow;
      return s;
    },
    kvm: {
      screenshot: async ({ maxWidth, passive }) => { m.maxWidth = maxWidth; m.passive = passive; at('picture', m); return { image: 'picture', ...m.picture, real: m.real, live: m.live }; },
      move: async ({ x, y, w, h }) => { m.input.push('move'); m.space = [w, h]; m.pointer = [x + m.aimOff, y]; at('move', m); },
      mouse: async () => { at('mouse', m); return m.mouse; },
      button: async (o) => press(o),
    },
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
    assert.deepEqual([m.input, m.pointer, m.space, m.maxWidth, m.passive], [['move', 'down', 'up'], [516, 216], m.points, 2560, true]);
    assert.deepEqual(m.limits, [3000, 3000], 'given up after 3 seconds, and not sent once the last reading is 3 seconds old');
    assert.deepEqual(m.part, [500 / m.points[0], 200 / m.points[1], 392 / m.points[0], 458 / m.points[1]], 'the words are read inside the box only');
    assert.deepEqual(m.log, [['move', 516, 216], ['click', 516, 216]]);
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
  ['on a Mac with two screens', (m) => { m.screens = 2; }, /2 screens/],
  ['on a screen with other pixels', (m) => { m.pixels = [1920, 1080]; }, /changed its size/, 'later'],
  ['on a screen that changed its size', (m) => { m.points = [1280, 720]; m.over = []; }, /changed its size/, 'later'],
];
for (const [what, change, why, when] of CHANGES) {
  test(`a box that is ${what} is refused: from the start, after the picture was read, and right before the press`, async () => {
    for (const n of when === 'later' ? [2, 3] : [1, 2, 3]) await refused(desk({ at: (step, m) => { if (step === `reading ${n}`) change(m); } }), why, n === 3 ? ['move'] : []);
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
  await refused(desk({ at: (step, m) => { if (step === 'move') m.now += 181000; } }), /over 3 minutes old/, ['move']);
});

test('an old reading of the windows is taken again, and never pressed on', async () => {
  const always = desk({ at: (step, m) => { if (step === 'move') m.slow = 3001; } });
  await refused(always, /over 3 seconds/, ['move']);
  assert.equal(always.readings, 5);
  const once = desk({ at: (step, m) => { m.slow = step === 'reading 3' ? 3001 : 0; } });
  assert.deepEqual([await once.go(), once.readings], [{}, 4]);
});

test('the button stays up unless the pointer is on the target on this very Mac; one that arrives late is waited for', async () => {
  const off = desk(); off.aimOff = 3;
  await refused(off, /the pointer is at 519,216 on this Mac, and its close button at 516,216/, ['move']);
  await refused(desk({ at: (step, m) => { if (step === 'move') m.pointer = [516, 219]; } }), /the pointer is at 516,219 on this Mac/, ['move']);
  const late = desk({ at: (step, m) => { if (step === 'move') m.pointer = [900, 700]; if (step === 'reading 4') m.pointer = [516, 216]; } });
  assert.deepEqual([await late.go(), late.input], [{}, ['move', 'down', 'up']]);
});

test('the button is let go also when the press or the first letting go fails, and neither counts as a clean press', async () => {
  const lost = desk({ at: (step) => { if (step === 'down') throw new Error('timeout'); } });
  assert.match((await lost.go()).why, /no good answer to the press: timeout/);
  assert.deepEqual(lost.input, ['move', 'down', 'up', 'up'], 'a second time, for a press that arrives after the first');
  assert.equal(lost.now >= 6000, true);
  let ups = 0;
  const retried = desk({ at: (step) => { if (step === 'up' && ++ups < 3) throw new Error('timeout'); } });
  assert.deepEqual([await retried.go(), retried.input], [{}, ['move', 'down', 'up', 'up', 'up']]);
  const stuck = desk({ at: (step) => { if (step === 'up') throw new Error('refused'); } });
  assert.match((await stuck.go()).why, /button may still be down/);
  assert.ok(stuck.input.length > 20, 'a KVM that is gone for a moment is asked for a minute');
});

test('the pointer that an earlier press left on the button does not hide it', async () => {
  const m = desk();
  m.arrow = true;
  assert.deepEqual([await m.go(), await m.go(), m.input.length], [{}, {}, 6]);
});

test('a pointer that hides the button is not read as the button', async () => {
  const m = desk();
  Object.assign(m, { arrow: true, button: m.around, pointer: [510, 207] });
  await refused(m, /no round close button/);
});

test('a KVM whose mouse is offline or busy gets no press, and one that does not report it is written down', async () => {
  for (const [mouse, why] of [[{ online: false, busy: false }, /mouse is offline/], [{ online: true, busy: true }, /mouse is busy/]]) {
    const m = desk(); m.mouse = mouse;
    await refused(m, why, ['move']);
  }
  const quiet = desk(); quiet.mouse = {};
  assert.deepEqual([await quiet.go(), quiet.logged.at(-1).not_reported_by_kvm], [{}, ['online', 'busy']]);
  const says = desk(); await says.go();
  assert.equal(says.logged.at(-1).not_reported_by_kvm, undefined);
  await refused(desk({ at: (step) => { if (step === 'mouse') throw new Error('HTTP 502'); } }), /HTTP 502/, ['move']);
});

test('a press that was never sent needs a new reading of the Mac before the next, and is given up after three', async () => {
  const unsent = () => { throw Object.assign(new Error('it was too late to send it'), { unsent: true }); };
  const never = desk({ at: (step) => { if (step === 'down') unsent(); } });
  assert.match((await never.go()).no, /the press was not sent: it was too late to send it; the KVM was told to move the pointer, and pressed nothing$/);
  assert.deepEqual([never.input, never.readings, never.logged.at(-1).sent], [['move', 'down', 'down', 'down'], 5, false]);
  let n = 0;
  const moved = desk({ at: (step, m) => { if (step === 'down' && ++n === 1) { m.box.x += 1; unsent(); } } });
  assert.match((await moved.go()).no, /moved while/);
  assert.deepEqual(moved.input, ['move', 'down']);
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
  await refused(lost, /timeout/, ['move']);
  assert.deepEqual(lost.log, [['move', 516, 216]], 'the move that failed is in the action log');
});

test('being told to stop while the button is down lets it go first', async () => {
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'], count = () => signals.map((s) => process.listenerCount(s)), held = [], before = count();
  const m = desk({ at: (step) => { if (step === 'down' || step === 'up') held.push(count().map((n, i) => n - before[i])); } });
  assert.deepEqual([await m.go(), held, count()], [{}, [[1, 1, 1], [1, 1, 1]], before]);
});

test('the program itself sends nothing for a Mac whose setting is not exactly true', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-box-')), 'config.json');
  const said = (value) => {
    fs.writeFileSync(file, JSON.stringify({ macs: { studio: { memory_dialog_close_via_kvm: value, kvm: { endpoints: [] } } } }));
    return JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../src/memory-box-kvm.mjs', import.meta.url)), 'studio', '7'], { env: { ...process.env, HOUSESITTER_CONFIG: file }, encoding: 'utf8' })).no;
  };
  for (const value of [undefined, false, 'true']) assert.match(said(value), /setting memory_dialog_close_via_kvm is off/);
  assert.match(said(true), /could not be reached/);
});

test("the KVM's own picture is live only while video comes in", async () => {
  const jpeg = Buffer.from('ffd8ffc0000b080438078001011100ffd9', 'hex');
  const live = async (source) => (await directTransport({ base: 'x', raw: async () => ({ status: 200, body: jpeg }), streamer: async () => (source ? { streamer: { source } } : Promise.reject(new Error('no answer'))) }, { shrink: (i) => i }).screenshot()).live;
  assert.deepEqual([await live({ online: true, captured_fps: 30 }), await live({ online: true, captured_fps: 0 }), await live({ online: false }), await live(null)], [true, false, false, false]);
});
