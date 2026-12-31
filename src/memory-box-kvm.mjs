// Closes macOS's box "Your system has run out of application memory" with the KVM's mouse, on a Mac where nothing may read the
// screen through Accessibility (#1789). Only for a Mac whose config says `"memory_dialog_close_via_kvm": true`.
//
// It runs on the Mac the KVM drives, so it can check its aim there: once the KVM has moved the pointer, macOS says where the
// pointer is and which window a press there would reach. The button goes down only when both are right, moments before. The
// window list, the pointer and that question need no permission; the box's words come from the KVM's picture.
//
// The KVM says yes to input that has yet to reach this Mac. So nothing here goes by its answers: input has arrived once macOS saw
// it. A press that may be on its way is on file (HELD) until macOS has seen it and the button is up.
//
// No lock keeps two attempts apart, because one left behind would stop the next. An attempt whose watcher has ended stops before
// its next input, and none presses while a press is on file. Letting go carries on either way, and may be done twice.
//
// A process of its own (`node src/memory-box-kvm.mjs <mac> <window>`): reading the picture and the KVM's password block the
// process they run in, and the watcher has to go on looking at the apps meanwhile.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, macConfig, macHost } from './config.mjs';
import { transportOf } from './hands.mjs';
import { run } from './recovery.mjs';
import { actionLogPath, recordAction } from './screen-clear.mjs';
import { sitterClient } from './sitter.mjs';

const PROGRAM = fileURLToPath(import.meta.url);
const INSET = 16; // from the box's left and top edge to the middle of its close button, in points; the button is 14 across
const NEAR = 2, READING = 3000, PICTURE = 180000, TRIES = 3;
const UP = 8000, UP_AGAIN = 5000, LET_GO = 120000; // how long one letting go may take, the time between two, and when to leave the rest to the next look
const ON_ITS_WAY = 600000; // a press that has not arrived by then is taken as lost
const LONGEST = 16 * 60000;
const EDGE = 5, AROUND = 10; // a ring on the button and one just outside it
const WATCHER_ENDED = 'the watcher that asked for it has ended';
const SEE_THROUGH = ['Dock', 'Notification Center'];

export const target = (box) => ({ x: box.x + INSET, y: box.y + INSET });
const ring = (r) => Array.from({ length: 8 }, (_, i) => [Math.cos(i * Math.PI / 4) * r, Math.sin(i * Math.PI / 4) * r]);
const has = (w, p) => p.x >= w.x && p.x < w.x + w.w && p.y >= w.y && p.y < w.y + w.h;

/** Why the box may not be pressed as this reading of the Mac has it, or null. `before`: the box as it was first read. */
export function whyNot(s, id, before = null) {
  if (s.down !== false) return 'the left mouse button is down on this Mac, or macOS does not say';
  if (s.screens !== 1) return `this Mac has ${s.screens} screens, and which one the KVM shows can't be told`;
  const boxes = s.windows.filter((w) => w.owner === 'loginwindow' && w.layer > 0 && w.layer < 1000);
  const box = boxes.find((w) => w.id === id);
  if (!box) return 'it is no longer among the windows';
  if (boxes.length > 1) return `the login window has ${boxes.length} boxes open, and they can't be told apart`;
  if (before && ['x', 'y', 'w', 'h'].some((k) => box[k] !== before[k])) return 'it moved while it was being checked';
  if (box.w < 300 || box.h < 300) return `it is ${box.w}x${box.h}, which is too small for the memory box`;
  const at = target(box);
  // The Window Server's own windows are the pointer and the menu bar. What of theirs would take the press, s.hit says.
  const over = s.windows.slice(0, s.windows.indexOf(box)).find((w) => has(w, at) && w.alpha !== 0 && w.owner !== 'Window Server'
    && !(SEE_THROUGH.includes(w.owner) && w.w >= s.points[0] && w.h >= s.points[1]));
  if (over) return `a window of ${over.owner} covers its close button`;
  if (s.hit !== id) return 'a press on its close button would reach another window';
  return null;
}

/** Whether the picture shows the memory box where the Mac says it is. Returns why not, or null. */
export async function whyNotSeen(shot, s, box, read) {
  if (!shot.live) return 'the KVM has no live video';
  const [w, h] = s.pixels, [pw, ph] = s.points, at = target(box);
  for (const size of [shot, shot.real]) if (size?.width !== w || size?.height !== h) return `the KVM's picture is ${size?.width}x${size?.height} and this Mac's screen ${w}x${h}, so the scale is not certain`;
  // An earlier press leaves the pointer on the button. Its arrow hides what is below and right of its tip.
  const bare = ([x, y]) => { const dx = at.x + x - s.pointer[0], dy = at.y + y - s.pointer[1]; return !(dx > -3 && dx < 16 && dy > -3 && dy < 24); };
  const on = ring(EDGE).filter(bare), around = ring(AROUND).filter(bare);
  const seen = await read(shot.image, [box.x / pw, box.y / ph, box.w / pw, box.h / ph], [[0, -AROUND - 3], ...on, ...around].map(([x, y]) => [((at.x + x) * w) / pw, ((at.y + y) * h) / ph]));
  if (!/run out of\s+application memory/i.test(seen?.words.join(' ') ?? '')) return "the KVM's picture doesn't show the memory box's words there";
  const [bar, ...c] = seen.colors, off = (x) => Math.max(...x.map((v, i) => Math.abs(v - bar[i])));
  const round = on.length > 3 && c.slice(0, on.length).every((x) => off(x) > 0.05) && c.slice(on.length).every((x) => off(x) < 0.05);
  return round ? null : "the KVM's picture shows no round close button there";
}

/**
 * Presses the close button of the memory box `id` once, or says why not. `{ no }`: the button was not pressed. `{}`: it was, which
 * doesn't say that the box closed. `{ why }`: it may have been, and something went wrong.
 * `kvm`: { via, screenshot({ maxWidth, passive }), move({ x, y, w, h }), mouse(), button({ button, down, timeoutMs, until }) }.
 * `held`: the press that may still be on its way, { read, write, clear }; `write` gives it as `clear` takes it,
 * or null when there is one already.
 * `allowed`: whether the setting is still on. `watched`: whether the watcher that asked for this still runs.
 */
export async function pressClose({ id, state, kvm, read, held, allowed, watched, clock = Date.now, pause = (ms) => new Promise((r) => setTimeout(r, ms)), random = Math.random, log = () => {} }) {
  let sent = 'no KVM input was sent';
  const no = (why) => ({ no: `${why}; ${sent}` });
  try {
    if (held.read()) {
      sent = 'the KVM was only told to let go of its mouse button';
      const still = await letGo({ state, kvm, held, clock, pause, log, patience: 0 });
      if (still) return no(`an earlier press is not over: ${still}`);
    }
    const first = await state(id);
    let not = whyNot(first, id);
    if (not) return no(not);
    const box = first.windows.find((w) => w.id === id), [w, h] = first.points, asked = clock(), at = target(box);
    const off = () => (!watched() ? WATCHER_ENDED : allowed() ? null : 'its setting memory_dialog_close_via_kvm was turned off meanwhile');
    const changed = (s) => off() ?? whyNot(s, id, box)
      ?? ([s.points, s.pixels].join() !== [first.points, first.pixels].join() ? 'the screen changed its size while it was being checked' : null)
      ?? (clock() - asked > PICTURE ? `the KVM's picture was over ${PICTURE / 60000} minutes old by then` : null);

    const shot = await kvm.screenshot({ maxWidth: first.pixels[0], passive: true }); // by default the sitter sends a smaller one
    not = await whyNotSeen(shot, first, box, read);
    let s = await state(id);
    not ??= changed(s);
    if (not) return no(not);

    const move = async (to) => {
      sent = 'the KVM was told to move the pointer, and pressed nothing';
      log('move', { ...to, why: 'to close the memory box' });
      await kvm.move({ ...to, w, h });
    };
    const away = (to) => Math.hypot(s.pointer[0] - to.x, s.pointer[1] - to.y);
    // An earlier try leaves the pointer on the button, where its arrival proves nothing. So it first goes to a place of its own in the
    // box's title bar. Seen there, this try's input reaches this Mac, and all that the KVM had queued before it is through.
    const aside = { x: at.x + 80 + Math.floor(random() * 100), y: at.y };
    if (away(aside) < 10) aside.x += 20;
    for (const to of [aside, at]) {
      await move(to);
      for (let i = 1; ; i += 1) {
        await pause(200);
        s = await state(id);
        not = changed(s);
        if (not) return no(not);
        if (away(to) <= NEAR) break;
        if (i === TRIES) return no(`the KVM's input does not reach this Mac as it should: the pointer was sent to ${to.x},${to.y} and is at ${s.pointer.map(Math.round)}`);
      }
    }
    for (let i = 1; ; i += 1) {
      if (!(clock() - s.at <= READING)) not = `this Mac takes over ${READING / 1000} seconds to say where its windows are, and the box may have moved since`;
      else {
        const mouse = await kvm.mouse(); // this also leaves a connection open for the press
        not = off();
        if (not) return no(not);
        if (mouse.online === false) not = 'the KVM says that its mouse is offline';
        else if (mouse.busy === true) not = 'the KVM says that its mouse is busy';
        else {
          const silent = ['online', 'busy'].filter((k) => typeof mouse[k] !== 'boolean');
          const mine = held.write({ at: clock(), downs: s.downs });
          if (!mine) return no('another press may still be on its way');
          const wrong = await press({ mine, state, kvm, held, clock, pause, log, until: s.at + READING, say: () => log('click', { ...at, button: 'left', why: 'closing the memory box', ...(silent.length ? { not_reported_by_kvm: silent } : {}) }) });
          if (!wrong?.unsent) return wrong ? { why: wrong.message } : {};
          held.clear(mine);
          log('click', { ...at, sent: false, why: wrong.message });
          not = `the press was not sent: ${wrong.message}`;
        }
      }
      if (i === TRIES) return no(not);
      await pause(200);
      s = await state(id);
      not = changed(s) ?? (away(at) > NEAR ? `the pointer left its close button, and is at ${s.pointer.map(Math.round)}` : null);
      if (not) return no(not);
    }
  } catch (e) { return no(`the check before the press failed: ${e.message}`); }
}

// Presses once and lets go. Returns null, or what went wrong as an error, `unsent` when the KVM was never told to press.
async function press({ mine, state, kvm, held, clock, pause, log, until, say }) {
  // Being told to stop must wait until the button is up again.
  const stay = () => {}, signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const s of signals) process.on(s, stay);
  try {
    say();
    let wrong = null;
    try { await kvm.button({ button: 'left', down: true, timeoutMs: READING, until }); } catch (e) {
      if (e.unsent) return e;
      wrong = `the KVM gave no good answer to the press: ${e.message}`;
    }
    const still = await letGo({ mine, state, kvm, held, clock, pause, log });
    if (still) return new Error(`${wrong ? `${wrong}. ` : ''}The KVM's mouse button may be down, or go down late: ${still}. Housesitter goes on letting it go`);
    return wrong && new Error(wrong);
  } finally { for (const s of signals) process.off(s, stay); }
}

/** Said while macOS shows that the press has not arrived. The watcher looks for these words. */
export const NOT_YET = 'the press has not reached this Mac, and still can';
// Why the press `was` is not over by this reading of the Mac, or null. While it can still be sent, only the attempt whose own (`mine`)
// it is can tell: a click of somebody else's counts as well. Its age is that at the reading, whose answer can come much later.
const notOver = (was, s, mine) => (s.down !== false ? 'macOS says that it is down'
  : !mine && !(s.at - was.at >= READING) ? NOT_YET
  : s.downs > was.downs || s.at - was.at >= ON_ITS_WAY ? null : NOT_YET);

/**
 * Tells the KVM to let go of the mouse button until the press on file is over: macOS has seen it, or it is so old that it must be
 * lost, and then says that the button is up. Returns null, or after `patience` why it isn't over. It never moves the pointer.
 * `mine`: the press of this attempt, which it lets go of even if that is no longer on file.
 */
export async function letGo({ mine, state, kvm, held, clock = Date.now, pause = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, patience = LET_GO }) {
  log('let go', { button: 'left' });
  for (const from = clock(); ;) {
    const was = mine ?? held.read();
    let why;
    if (!was) return null;
    try {
      await kvm.button({ button: 'left', down: false, timeoutMs: UP });
      await pause(200);
      const s = await state(0);
      why = notOver(was, s, mine);
      if (!why) { held.clear(was); return null; }
    } catch (e) { why = `letting go failed: ${e.message}`; }
    if (clock() - from >= patience) return why;
    await pause(UP_AGAIN);
  }
}

// This Mac's windows from front to back, its screen, its pointer and the window that a press on the close button would reach.
// `down` and `downs`: whether the left mouse button is down, and how often it went down since the login (another number after one).
// `at` is taken first, so a reading is never newer than it says. AppKit counts from the bottom of the screen.
const STATE = `ObjC.import("AppKit"); ObjC.import("CoreGraphics");
function run([id, inset]) {
  $.NSApplication.sharedApplication;
  const at = Date.now(), main = $.CGMainDisplayID(), size = $.CGDisplayBounds(main).size, mode = $.CGDisplayCopyDisplayMode(main);
  const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0))).map((w) => ({ id: w.kCGWindowNumber, owner: w.kCGWindowOwnerName, layer: w.kCGWindowLayer, alpha: w.kCGWindowAlpha, x: w.kCGWindowBounds.X, y: w.kCGWindowBounds.Y, w: w.kCGWindowBounds.Width, h: w.kCGWindowBounds.Height }));
  const box = windows.find((w) => w.id === Number(id)), p = $.CGEventGetLocation($.CGEventCreate($()));
  const hit = box ? Number($.NSWindow.windowNumberAtPointBelowWindowWithWindowNumber($.NSMakePoint(box.x + Number(inset), size.height - box.y - Number(inset)), 0)) : null;
  return JSON.stringify({ at, screens: Number($.NSScreen.screens.count), points: [size.width, size.height], pixels: [Number($.CGDisplayModeGetPixelWidth(mode)), Number($.CGDisplayModeGetPixelHeight(mode))], pointer: [p.x, p.y], down: $.CGEventSourceButtonState(0, 0), downs: Number($.CGEventSourceCounterForEventType(0, 1)), windows, hit });
}`;
export async function readState(id) {
  const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', STATE, String(id), String(INSET)], { timeoutMs: 120000 });
  if (r.code !== 0) throw new Error(`this Mac's windows could not be read: ${r.stderr.trim().slice(0, 200) || r.code}`);
  return JSON.parse(r.stdout);
}

// The words in one part of a picture, and its colours at some points: in one script, because starting one can take 15 seconds or
// more on a Mac that is out of memory. The part is in fractions of the picture, the points in its pixels, both from the top left.
const PICTURE_READ = `ObjC.import("AppKit"); ObjC.import("Vision");
function run([file, part, points]) {
  const rep = $.NSBitmapImageRep.imageRepWithData($.NSData.dataWithContentsOfFile(file)), W = Number(rep.pixelsWide), H = Number(rep.pixelsHigh), [x, y, w, h] = JSON.parse(part);
  const cut = $.CGImageCreateWithImageInRect(rep.CGImage, $.CGRectMake(x * W, y * H, w * W, h * H)), req = $.VNRecognizeTextRequest.alloc.init;
  req.recognitionLevel = 0;
  if (!$.VNImageRequestHandler.alloc.initWithCGImageOptions(cut, $({})).performRequestsError($([req]), Ref())) return "null";
  const lines = []; for (let i = 0; i < req.results.count; i++) { const o = req.results.objectAtIndex(i); lines.push([o.boundingBox.origin.y, ObjC.unwrap(o.topCandidates(1).objectAtIndex(0).string)]); }
  const colors = JSON.parse(points).map(([a, b]) => { const c = rep.colorAtXY(Math.round(a), Math.round(b)); return [c.redComponent, c.greenComponent, c.blueComponent]; });
  return JSON.stringify({ words: lines.sort((a, b) => b[0] - a[0]).map((l) => l[1]), colors });
}`;
export async function readPicture(image, part, points) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'housesitter-box-')), file = path.join(dir, 'screen.img');
  try {
    fs.writeFileSync(file, image, { mode: 0o600 });
    const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', PICTURE_READ, file, JSON.stringify(part), JSON.stringify(points)], { timeoutMs: PICTURE });
    if (r.code !== 0) throw new Error(`the KVM's picture could not be read: ${r.stderr.trim().slice(0, 200) || r.code}`);
    return JSON.parse(r.stdout);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// The press that may still be on its way. On file, so that every other process knows of it. Each has a file of its own, so ending
// one never takes a newer one away, whatever other processes do meanwhile.
const PRESS = /^memory-box-press\.\d+-\d+\.json$/;
export const heldOn = (dir = path.dirname(actionLogPath())) => {
  const names = () => { try { return fs.readdirSync(dir).filter((n) => PRESS.test(n)).sort(); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
  const clear = ({ name }) => fs.rmSync(path.join(dir, name), { force: true });
  const read = () => {
    for (const name of names()) {
      const file = path.join(dir, name);
      try { return { ...JSON.parse(fs.readFileSync(file, 'utf8')), name }; } catch (e) {
        const made = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
        if (made != null) return { at: made, name }; // it can't be read, so only its age can end it
      }
    }
    return null;
  };
  // Of two attempts that do this at once, each looks after it wrote, so at least one sees the other's and gives way.
  const write = (press) => {
    const mine = { ...press, name: `memory-box-press.${press.at}-${process.pid}.json` }, file = path.join(dir, mine.name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.part`, JSON.stringify(press), { mode: 0o600 });
    fs.renameSync(`${file}.part`, file);
    if (names().join() === mine.name) return mine;
    clear(mine);
    return null;
  };
  return { read, write, clear };
};

/** Whether `name` is the config's entry for the Mac this runs on. The windows are read here, so no other Mac's KVM may be used. */
export const isThisMac = (name, cfg, host = os.hostname()) => {
  const own = Object.entries(cfg.macs).filter(([key, m]) => macHost(m?.watch?.by ?? key) === macHost(host));
  return own.length === 1 && own[0][0] === name;
};

const ask = async (...args) => {
  const r = await run(process.execPath, [PROGRAM, ...args], { timeoutMs: 15 * 60000, env: { ...process.env, HOUSESITTER_ACTOR: 'housesitter-memory', HOUSESITTER_WATCHER: String(process.pid) } });
  try { return JSON.parse(r.stdout); } catch { return { why: `the program that closes it through the KVM gave no answer: ${r.stderr.trim().slice(-200) || r.code}` }; }
};
/** Whether a press is on file, or a watcher (`pids`) has an attempt running that may still make one. A list that can't be read counts as one. */
export const unfinished = (pids, held = heldOn()) => pids.some((pid) => spawnSync('/usr/bin/pgrep', ['-P', String(pid), '-f', 'memory-box-kvm\\.mjs '], { timeout: 30000 }).status !== 1)
  || !!held.read(); // read last: an attempt that ended in between has its press on file by now
/** Asks a process of its own for one press through `mac`'s KVM. */
export const closeWithKvm = (mac, id) => ask(mac, String(id));
/** Lets go of the KVM's mouse button if a press is on file. Returns null, or why it may still be down. Without a KVM (`mac` null) it only reads whether the press is over. */
export async function letGoWithKvm(mac, held = heldOn(), state = readState) {
  const was = held.read();
  if (!was) return null;
  if (!mac) {
    const why = await state(0).then((s) => notOver(was, s), (e) => e.message);
    if (!why) held.clear(was);
    return why && `${why}, and this Mac has no KVM in the config, so Housesitter can't let go of it`;
  }
  const r = await ask('--let-go', mac);
  return r.why ?? r.no ?? null;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === PROGRAM) {
  const args = process.argv.slice(2), only = args[0] === '--let-go', [name, id] = only ? args.slice(1) : args;
  setTimeout(() => process.exit(1), LONGEST); // the press is on file, so the watcher takes over
  // The system gives a process another parent once its own has ended.
  const watcher = Number(process.env.HOUSESITTER_WATCHER) || process.ppid, watched = () => process.ppid === watcher;
  let out;
  try {
    const mac = macConfig(name, loadConfig()), on = () => loadConfig().macs[mac.name]?.memory_dialog_close_via_kvm === true;
    if (!isThisMac(mac.name, loadConfig())) out = { no: `${mac.name} is not the Mac this runs on, or more than one entry in the config is; no KVM input was sent` };
    else if (!only && !on()) out = { no: 'its setting memory_dialog_close_via_kvm is off; no KVM input was sent' };
    else if (!only && !watched()) out = { no: `${WATCHER_ENDED}; no KVM input was sent` };
    else {
      // The outbox can't move and press apart, so the aim could not be checked between the two.
      const kvm = await transportOf('direct', mac, { sitter: sitterClient(mac) }), held = heldOn();
      const log = (action, detail) => recordAction(mac.name, action, { via: kvm.via, ...detail });
      out = only ? { why: await letGo({ state: readState, kvm, held, log, patience: 0 }) ?? undefined } : await pressClose({ id: Number(id), state: readState, kvm, read: readPicture, held, allowed: on, watched, log });
    }
  } catch (e) { out = { no: `the KVM could not be reached: ${e.message}` }; }
  console.log(JSON.stringify(out));
  process.exit(0); // a kept connection to the KVM would hold it open
}
