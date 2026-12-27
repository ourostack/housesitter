// When idle sessions' logs get compressed, and the whole stage on made-up sessions. test_log_swap.py tests the swap itself.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Disk from '../src/disk-prune.mjs';
import { compressIdleSessions } from '../src/compress-sessions.mjs';

const old = new Date(Date.now() - 30 * 86400000), TEXT = '{"type":"note","text":"made up"}\n'.repeat(5000);

function fixture() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'compress-'))), state = path.join(home, 'state'), root = path.join(home, '.copilot', 'session-state');
  const log = path.join(root, 'one', 'events.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.mkdirSync(state);
  fs.writeFileSync(log, TEXT);
  for (const f of [log, path.dirname(log)]) fs.utimesSync(f, old, old);
  return { home, state, root, log };
}

async function plan(f, over = {}) {
  const jobs = [];
  const res = await compressIdleSessions({ on: true, dry: false, state: f.state, root: f.root, until: Date.now() + 60000, platform: 'darwin', run: async (j) => { jobs.push(j); return { compressed: 1, bytes: 2 ** 30, done: true }; }, ...over });
  return { res, jobs };
}

test('compressing idle sessions is off unless the config says true', async () => {
  for (const c of [{}, { compress_idle_sessions: false }, { compress_idle_sessions: 'yes' }]) assert.ok(!{ ...Disk.DP, ...Disk.diskPruneSettings(c) }.compressIdleSessions);
  assert.equal(Disk.diskPruneSettings({ compress_idle_sessions: true }).compressIdleSessions, true);
  const f = fixture();
  for (const over of [{ on: false }, { platform: 'linux' }, { root: path.join(f.home, 'none') }]) assert.deepEqual(await plan(f, over), { res: null, jobs: [] });
  assert.match((await plan(f)).res.message, /compressed the logs of 1 idle sessions \(1\.0 GiB smaller\)/);
});

test('an interrupted run is finished even when it has been turned off, and a dry run never does', async () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.state, 'compress-sessions'));
  fs.writeFileSync(path.join(f.state, 'compress-sessions', 'journal.json'), '[]');
  const { jobs } = await plan(f, { on: false });
  assert.deepEqual([jobs.length, jobs[0].root], [1, undefined]);
  assert.equal((await plan(f, { on: false, dry: true })).res, null);
});

test('the disk pass compresses them for real, and leaves every byte and date as it was', { skip: process.platform !== 'darwin' }, async () => {
  const f = fixture();
  const real = Disk.realDiskDeps({ home: f.home, state: f.state, repoRoots: [path.join(f.home, 'code')], claudeTmp: path.join(f.home, 'none'), copilotHome: path.join(f.home, '.copilot') });
  const rows = [];
  let data = {};
  const deps = {
    now: () => Date.now(), usage: () => ({ free: 800 * 2 ** 30, size: 1000 * 2 ** 30 }), readState: () => data, writeState: (s) => { data = s; }, passLog: (r) => rows.push(r),
    appWorktrees: () => new Set(), liveSessions: () => new Set(), histories: () => [], worktrees: () => [], caches: () => [], scratch: () => [], deadSessions: () => [], clones: () => [], tell: async () => {},
    compressSessions: (o) => real.compressSessions(o),
  };
  const run = (t, opts = {}) => Disk.pass({ t: { retainEvery: 0, ...t }, ...opts }, deps, () => {});
  const was = fs.statSync(f.log);
  assert.equal((await run({})).sessionLogs, undefined);
  assert.equal((await run({ compressIdleSessions: true, safeMode: true })).sessionLogs, undefined);
  assert.equal((await run({ compressIdleSessions: true }, { dry_run: true })).sessionLogs.compressed, 1);
  assert.equal(fs.statSync(f.log).ino, was.ino);
  const got = await run({ compressIdleSessions: true });
  assert.equal(got.sessionLogs.compressed, 1, JSON.stringify(got.sessionLogs));
  assert.equal(got.reclaimedBytes ?? 0, 0);
  const now = fs.statSync(f.log);
  assert.ok(now.blocks < was.blocks / 2);
  assert.deepEqual([now.mtimeMs, now.mode, fs.readFileSync(f.log, 'utf8') === TEXT], [was.mtimeMs, was.mode, true]);
  assert.equal(rows.at(-1).sessionLogs.compressed, 1);
  assert.equal((await run({ compressIdleSessions: true })).sessionLogs.compressed, 0);
});
