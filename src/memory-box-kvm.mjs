// Closes macOS's box "Your system has run out of application memory" with the KVM's mouse, on a Mac where nothing may read the
// screen through Accessibility (#1789). Only for a Mac whose config says `"memory_dialog_close_via_kvm": true`.
//
// It runs on the Mac the KVM drives, so it can check its aim there: once the KVM has moved the pointer, macOS says where the
// pointer is and which window a press there would reach. The button goes down only when both are right, moments before. The
// window list, the pointer and that question need no permission; the box's words come from the KVM's picture.
//
// A process of its own (`node src/memory-box-kvm.mjs <mac> <window>`): reading the picture and the KVM's password block the
// process they run in, and the watcher has to go on looking at the apps meanwhile.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, macConfig } from './config.mjs';
import { transportOf } from './hands.mjs';
import { run } from './recovery.mjs';
import { recordAction } from './screen-clear.mjs';
import { sitterClient } from './sitter.mjs';

const PROGRAM = fileURLToPath(import.meta.url);
const INSET = 16; // from the box's left and top edge to the middle of its close button, in points; the button is 14 across
const NEAR = 2, READING = 3000, PICTURE = 180000, TRIES = 3, LET_GO = 60000, LATE = 5000;
const EDGE = 5, AROUND = 10; // a ring on the button and one just outside it
const SEE_THROUGH = ['Dock', 'Notification Center'];

export const target = (box) => ({ x: box.x + INSET, y: box.y + INSET });
const ring = (r) => Array.from({ length: 8 }, (_, i) => [Math.cos(i * Math.PI / 4) * r, Math.sin(i * Math.PI / 4) * r]);
const has = (w, p) => p.x >= w.x && p.x < w.x + w.w && p.y >= w.y && p.y < w.y + w.h;

/** Why the box may not be pressed as this reading of the Mac has it, or null. `before`: the box as it was first read. */
export function whyNot(s, id, before = null) {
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
 */
export async function pressClose({ id, state, kvm, read, clock = Date.now, pause = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} }) {
  let sent = 'no KVM input was sent';
  const no = (why) => ({ no: `${why}; ${sent}` });
  let at;
  try {
    const first = await state(id);
    let not = whyNot(first, id);
    if (not) return no(not);
    const box = first.windows.find((w) => w.id === id), [w, h] = first.points, asked = clock();
    at = target(box);
    const changed = (s) => whyNot(s, id, box)
      ?? ([s.points, s.pixels].join() !== [first.points, first.pixels].join() ? 'the screen changed its size while it was being checked' : null)
      ?? (clock() - asked > PICTURE ? `the KVM's picture was over ${PICTURE / 60000} minutes old by then` : null);

    const shot = await kvm.screenshot({ maxWidth: first.pixels[0], passive: true }); // by default the sitter sends a smaller one
    not = await whyNotSeen(shot, first, box, read) ?? changed(await state(id));
    if (not) return no(not);

    sent = 'the KVM was told to move the pointer, and pressed nothing';
    log('move', { ...at, why: 'to close the memory box' });
    await kvm.move({ ...at, w, h });
    for (let i = 1; ; i += 1) {
      await pause(200);
      const s = await state(id);
      not = changed(s);
      if (not) return no(not);
      // These two can come right by themselves: the pointer arrives late, or this Mac was slow for a moment.
      if (Math.hypot(s.pointer[0] - at.x, s.pointer[1] - at.y) > NEAR) not = `the pointer is at ${s.pointer.map(Math.round)} on this Mac, and its close button at ${at.x},${at.y}`;
      else if (!(clock() - s.at <= READING)) not = `this Mac takes over ${READING / 1000} seconds to say where its windows are, and the box may have moved since`;
      if (!not) {
        // The KVM's queue moved a moment ago, because the pointer arrived. This also leaves a connection open for the press.
        const mouse = await kvm.mouse();
        if (mouse.online === false) not = 'the KVM says that its mouse is offline';
        else if (mouse.busy === true) not = 'the KVM says that its mouse is busy';
        else {
          const silent = ['online', 'busy'].filter((k) => typeof mouse[k] !== 'boolean');
          const wrong = await press(kvm, s.at + READING, { pause, clock, say: () => log('click', { ...at, button: 'left', why: 'closing the memory box', ...(silent.length ? { not_reported_by_kvm: silent } : {}) }) });
          if (!wrong?.unsent) return wrong ? { why: wrong.message } : {};
          log('click', { ...at, sent: false, why: wrong.message });
          not = `the press was not sent: ${wrong.message}`;
        }
      }
      if (i === TRIES) return no(not);
    }
  } catch (e) { return no(`the check before the press failed: ${e.message}`); }
}

// Presses once and lets go. Returns null, or what went wrong as an error, `unsent` when the KVM was never told to press.
async function press(kvm, until, { pause, clock, say }) {
  // Being told to stop must wait until the button is up again.
  const stay = () => {}, signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const s of signals) process.on(s, stay);
  try {
    say();
    let wrong = null;
    try { await kvm.button({ button: 'left', down: true, timeoutMs: READING, until }); } catch (e) {
      if (e.unsent) return e;
      wrong = new Error(`the KVM gave no good answer to the press: ${e.message}`);
    }
    // Whatever came back, the button may be down. A press without an answer can still arrive after the first letting go.
    for (let left = wrong ? 2 : 1; left > 0; left -= 1) {
      for (const from = clock(); ;) {
        try { await kvm.button({ button: 'left', down: false }); break; } catch (e) {
          if (clock() - from >= LET_GO) return new Error(`the KVM's mouse button may still be down, because letting go failed: ${e.message}`);
          await pause(2000);
        }
      }
      if (left > 1) await pause(LATE);
    }
    return wrong;
  } finally { for (const s of signals) process.off(s, stay); }
}

// This Mac's windows from front to back, its screen, its pointer and the window that a press on the close button would reach.
// `at` is taken first, so a reading is never newer than it says. AppKit counts from the bottom of the screen.
const STATE = `ObjC.import("AppKit"); ObjC.import("CoreGraphics");
function run([id, inset]) {
  $.NSApplication.sharedApplication;
  const at = Date.now(), main = $.CGMainDisplayID(), size = $.CGDisplayBounds(main).size, mode = $.CGDisplayCopyDisplayMode(main);
  const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0))).map((w) => ({ id: w.kCGWindowNumber, owner: w.kCGWindowOwnerName, layer: w.kCGWindowLayer, alpha: w.kCGWindowAlpha, x: w.kCGWindowBounds.X, y: w.kCGWindowBounds.Y, w: w.kCGWindowBounds.Width, h: w.kCGWindowBounds.Height }));
  const box = windows.find((w) => w.id === Number(id)), p = $.CGEventGetLocation($.CGEventCreate($()));
  const hit = box ? Number($.NSWindow.windowNumberAtPointBelowWindowWithWindowNumber($.NSMakePoint(box.x + Number(inset), size.height - box.y - Number(inset)), 0)) : null;
  return JSON.stringify({ at, screens: Number($.NSScreen.screens.count), points: [size.width, size.height], pixels: [Number($.CGDisplayModeGetPixelWidth(mode)), Number($.CGDisplayModeGetPixelHeight(mode))], pointer: [p.x, p.y], windows, hit });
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

/** Asks a process of its own for one press through `mac`'s KVM. */
export async function closeWithKvm(mac, id) {
  const r = await run(process.execPath, [PROGRAM, mac, String(id)], { timeoutMs: 15 * 60000, env: { ...process.env, HOUSESITTER_ACTOR: 'housesitter-memory' } });
  try { return JSON.parse(r.stdout); } catch { return { why: `the program that closes it through the KVM gave no answer: ${r.stderr.trim().slice(-200) || r.code}` }; }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === PROGRAM) {
  const [name, id] = process.argv.slice(2);
  let out;
  try {
    const mac = macConfig(name, loadConfig());
    if (mac.memory_dialog_close_via_kvm !== true) out = { no: 'its setting memory_dialog_close_via_kvm is off; no KVM input was sent' };
    else {
      // The outbox can't move and press apart, so the aim could not be checked between the two.
      const kvm = await transportOf('direct', mac, { sitter: sitterClient(mac) });
      out = await pressClose({ id: Number(id), state: readState, kvm, read: readPicture, log: (action, detail) => recordAction(mac.name, action, { via: kvm.via, ...detail }) });
    }
  } catch (e) { out = { no: `the KVM could not be reached: ${e.message}` }; }
  console.log(JSON.stringify(out));
  process.exit(0); // a kept connection to the KVM would hold it open
}
