import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';

const pkg = path.resolve(process.env.PROOF_PACKAGE);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'consumer-memory-2069-'));
process.env.HOME = path.join(root, 'home');
process.env.XDG_CONFIG_HOME = path.join(root, 'config');
fs.mkdirSync(process.env.HOME);
const load = file => import(pathToFileURL(path.join(pkg, file)));
const say = (scenario, observation) => console.log(JSON.stringify({ release: process.env.RELEASE, scenario, ...observation }));
const run = (bin, ...args) => execFileSync(bin, args, { encoding: 'utf8' });
let enabled = false, aim, shift = 0, held = null;
const input = [];
try {
  const { realDeps, look } = await load('src/memory.mjs');
  const { imageSize } = await load('src/keys.mjs');
  const deps = realDeps();
  let press;
  if (fs.existsSync(path.join(pkg, 'src', 'memory-box-kvm.mjs'))) press = await load('src/memory-box-kvm.mjs');
  const hand = (...args) => run('/usr/bin/osascript', '-l', 'JavaScript', '-e', 'ObjC.import("CoreGraphics"); function run([x,y,type]) { $.CGEventPost(0,$.CGEventCreateMouseEvent($(),Number(type),$.CGPointMake(Number(x),Number(y)),0)); }', ...args.map(String));
  const kvm = {
    screenshot: async () => { const file = path.join(root, 'screen.jpg'); run('/usr/sbin/screencapture', '-x', '-C', '-t', 'jpg', file); const image = fs.readFileSync(file), size = imageSize(image); return { image, ...size, real: size, live: true }; },
    move: async ({ x, y }) => { aim = [x + shift, y]; input.push('move'); hand(...aim, 5); },
    mouse: async () => ({ online: true, busy: false }),
    button: async ({ down }) => { input.push(down ? 'down' : 'up'); hand(...aim, down ? 1 : 2); },
  };
  const record = { read: () => held, write: value => { held = value; return value; }, clear: () => { held = null; } };
  const forceQuit = async () => { run('/usr/bin/osascript', '-e', 'tell application "System Events" to key code 53 using {command down, option down}'); await wait(4000); };
  run('/usr/bin/defaults', 'write', 'com.apple.loginwindow', 'DebugShowLowMemoryPanel', '-bool', 'true'); enabled = true;
  await forceQuit();
  const before = (await deps.look(0)).boxes;
  say('memory-panel-opened', { count: before.length });
  if (before.length !== 1) throw new Error('Expected exactly one disposable memory panel');
  deps.close = async () => null;
  deps.closeWithKvm = async (_, id) => press ? press.pressClose({ id, state: press.readState, kvm, read: press.readPicture, held: record, allowed: () => true, watched: () => true }) : { no: 'release has no KVM memory-panel program' };
  await look({ state: path.join(root, 'default-off'), deps, now: Date.now(), kvm: 'fictional', mac: {} });
  say('memory-default-off', { input: [...input], boxes: (await deps.look(0)).boxes.length });
  if (press) {
    shift = 40;
    const refusal = await deps.closeWithKvm('fictional', before[0]);
    say('memory-pointer-mismatch', { result: refusal, input: [...input], boxes: (await deps.look(0)).boxes.length });
    input.length = 0; shift = 0;
  }
  await look({ state: path.join(root, 'opted-in'), deps, now: Date.now(), kvm: 'fictional', mac: { memory_dialog_close_via_kvm: true } });
  await wait(2000);
  say('memory-opted-in', { input: [...input], boxes: (await deps.look(0)).boxes.length, held: Boolean(held) });
  if (aim) hand(...aim, 2);
  run('/usr/bin/defaults', 'delete', 'com.apple.loginwindow', 'DebugShowLowMemoryPanel'); enabled = false;
  run('/usr/bin/osascript', '-e', 'tell application "System Events" to key code 53');
  await wait(16000); await forceQuit(); input.length = 0;
  const ordinary = (await deps.look(0)).boxes;
  if (press && ordinary.length === 1) say('ordinary-force-quit', { result: await deps.closeWithKvm('fictional', ordinary[0]), input: [...input], boxes: (await deps.look(0)).boxes.length });
  else say('ordinary-force-quit', { boxes: ordinary.length, kvmAvailable: Boolean(press) });
} catch (e) {
  say('memory-probe-error', { error: e.stack }); process.exitCode = 1;
} finally {
  if (aim) run('/usr/bin/osascript', '-l', 'JavaScript', '-e', 'ObjC.import("CoreGraphics"); $.CGEventPost(0,$.CGEventCreateMouseEvent($(),2,$.CGPointMake(0,0),0));');
  if (enabled) run('/usr/bin/defaults', 'delete', 'com.apple.loginwindow', 'DebugShowLowMemoryPanel');
  run('/usr/bin/osascript', '-e', 'tell application "System Events" to key code 53');
  fs.rmSync(root, { recursive: true, force: true });
}
