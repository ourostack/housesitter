// The screen-clear check: what the read text says is on screen, and who acted on it, from the action log.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { actorOf, mergeReadings, readActions, readScreen, recordAction, verdict, visionText } from '../src/screen-clear.mjs';
import { driver } from '../src/hands.mjs';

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

test('unread text is never clear by default', () => {
  assert.equal(verdict({ screen: readScreen(null), actions: [], me: 'a' }).clear, null);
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

  const mine = verdict({ screen: readScreen([]), actions: acts, me: 'lane-a', now: now + 1000 });
  assert.equal(mine.clear, true);
  assert.equal(mine.actors[0].mine, true);
  const other = verdict({ screen: readScreen([]), actions: acts, me: 'lane-b', now: now + 60000 });
  assert.equal(other.clear, false);
  assert.equal(other.hold_until, '2026-12-22T21:05:00.000Z');
  assert.equal(verdict({ screen: readScreen([]), actions: acts, me: 'lane-b', now: now + 6 * 60000 }).clear, true);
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

test('visionText: a tile sips hands back whole is retried one pixel in, then left out, never read as the tile', () => {
  const sizes = new Map();
  const offsets = [];
  let osa;
  const run = (cmd, args) => {
    if (cmd === '/usr/bin/osascript') { osa = args; return { status: 0, stdout: '' }; }
    if (args[0] === '-g') { const [w, h] = sizes.get(args.at(-1)) || [1280, 720]; return { status: 0, stdout: `pixelWidth: ${w}\npixelHeight: ${h}\n` }; }
    if (args.includes('--cropOffset')) {
      const [h, w] = [Number(args[args.indexOf('-c') + 1]), Number(args[args.indexOf('-c') + 2])];
      const [oy, ox] = [args[args.indexOf('--cropOffset') + 1], args[args.indexOf('--cropOffset') + 2]];
      const whole = oy === '360' && (ox === '0' || ox === '1');
      offsets.push(`${oy},${ox}`);
      sizes.set(args.at(-1), whole ? [1280, 720] : [w, h]);
    }
    return { status: 0, stdout: '' };
  };
  visionText('/shot.jpg', { run, platform: 'darwin' });
  const tiles = [];
  for (let k = 9; k + 4 < osa.length; k += 5) tiles.push(osa.slice(k + 1, k + 3).join(','));
  assert.ok(offsets.includes('360,1'), 'retried one pixel in');
  assert.equal(tiles.length, 8, 'the whole frame is not read as the bottom-left tile');
  assert.ok(!tiles.includes('0,0.5'));
});
