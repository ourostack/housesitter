// The screen-clear check: what the read text says is on screen, and who acted on it, from the action log.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { actorOf, blueAt, mergeReadings, readActions, readScreen, recordAction, verdict, visionText } from '../src/screen-clear.mjs';
import { directTransport, driver, shrinkJpeg } from '../src/hands.mjs';
import { fakeJpeg } from '../src/fake.mjs';
import { imageSize } from '../src/keys.mjs';

const at = (text, x, y) => ({ text, x, y, w: 0.2, h: 0.012 });
const logFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'act-')), 'actions.jsonl');

test('a keychain sheet, a sign-in window and the notification stack are not clear; tab titles are ignored', () => {
  const s = readScreen([
    at('Sign in to your account', 0.4, 0.03),
    at('MacTunnelEstension wants to use your', 0.45, 0.25),
    at('confidential information stored in', 0.45, 0.26),
    at('Global Secure Access', 0.45, 0.4),
    at('Apo Background Activity', 0.88, 0.1),
  ]);
  assert.deepEqual(s.dialogs.map((d) => d.kind), ['permission prompt', 'keychain or password sheet', 'sign-in window']);
  assert.equal(s.notifications.length, 1);
  const v = verdict({ screen: s, actions: [], me: 'a' });
  assert.equal(v.clear, false);
});

test("Apple's code prompt and the lines beside it are not clutter", () => {
  const s = readScreen([at('Apple Account Sign In Requested', 0.45, 0.3), at('Allow', 0.5, 0.36), at("Don't Allow", 0.42, 0.36), at('123 456', 0.47, 0.33)]);
  assert.equal(s.dialogs.length, 0);
  assert.equal(s.codePrompt.length, 1);
  assert.equal(verdict({ screen: s, actions: [], me: 'a' }).clear, true);
});

test('an empty or uncertain read is unknown even when other text is legible', () => {
  const desktop = at('Documents and Projects', 0.1, 0.2);
  const uncertain = { ...at('blurred text', 0.45, 0.4), confidence: 0.3 };
  const tiny = { ...at('devicea on local nataorka?', 0.45, 0.4), pixelWidth: 83, confidence: 1 };
  for (const lines of [null, [], ['  '], ['...'], [at('File Edit View', 0.1, 0.01)], [{ ...desktop, incomplete: true }], [desktop, uncertain], [desktop, tiny]]) {
    const v = verdict({ screen: readScreen(lines) });
    assert.equal(v.clear, null, JSON.stringify(lines));
    assert.ok(v.reasons.length);
  }
  for (const text of ['Deny', 'App Background Activity']) {
    assert.equal(verdict({ screen: readScreen([uncertain, at(text, 0.5, 0.4)]) }).clear, false);
  }
  const reduced = { width: 1280, height: 720, real: { width: 2560, height: 1440 } };
  assert.equal(verdict({ screen: readScreen([desktop], reduced) }).clear, null);
  assert.equal(verdict({ screen: readScreen([at("Don't Allow", 0.4, 0.5)], reduced) }).clear, false);
  assert.equal(verdict({ screen: readScreen([desktop], { ...reduced, real: { width: 1280, height: 720 } }) }).clear, true);
});

test('a direct JPEG smaller than the current video source cannot prove the screen clear', async () => {
  const image = fakeJpeg(1280, 720);
  let warm = false;
  let resolution = { width: 2560, height: 1440 };
  const h = driver(directTransport({
    warm: async () => { warm = true; return { close: () => { warm = false; } }; },
    raw: async () => ({ status: 200, body: image }),
    streamer: async () => warm ? { streamer: { source: { resolution } } } : null,
  }));
  const shot = await h.screenshot({ maxWidth: 3840 });
  assert.equal(verdict({ screen: readScreen(['Documents'], shot) }).clear, null);
  assert.deepEqual(shot.real, resolution);
  assert.deepEqual([shot.width, shot.height], [1280, 720]);
  resolution = { width: 1280, height: 720 };
  assert.equal(verdict({ screen: readScreen(['Documents'], await h.screenshot()) }).clear, true);
  resolution = null;
  assert.deepEqual((await h.screenshot()).real, { width: 1280, height: 720 });
});

test('a partial permission question leaves the screen unknown, unlike an ordinary Allow label', () => {
  const desktop = at('Documents and Projects', 0.1, 0.2);
  const check = (text) => verdict({ screen: readScreen([desktop, at(text, 0.45, 0.4)]) }).clear;
  assert.equal(check('Allow ‘Example’ to find'), null);
  assert.equal(check('Allow Example to access'), null);
  assert.equal(check('Allow'), true);
  assert.equal(check('Allow Example to find devices on local networks?'), false);
});

test("the driver logs each action with its actor and never the typed text; another actor's recent action means hold off", async () => {
  const file = logFile();
  const t = { via: 'fake', screenshot: async () => ({ image: Buffer.alloc(0) }), size: async () => [100, 100], click: async () => {}, move: async () => {}, type: async () => {}, key: async () => {}, scroll: async () => {}, button: async () => {} };
  const now = Date.parse('2026-12-22T21:00:00Z');
  const log = (mac, action, detail) => recordAction(mac, action, detail, { file, now, actor: 'lane-a' });
  const d = driver(t, { mac: 'mini', log });
  await d.type('hello there');
  await d.key('cmd+w');
  const lines = fs.readFileSync(file, 'utf8');
  assert.ok(!lines.includes('hello'));
  const acts = readActions({ file, mac: 'mini' });
  assert.deepEqual(acts.map((a) => [a.action, a.actor, a.chars]), [['type', 'lane-a', 11], ['key', 'lane-a', undefined]]);
  assert.equal(readActions({ file, mac: 'studio' }).length, 0);

  const screen = readScreen(['Documents and Projects']);
  const mine = verdict({ screen, actions: acts, me: 'lane-a', now: now + 1000 });
  assert.equal(mine.clear, true);
  assert.equal(mine.actors[0].mine, true);
  for (const reading of [screen, readScreen([])]) {
    const other = verdict({ screen: reading, actions: acts, me: 'lane-b', now: now + 60000 });
    assert.equal(other.clear, false);
    assert.equal(other.hold_until, '2026-12-22T21:05:00.000Z');
  }
  assert.equal(verdict({ screen, actions: acts, me: 'lane-b', now: now + 6 * 60000 }).clear, true);
});

test('the actor comes from the session the harness names', () => {
  assert.equal(actorOf({ HOUSESITTER_ACTOR: 'slugger' }), 'slugger');
  assert.equal(actorOf({ COPILOT_AGENT_SESSION_ID: 'abc' }), 'copilot:abc');
  assert.equal(actorOf({}, 42), 'pid:42');
});

test('two readings of one line keep the longer', () => {
  const m = mergeReadings([at('MacTunnal', 0.45, 0.25), at('MacTunnelExtension wants to use your', 0.45, 0.25), at('Deny', 0.52, 0.35)]);
  assert.deepEqual(m.map((l) => l.text), ['MacTunnelExtension wants to use your', 'Deny']);
});

test('overlapping reads retain blockers and uncertainty without counting the same prompt twice', () => {
  const line = (text) => at(text, 0.45, 0.25);
  const check = (...others) => verdict({ screen: readScreen(mergeReadings([line('Documents and Projects'), ...others])) });
  const prompt = check(line("Don't Allow"), line("Don't Allow"));
  assert.equal(prompt.clear, false);
  assert.deepEqual(prompt.dialogs.map((d) => d.text), ["Don't Allow"]);
  assert.equal(check(line('Clear All')).notifications, 1);
  assert.equal(check({ ...line('Projects'), confidence: 0.3 }).clear, null);
  assert.equal(check(line('Projects')).clear, true);
  const conflict = mergeReadings([line('Example wants to use the microphone'), line('Sign In Requested')]);
  assert.equal(verdict({ screen: readScreen(conflict) }).clear, false);
});

test('visionText asks macOS for each part of the picture once, and is null when it cannot read', () => {
  let asked;
  const run = (_cmd, args) => { asked = args; return { status: 0, stdout: JSON.stringify([at('Deny', 0.52, 0.35), at('Deny', 0.52, 0.35)]) }; };
  assert.deepEqual(visionText('/shot.jpg', { run, platform: 'darwin' }).map((l) => l.text), ['Deny']);
  assert.equal(asked.at(-2), '/shot.jpg');
  assert.equal(JSON.parse(asked.at(-1)).length, 10);
  assert.equal(visionText('/shot.jpg', { run: () => ({ status: 1, stdout: '' }), platform: 'darwin' }), null);
  assert.equal(visionText('/shot.jpg', { run, platform: 'linux' }), null);
});

// Only the sitter is a stand-in: the CLI requests a picture through the real outbox transport.
function screenClear(image) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-clear-'));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ macs: { mock: {} } }));
  fs.writeFileSync(path.join(dir, 'source.jpg'), image);
  const loader = `
    import fs from 'node:fs';
    import { outboxTransport, registerTransport, shrinkJpeg } from ${JSON.stringify(new URL('../src/hands.mjs', import.meta.url).href)};
    registerTransport('outbox', ({ name }) => outboxTransport(name, { send: async (op, args) => {
      fs.appendFileSync('request.json', JSON.stringify({ op, args }));
      const jpg = shrinkJpeg(fs.readFileSync('source.jpg'), args.width);
      return { ok: true, result: { frame: 'f2.123.cells.live.tag', real: { width: 2560, height: 1440 } },
        files: { 'mock.screen.jpg.b64': jpg.toString('base64') } };
    } }));
  `;
  const bin = fileURLToPath(new URL('../bin/housesitter.mjs', import.meta.url));
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(loader)}`, bin, 'screen-clear', 'mock', '--json'], {
    cwd: dir, env: { ...process.env, HOUSESITTER_CONFIG: config }, encoding: 'utf8', timeout: 60000,
  });
  assert.ifError(r.error);
  assert.ok(r.stdout, r.stderr);
  return { status: r.status, result: JSON.parse(r.stdout), request: JSON.parse(fs.readFileSync(path.join(dir, 'request.json'))) };
}

test('screen-clear requests the largest passive frame and returns unknown for a blank picture', () => {
  const { request, result, status } = screenClear(fakeJpeg(2560, 1440));
  assert.deepEqual(request, { op: 'observe_screen', args: { width: 3840, expected_mac: 'mock' } });
  assert.deepEqual(imageSize(fs.readFileSync(result.file)), { width: 2560, height: 1440 });
  assert.equal(result.clear, null);
  assert.equal(status, 1);
});

test('screen-clear reads a drawn permission prompt at 2560x1440 with Vision', { skip: process.platform !== 'darwin' }, () => {
  const draw = fileURLToPath(new URL('./fixtures/draw-screen.js', import.meta.url));
  const file = path.join(os.tmpdir(), 'drawing.jpg');
  const picture = (size, part = 'full') => {
    execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', draw, file, String(size), part]);
    return fs.readFileSync(file);
  };
  const native = picture(13);
  const prompt = screenClear(native);
  assert.deepEqual(imageSize(fs.readFileSync(prompt.result.file)), { width: 2560, height: 1440 });
  assert.equal(prompt.result.clear, false);
  assert.equal(prompt.status, 2);
  assert.equal(prompt.result.read_with, 'macOS Vision');
  assert.ok(prompt.result.dialogs.some((d) => d.kind === 'permission prompt'));
  const partial = screenClear(picture(13, 'heading'));
  assert.equal(partial.result.clear, null);
  assert.equal(partial.status, 1);

  // A saved preview has no record of the original dimensions. Vision may still recover a dialog.
  fs.writeFileSync(file, shrinkJpeg(native, 1280));
  assert.deepEqual(imageSize(fs.readFileSync(file)), { width: 1280, height: 720 });
  const lines = visionText(file);
  assert.ok(lines.some((l) => /Documents/.test(l.text)));
  const preview = verdict({ screen: readScreen(lines) });
  assert.equal(preview.clear, preview.dialogs.length ? false : null);

  const clear = picture(0);
  const desktop = screenClear(clear);
  assert.equal(desktop.result.clear, true);
  assert.equal(desktop.status, 0);
  const reduced = screenClear(shrinkJpeg(clear, 1280));
  assert.equal(reduced.result.clear, null);
  assert.equal(reduced.status, 1);
  const tiny = screenClear(picture(5));
  assert.equal(tiny.result.read_with, 'macOS Vision');
  assert.equal(tiny.result.clear, tiny.result.dialogs.length ? false : null);
  assert.equal(tiny.status, tiny.result.dialogs.length ? 2 : 1);
});

// A picture with one word in its top left corner: read for real, on a Mac, and found where it is.
test('visionText finds a word where it is', { skip: process.platform !== 'darwin' }, () => {
  const [word] = visionText(new URL('./fixtures/top-left-word.png', import.meta.url).pathname);
  assert.equal(word.text, 'Continue');
  assert.ok(word.x < 0.1 && word.y < 0.1, JSON.stringify(word));
});

test('blueAt tells a switch that is on from plain background, and from a picture it cannot read', { skip: process.platform !== 'darwin' }, () => {
  const file = new URL('./fixtures/blue-switch.png', import.meta.url).pathname;
  assert.ok(blueAt(file, [0.25, 0.5]) > 0.5);
  assert.equal(blueAt(file, [0.75, 0.5]), 0);
  assert.equal(blueAt('/no/such/picture.png', [0.25, 0.5]), null);
});
