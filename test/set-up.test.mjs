// A new Mac's setup, replayed. test/fixtures/setup-run.json is the text macOS read on the pictures of a real Mac mini's setup
// (2026-12-23), and where it was clicked by hand on each, in a 1280x720 picture. Names, addresses and Wi-Fi networks are out.
// Two screens passed before pictures were kept, so their text is written here from the notes of that run.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { find, hereRegion, ready, SCREENS, setUp, where } from '../src/set-up.mjs';

const line = ([text, x, y, w, h, blue = 0]) => ({ text, x, y, w, h, blue });
const written = (heading, y, rows, clicks) => ({ picture: heading, clicks, lines: [[heading, 0.411, y, 0.12, 0.015], ...rows, ['Continue', 0.606, 0.675, 0.035, 0.014]].map(line) });
const recorded = JSON.parse(fs.readFileSync(new URL('./fixtures/setup-run.json', import.meta.url), 'utf8')).map((p) => ({ ...p, lines: p.lines.map(line) }));
const pic = (name) => recorded.find((p) => p.picture === name);
const noNetwork = pic('09b'), unknown = pic('05b-accessibility-vision');
const [language, ...rest] = recorded.filter((p) => p !== noNetwork && p !== unknown);
const RUN = [
  language,
  written('Select Your Country or Region', 0.42, [['United States', 0.411, 0.44, 0.05, 0.014]], [[552, 322], [798, 491]]),
  written('Transfer Your Data to This Mac', 0.33, [['From a Mac', 0.43, 0.5, 0.05, 0.014], ['Set up as new', 0.43, 0.612, 0.05, 0.014]], [[532, 446], [798, 491]]),
  ...rest,
];
const values = { full_name: 'Ada Lovelace', short_name: 'ada', region: 'United States' };

// A Mac that shows one screen after another, moving on when the last click made by hand there is made again.
function pretend(screens, { sticky = false } = {}) {
  const w = { i: 0, t: 0, begun: 0, fields: [], clicks: screens.map(() => []), keys: [], typed: [], secrets: [] };
  const now = () => w.t;
  const look = async () => { w.t += 1000; return { lines: [...screens[w.i].lines, ...w.fields], frame: `f${w.t}`, file: `/pictures/${screens[w.i].picture}.jpg`, width: 1280, height: 720, blueAt: async () => (w.off ? 0 : 0.4) }; };
  const near = ([x, y], [a, b]) => Math.abs(x - a) <= 80 && Math.abs(y - b) <= 9;
  const hands = {
    async click(x, y) {
      w.clicks[w.i].push([x, y]);
      const last = screens[w.i].clicks.at(-1);
      if (!sticky && last && near([x, y], last)) { w.i++; w.fields = []; }
    },
    async key(k) { w.keys.push(k); },
    async type(t) { w.typed.push(t); w.fields.push(line([t, 0.413, w.clicks[w.i].at(-1)[1] / 720 - 0.007, 0.05, 0.014])); },
  };
  const typeSecret = async (name, prompt, frame) => { assert.equal(frame, `f${w.t}`, 'typed on the newest picture'); w.secrets.push(`${name}: ${prompt}`); };
  return { w, near, args: { look, hands, typeSecret, begin: async () => { w.begun++; }, values, now, sleep: async (ms) => { w.t += ms; } } };
}

test('the whole recorded setup runs to the desktop, with every click made by hand made again', async () => {
  const { w, near, args } = pretend(RUN);
  const r = await setUp(args);
  assert.equal(r.ok, true, `${r.at}: ${r.why}`);
  assert.equal(r.at, 'desktop');
  RUN.forEach((s, i) => { for (const c of s.clicks) assert.ok(w.clicks[i].some((x) => near(x, c)), `${s.picture}: ${c} was clicked by hand, got ${JSON.stringify(w.clicks[i])}`); });
  assert.deepEqual(w.typed, ['Ada Lovelace', 'ada']);
  assert.equal(w.begun, 1, 'setup mode is turned on once');
  assert.deepEqual(w.secrets, ['mac: Create a Mac Account: Password', 'mac: Create a Mac Account: Verify Password']);
  assert.equal(w.keys.slice(0, 16).every((k) => k === 'AudioVolumeDown'), true, 'quiet before the screen that talks');
  assert.ok(!w.keys.includes('cmd+f5'), 'VoiceOver was off, and its key would have turned it on');
});

test('it can be started from any screen of the run', async () => {
  for (let i = 0; i < RUN.length; i++) {
    const r = await setUp(pretend(RUN.slice(i)).args);
    assert.equal(r.ok, true, `from ${RUN[i].picture}: ${r.at}: ${r.why}`);
  }
});

test('a screen that is not in the list stops it: the picture and the text come back, and nothing is touched', async () => {
  const { w, args } = pretend([unknown]);
  const r = await setUp(args);
  assert.equal(r.ok, false);
  assert.equal(r.why, 'this screen is not in the list');
  assert.equal(r.file, '/pictures/05b-accessibility-vision.jpg');
  assert.ok(r.text.length > 3);
  assert.deepEqual([w.clicks[0], w.keys, w.typed, w.begun], [[], [], [], 0]);
});

test('a screen that does not move on is answered three times, then named', async () => {
  const { w, args } = pretend([pic('16')], { sticky: true });
  const r = await setUp(args);
  assert.match(r.why, /answered 3 times and still here/);
  assert.equal(r.at, 'Choose Your Look');
  assert.equal(w.clicks[0].length, 3);
});

test('no internet, and an account with no name given, stop with what is needed', async () => {
  assert.match((await setUp(pretend([noNetwork]).args)).why, /plug in its Ethernet cable/);
  const p = pretend([pic('12')]);
  assert.match((await setUp({ ...p.args, values: {} })).why, /--full-name and --short-name/);
  assert.deepEqual(p.w.clicks[0], []);
});

test('no password is typed until both names read back in their own fields', async () => {
  const { w, args } = pretend([pic('12')]);
  args.hands.type = async () => {};
  const r = await setUp(args);
  assert.match(r.why, /names typed do not read back/);
  assert.deepEqual(w.secrets, []);
});

test('a password that may have landed in a name field is neither shown nor kept', async () => {
  const { w, args } = pretend([pic('12')]);
  const r = await setUp({ ...args, typeSecret: async () => { w.fields[1].text = 'correct horse'; } });
  assert.match(r.why, /may be in the wrong field/);
  assert.equal(r.file, null);
  assert.ok(!JSON.stringify(r).includes('correct horse'));
});

test('a refused password is tried again on a new picture, then stops with the reason and the picture', async () => {
  const { args } = pretend([pic('12')]);
  let asked = 0;
  const r = await setUp({ ...args, typeSecret: async () => { asked++; return 'the picture is 31 s old'; } });
  assert.equal(asked, 3);
  assert.equal(r.why, 'the picture is 31 s old');
  assert.ok(r.file && r.text.length);
});

test('a desktop is a desktop, whatever a window on it says', async () => {
  const { w, args } = pretend([{ ...pic('28-desktop'), lines: [...pic('28-desktop').lines, line(['Accessibility', 0.4, 0.3, 0.05, 0.014])] }]);
  assert.equal((await setUp(args)).at, 'desktop');
  assert.deepEqual([w.clicks[0], w.begun], [[], 0]);
});

test('the pane under a closed sheet gets the time the sheet was given', async () => {
  const first = pic('14');
  const seq = pretend([first, pic('14b'), first, pic('28-desktop')]);
  const l2 = seq.args.look; let s2 = null;
  seq.args.look = async () => { if (seq.w.i === 2) { s2 ??= seq.w.t; if (seq.w.t - s2 > 70000) seq.w.i = 3; } return l2(); };
  assert.equal((await setUp(seq.args)).ok, true);
  assert.deepEqual(seq.w.clicks[2], []);
});

test('a country is matched to the letter', async () => {
  const [, country] = RUN;
  const { w, args } = pretend([{ ...country, lines: country.lines.map((l) => (l.text === 'United States' ? { ...l, text: 'Austria' } : l)) }]);
  const r = await setUp({ ...args, values: { ...values, region: 'Australia' } });
  assert.match(r.why, /no "Australia" in sight/);
  assert.deepEqual(w.clicks[0], []);
});

test('a box already as asked is left alone', async () => {
  const boxes = pic('18');
  const { w, args } = pretend([{ ...boxes, lines: boxes.lines.map((l) => ({ ...l, blue: 0 })) }, pic('28-desktop')]);
  assert.equal((await setUp(args)).ok, true);
  assert.equal(w.clicks[0].length, 1, 'only Continue');
});

test('VoiceOver is turned off once when its panel is on the screen', async () => {
  const talking = { ...pic('16'), lines: [...pic('16').lines, line(['Choose Your Look, heading', 0.05, 0.9, 0.2, 0.02])] };
  const { w, args } = pretend([talking, pic('28-desktop')]);
  const key = args.hands.key;
  args.hands.key = async (k) => { await key(k); talking.lines = pic('16').lines; };
  assert.equal((await setUp(args)).ok, true);
  assert.deepEqual(w.keys, ['cmd+f5']);
});

test('words are matched with a letter in four misread, never as part of a longer line, and a button never as a heading', () => {
  assert.equal(find([line(['Cont nuc', 0, 0, 0, 0])], 'Continue').text, 'Cont nuc');
  assert.equal(find([line(["Don't Skip", 0, 0, 0, 0])], 'Skip'), null);
  assert.equal(find([line(['Disagree', 0, 0, 0, 0])], 'Agree'), null);
  assert.deepEqual(where([line(['Accessibility', 0.36, 0.68, 0.05, 0.01])]), {});
});

test('every line of the list has what the command and the skill need', () => {
  for (const s of SCREENS) {
    assert.ok(s.heading && s.do?.length, s.heading);
    for (const d of s.do) assert.equal(['click', 'tick', 'untick', 'off', 'press', 'type', 'secret'].filter((k) => d[k]).length, 1, `${s.heading}: ${JSON.stringify(d)}`);
  }
});

test('nothing starts on the wrong KVM, without SSH, or without a sealed password', async () => {
  const mac = { name: 'studio' };
  const st = { name: 'studio', secrets: { mac: true }, setup: null };
  const go = (status, via = 'ssh') => ready({ mac, status: async () => ({ status, via }) });
  await assert.rejects(go(st, 'outbox'), /needs SSH/);
  await assert.rejects(go({ ...st, name: 'other' }), /set up for other/);
  await assert.rejects(go({ ...st, secrets: {} }), /mac-password --kvm/);
  await assert.rejects(go({ ...st, setup: { mac: 'other' } }), /setup mode is on for other/);
  assert.equal(await go(st), st);
  assert.equal(hereRegion({ run: () => ({ stdout: 'en_CA\n' }) }), 'Canada');
});

test("Image Playground's use of your photos is turned off, and left alone when it is off", async () => {
  const near = ([x, y]) => Math.abs(x - 727) <= 5 && Math.abs(y - 461) <= 4; // where it was clicked by hand
  for (const off of [false, true]) {
    const { w, args } = pretend([pic('20'), pic('28-desktop')]);
    w.off = off;
    assert.equal((await setUp(args)).ok, true);
    assert.deepEqual([w.clicks[0].length, w.clicks[0].some(near)], off ? [1, false] : [2, true]);
  }
});
