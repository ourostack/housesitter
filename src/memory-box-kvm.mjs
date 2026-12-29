// Closes macOS's box "Your system has run out of application memory" with the KVM's mouse, on a Mac where nothing may read the
// screen through Accessibility (#1789). Only for a Mac whose config says `"memory_dialog_close_via_kvm": true`.
//
// It runs on the Mac the KVM drives, so it can check its aim there: once the KVM has moved the pointer, macOS says where the
// pointer is and which window a press there would reach. The button goes down only when both are right, moments before. The
// window list, the pointer and that question need no permission; the box's words come from the KVM's picture.
//
// A process of its own (`node src/memory-box-kvm.mjs <mac> <window>`): reading the picture and the KVM's password block the
// process they run in, and the watcher has to go on looking at the apps meanwhile.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, macConfig } from './config.mjs';
import { transportOf } from './hands.mjs';
import { run } from './recovery.mjs';
import { recordAction, visionText } from './screen-clear.mjs';
import { sitterClient } from './sitter.mjs';

const PROGRAM = fileURLToPath(import.meta.url);
const INSET = 16; // from the box's left and top edge to the middle of its close button, in points; the button is 14 across
const NEAR = 2, READING = 3000, PICTURE = 60000, TRIES = 3;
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
export async function whyNotSeen(shot, s, box, { words, colors }) {
  if (!shot.live) return 'the KVM has no live video';
  const [w, h] = s.pixels;
  for (const size of [shot, shot.real]) if (size?.width !== w || size?.height !== h) return `the KVM's picture is ${size?.width}x${size?.height} and this Mac's screen ${w}x${h}, so the scale is not certain`;
  const sx = w / s.points[0], sy = h / s.points[1];
  const text = (await words(shot.image, [box.x / s.points[0], box.y / s.points[1], box.w / s.points[0], box.h / s.points[1]]))?.map((l) => l.text).join(' ');
  if (!/run out of\s+application memory/i.test(text ?? '')) return "the KVM's picture doesn't show the memory box's words there";
  const at = target(box), points = [...ring(EDGE), ...ring(AROUND)].map(([x, y]) => [(at.x + x) * sx, (at.y + y) * sy]);
  const c = await colors(shot.image, [...points, [(at.x) * sx, (at.y + AROUND + 3) * sy]]);
  const bar = c?.at(-1), off = (a) => Math.max(...a.map((v, i) => Math.abs(v - bar[i])));
  const round = c?.length === 17 && c.slice(0, 8).every((a) => off(a) > 0.05) && c.slice(8, 16).every((a) => off(a) < 0.05);
  return round ? null : "the KVM's picture shows no round close button there";
}

/**
 * Presses the close button of the memory box `id` once, or says why not. `{ no }`: the button was not pressed. `{}`: it was, which
 * doesn't say that the box closed. `{ why }`: it may have been, and something went wrong.
 * `kvm`: { via, screenshot({ maxWidth }), move({ x, y, w, h }), button({ button, down }) }.
 */
export async function pressClose({ id, state, kvm, words, colors, clock = Date.now, pause = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} }) {
  const first = await state(id);
  let no = whyNot(first, id);
  if (no) return { no: `${no}; no KVM input was sent` };
  const box = first.windows.find((w) => w.id === id), at = target(box), [w, h] = first.points;

  const asked = clock();
  const shot = await kvm.screenshot({ maxWidth: first.pixels[0] }); // by default the sitter sends a smaller one
  no = await whyNotSeen(shot, first, box, { words, colors });
  if (no) return { no: `${no}; no KVM input was sent` };
  const again = await state(id);
  no = whyNot(again, id, box);
  if (!no && (again.points.join() !== first.points.join() || again.pixels.join() !== first.pixels.join())) no = 'the screen changed its size while it was being checked';
  if (!no && clock() - asked > PICTURE) no = `the KVM's picture was over ${PICTURE / 1000} seconds old by the time it was read`;
  if (no) return { no: `${no}; no KVM input was sent` };

  await kvm.move({ ...at, w, h });
  log('move', { ...at, why: 'to close the memory box' });
  const held = (why) => ({ no: `${why}; the KVM moved the pointer and pressed nothing` });
  for (let i = 1; ; i += 1) {
    await pause(200);
    const s = await state(id);
    no = whyNot(s, id, box);
    if (!no && (s.points.join() !== first.points.join() || s.pixels.join() !== first.pixels.join())) no = 'the screen changed its size while it was being checked';
    if (!no && clock() - asked > PICTURE) no = `the KVM's picture was over ${PICTURE / 1000} seconds old by the time of the press`;
    if (no) return held(no);
    // These two can come right by themselves: the pointer arrives late, or this Mac was slow for a moment.
    if (Math.hypot(s.pointer[0] - at.x, s.pointer[1] - at.y) > NEAR) no = `the pointer is at ${s.pointer.map(Math.round)} on this Mac, and its close button at ${at.x},${at.y}`;
    else if (!(clock() - s.at <= READING)) no = `this Mac takes over ${READING / 1000} seconds to say where its windows are, and the box may have moved since`;
    if (!no) break;
    if (i === TRIES) return held(no);
  }

  let why = null;
  try { await kvm.button({ button: 'left', down: true }); } catch (e) { why = `the KVM gave no good answer to the press: ${e.message}`; }
  // Whatever came back, the button may be down.
  for (let i = 1, up = false; !up; i += 1) {
    try { await kvm.button({ button: 'left', down: false }); up = true; } catch (e) {
      if (i === TRIES) { why = `the KVM's mouse button may still be down, because letting go failed: ${e.message}`; break; }
    }
  }
  log('click', { ...at, button: 'left', why: 'closing the memory box' });
  return why ? { why } : {};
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
  const r = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', STATE, String(id), String(INSET)], { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error(`this Mac's windows could not be read: ${r.stderr.trim().slice(0, 200) || r.code}`);
  return JSON.parse(r.stdout);
}

const COLORS = `ObjC.import("AppKit");
function run([file, points]) {
  const rep = $.NSBitmapImageRep.imageRepWithData($.NSData.dataWithContentsOfFile(file));
  return JSON.stringify(JSON.parse(points).map(([x, y]) => { const c = rep.colorAtXY(Math.round(x), Math.round(y)); return [c.redComponent, c.greenComponent, c.blueComponent]; }));
}`;
const inFile = (image, read) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'housesitter-box-')), file = path.join(dir, 'screen.img');
  try { fs.writeFileSync(file, image, { mode: 0o600 }); return read(file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};
export const readWords = (image, part) => inFile(image, (file) => visionText(file, { parts: [part] }));
export const readColors = (image, points) => inFile(image, (file) => {
  const r = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', COLORS, file, JSON.stringify(points)], { encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout); } catch { return null; }
});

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
      out = await pressClose({ id: Number(id), state: readState, kvm, words: readWords, colors: readColors, log: (action, detail) => recordAction(mac.name, action, { via: kvm.via, ...detail }) });
    }
  } catch (e) { out = { no: `the check before the press failed: ${e.message}` }; }
  console.log(JSON.stringify(out));
  process.exit(0); // a kept connection to the KVM would hold it open
}
