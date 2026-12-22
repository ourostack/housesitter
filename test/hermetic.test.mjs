// The suite is hermetic: every Node test file runs in a fresh temporary home, and a write under the real home is refused
// and fails the run. These guard that, so a test can never again write fixture sessions into a real Mac's Shepherd state
// (as size-cap.test.mjs did on 2026-12-21, through resume()'s fallback to the real state folder).
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir as shepherdStateDir } from '@ouro.bot/shepherd';
import { stateDir as restartStateDir, configPath as restartConfigPath } from '../src/copilot-app.mjs';
import { stateDir as appleStateDir } from '../src/apple-account.mjs';
import { configPath } from '../src/config.mjs';
import { releasesRoot } from '../src/deploy.mjs';
import { realHomes, realWrites, sandbox, underRealHome } from './setup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const firstImport = (f) => fs.readFileSync(f, 'utf8').split('\n').find((l) => l.startsWith('import ')) ?? '';

test('every Node test file imports the shared setup before anything else', () => {
  const files = fs.readdirSync(here).filter((f) => f.endsWith('.test.mjs')).map((f) => path.join(here, f));
  const ax = fs.readdirSync(path.join(here, 'ax')).filter((f) => f.endsWith('.node-test.mts')).map((f) => path.join(here, 'ax', f));
  assert.ok(files.length > 40 && ax.length > 0);
  const missing = [
    ...files.filter((f) => !/^import '\.\/setup\.mjs';$/.test(firstImport(f))),
    ...ax.filter((f) => !/^import ["']\.\.\/setup\.mjs["'];$/.test(firstImport(f))),
  ].map((f) => path.relative(here, f));
  assert.deepEqual(missing, [], 'their first import must be the setup');
});

test('every Python test file imports the hermetic module before anything else', () => {
  const files = fs.readdirSync(here).filter((f) => /^test_.*\.py$/.test(f));
  assert.ok(files.length > 3);
  const first = (f) => fs.readFileSync(path.join(here, f), 'utf8').split('\n').find((l) => /^(import|from) /.test(l)) ?? '';
  assert.deepEqual(files.filter((f) => !/^from hermetic import tearDownModule\b/.test(first(f))), [], 'their first import must be hermetic');
});

test("home, temp, XDG, Housesitter's and Shepherd's state folders all sit in a fresh sandbox; no inherited setting leaks in", () => {
  const paths = [
    os.homedir(), os.tmpdir(), process.env.XDG_CONFIG_HOME, process.env.XDG_STATE_HOME, process.env.XDG_CACHE_HOME, process.env.XDG_DATA_HOME,
    shepherdStateDir(), restartStateDir(), restartConfigPath(), appleStateDir(), configPath(), releasesRoot(),
  ];
  for (const p of paths) assert.ok(inside(p, sandbox), `${p} is in the sandbox`);
  assert.ok(!realHomes.some((h) => inside(h, sandbox)), 'the sandbox is not the real home');
  assert.deepEqual(Object.keys(process.env).filter((k) => /^(HOUSESITTER_|SHEPHERD_|DESK_|GIT_|npm_config_)/i.test(k)), []);
});

test('a write under the real Shepherd state folder is refused, even when the caller swallows the error, and is recorded', async () => {
  const realState = path.join(realHomes[0], 'Library', 'Caches', 'shepherd');
  const file = path.join(realState, 'hermetic-guard.json');
  assert.ok(underRealHome(file));
  const before = realWrites.length;
  assert.throws(() => fs.mkdirSync(realState, { recursive: true }), /real home/);
  assert.throws(() => fs.writeFileSync(file, '{}'), /real home/);
  await assert.rejects(fs.promises.writeFile(file, '{}'), /real home/);
  try { fs.appendFileSync(file, '{}'); } catch { /* swallowed, as resume()'s record write does */ }
  assert.equal(fs.existsSync(file), false);
  assert.equal(realWrites.length, before + 4);
  realWrites.splice(before);
});
