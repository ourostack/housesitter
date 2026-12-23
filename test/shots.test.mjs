import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KEEP_MS, saveShot, sweepShots } from '../src/shots.mjs';

test('a saved picture of a screen is deleted soon after, and nothing else in the folder is', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-shots-')), 'housesitter');
  sweepShots({ dir }); // no folder yet
  const first = saveShot('mini', Buffer.from('a'), { dir });
  fs.writeFileSync(path.join(dir, 'mine.jpg'), 'x');
  const taken = fs.statSync(first).mtimeMs;
  sweepShots({ dir, now: taken + KEEP_MS - 1000 });
  assert.ok(fs.existsSync(first), 'whoever asked still has time to read it');
  const second = saveShot('studio', Buffer.from('b'), { dir, now: taken + KEEP_MS + 1000 });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['mine.jpg', path.basename(second)]);
  fs.rmSync(path.dirname(dir), { recursive: true });
});
