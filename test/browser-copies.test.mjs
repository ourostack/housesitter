import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { buildSweep, buildSweepSummary, realDiskDeps } from '../src/disk-prune.mjs';

const MIB = 1048576, GIB = 1024 * MIB, NOW = Date.now();

function fixture(over = {}) {
  const removed = [], lines = [];
  let free = 100 * GIB, row;
  const deps = {
    now: () => NOW, usage: () => ({ free, size: 200 * GIB }),
    readSweep: () => ({}), writeSweep: () => {}, sweepLog: (x) => { row = x; },
    buildOutputs: () => [{ dir: '/build/target', standalone: true }],
    buildCommands: () => [], quietSince: () => true, openFresh: () => false,
    leakedClones: () => ['/X/browser.code_sign_clone/code_sign_clone.old'],
    mtimeOf: () => NOW - 7200000, cloneOpenSnapshot: () => () => false,
    size: () => 100 * MIB,
    browserSpace: () => ({ device: 1, free }),
    remove: (dir) => { removed.push(dir); free += dir === '/build/target' ? 100 * MIB : MIB / 2; },
    ...over,
  };
  return { deps, removed, lines, row: () => row, run: (opts = {}) => buildSweep(opts, deps, (s) => lines.push(s)) };
}

test('build-sweep takes substantive output before shared browser copies and counts only their observed return', async () => {
  const f = fixture();
  const r = await f.run();
  assert.deepEqual(f.removed, ['/build/target', '/X/browser.code_sign_clone/code_sign_clone.old']);
  assert.equal(r.freed, 100.5 * MIB);
  assert.equal(r.freed, r.free_after - r.free_before);
  assert.equal(r.removed[1].allocated_bytes, 100 * MIB);
  assert.equal(r.removed[1].bytes, MIB / 2);
  assert.equal(f.row().freed, r.freed);
  assert.match(buildSweepSummary(r), /observed disk gain.*other disk activity/);
});

test('browser copies run after enabled temp and idle-agent work, without changing their order', async () => {
  const f = fixture({
    idle: () => ({
      processes: () => [], folders: () => [], tempFolders: () => [],
    }),
  });
  const seen = [];
  f.deps.idle = () => { seen.push('idle'); return { processes: () => [], folders: () => [], tempFolders: () => [] }; };
  f.deps.leakedClones = () => { seen.push('browser'); return []; };
  await f.run({ dry_run: true, t: { idleAgents: true } });
  assert.ok(seen.indexOf('browser') > seen.lastIndexOf('idle'));
});

test('dry-run keeps shared allocation separate and does not claim it as reclaimable', async () => {
  const f = fixture({ buildOutputs: () => [], browserSpace: () => { throw new Error('dry run must not sample a deletion'); } });
  const r = await f.run({ dry_run: true });
  assert.deepEqual(f.removed, []);
  assert.equal(r.freed, 0);
  assert.equal(r.removed[0].allocated_bytes, 100 * MIB);
  assert.match(buildSweepSummary(r), /reclaimable space unknown.*excluded/);
  assert.match(f.lines.join('\n'), /APFS blocks may be shared/);
});

test('browser-copy accounting bounds positive noise and never counts a free-space loss', async () => {
  for (const [gain, expected] of [[-MIB, 0], [200 * MIB, 100 * MIB], [0, 0]]) {
    let calls = 0;
    const f = fixture({ buildOutputs: () => [], browserSpace: () => ({ device: 1, free: GIB + (calls++ ? gain : 0) }) });
    const r = await f.run();
    assert.equal(r.freed, expected);
    assert.match(buildSweepSummary(r), /affected by other disk activity/);
  }
});

test('a browser copy that could not be measured in time waits, and is never reported at part of its size', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-copy-time-')), dir = path.join(home, 'code_sign_clone.old'), real = realDiskDeps({ home, state: path.join(home, 'st') });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'binary'), randomBytes(MIB));
  let slow = true;
  const f = fixture({
    buildOutputs: () => [], leakedClones: () => [dir], size: real.size, endBy: real.endBy, timeUp: real.timeUp,
    cloneOpenSnapshot: () => { if (slow) real.endBy(Date.now() - GIB); return () => false; },
  });
  for (const dry_run of [true, false]) {
    const r = await f.run({ dry_run });
    assert.deepEqual([r.removed, r.freed, f.removed], [[], 0, []]);
    assert.ok(Object.keys(r.kept).some((k) => /browser copy: out of time/.test(k)), JSON.stringify(r.kept));
  }
  slow = false;
  const r = await f.run();
  assert.deepEqual(f.removed, [dir]); assert.ok(r.removed[0].allocated_bytes >= MIB); assert.equal(r.freed, MIB / 2);
});

test('uncertain samples and failed removals never become success-shaped freed bytes', async () => {
  for (const problem of ['before', 'after', 'device', 'remove', 'invalid']) {
    let calls = 0;
    const f = fixture({
      buildOutputs: () => [],
      browserSpace: () => {
        calls++;
        if (problem === 'before' || (problem === 'after' && calls === 2)) throw new Error('sample denied');
        return { device: problem === 'device' ? calls : 1, free: problem === 'invalid' ? NaN : GIB + calls * MIB };
      },
    });
    if (problem === 'remove') f.deps.remove = () => { throw new Error('remove denied'); };
    const r = await f.run();
    assert.equal(r.freed, 0, problem);
    assert.match(f.lines.join('\n'), /try housesitter build-sweep --dry-run/, problem);
    assert.equal(r.removed.length, ['after', 'device'].includes(problem) ? 1 : 0, problem);
    if (r.removed.length) assert.equal(r.removed[0].unmeasured, true);
  }
});

test('browser-copy age, open-file, margin and deadline gates still prevent removal', async () => {
  const candidates = ['old', 'open', 'recent'].map((n) => `/X/browser.code_sign_clone/code_sign_clone.${n}`);
  const f = fixture({
    buildOutputs: () => [], leakedClones: () => candidates,
    mtimeOf: (dir) => NOW - (dir.endsWith('recent') ? 60000 : 7200000),
    cloneOpenSnapshot: () => (dir) => dir.endsWith('open'),
  });
  const r = await f.run();
  assert.deepEqual(f.removed, [candidates[0]]);
  assert.equal(r.kept['browser copy: a browser has it open'], 1);
  assert.equal(r.kept['browser copy: it changed within 1 h'], 1);
  const atMargin = fixture({ caches: () => [], usage: () => ({ free: 100 * GIB, size: 200 * GIB }) });
  let free = 100 * GIB;
  atMargin.deps.usage = () => ({ free, size: 200 * GIB });
  atMargin.deps.remove = (dir) => { atMargin.removed.push(dir); free = 120 * GIB; };
  await atMargin.run({ if_due: true, t: { floor: 101 * GIB, margin: GIB } });
  assert.deepEqual(atMargin.removed, ['/build/target']);
  const expired = fixture({ buildOutputs: () => [] });
  let clock = 0;
  let stopped;
  const original = Date.now;
  Date.now = () => clock += 1000;
  try { stopped = await expired.run({ dry_run: true, t: { buildOutputBudget: 1, buildSweepStage: 1 } }); } finally { Date.now = original; }
  assert.equal(stopped.kept['browser copy: out of time; it waits for the next run'], 1);
  assert.deepEqual(stopped.removed, []);
  assert.deepEqual(expired.removed, []);
});

test('browser copies still have their share of time when build output used the whole budget', async () => {
  const f = fixture(), remove = f.deps.remove;
  let clock = NOW;
  f.deps.remove = (dir) => { remove(dir); if (dir === '/build/target') clock += 2000; };
  const original = Date.now;
  Date.now = () => clock;
  try { await f.run({ t: { buildOutputBudget: 1000 } }); } finally { Date.now = original; }
  assert.deepEqual(f.removed, ['/build/target', '/X/browser.code_sign_clone/code_sign_clone.old']);
});

test('real APFS browser clones report disk gain, including the last owner, with independent controls', { skip: process.platform !== 'darwin', timeout: 90000 }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hs-browser-copies-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), tmp = path.join(root, 'T');
  fs.mkdirSync(home); fs.mkdirSync(tmp);
  const parent = path.join(root, 'X', 'test.browser.code_sign_clone');
  fs.mkdirSync(parent, { recursive: true });
  const real = realDiskDeps({ home, volume: root, userTmp: tmp, tempRoots: [], repoRoots: [], laneRoots: [], colimaJobDirs: [], env: {} });
  const size = 64 * MIB, tolerance = 8 * MIB, old = new Date(Date.now() - 3 * 86400000);
  const free = () => { const s = fs.statfsSync(root); return s.bavail * s.bsize; };
  const put = (file) => { fs.writeFileSync(file, randomBytes(size)); const fd = fs.openSync(file, 'r+'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };
  const copy = (name, source) => {
    const dir = path.join(parent, `code_sign_clone.${name}`);
    fs.mkdirSync(dir);
    // Node refuses COPYFILE_FICLONE_FORCE on macOS (ENOSYS); cloneCost below catches cp falling back to a full copy.
    execFileSync('/bin/cp', ['-c', source, path.join(dir, 'binary')]);
    fs.utimesSync(dir, old, old);
    return dir;
  };
  const original = path.join(root, 'original');
  put(original);
  const beforeClones = free();
  const shared = [0, 1, 2].map((n) => copy(`shared-${n}`, original));
  const cloneCost = beforeClones - free();
  assert.ok(Math.abs(cloneCost) < tolerance, `forced clones used ${cloneCost} bytes, not ${3 * size}`);
  const opened = copy('open', original), recent = copy('recent', original);
  fs.utimesSync(recent, new Date(), new Date());
  const last = copy('last-0', original);
  put(path.join(last, 'binary'));
  const lastCopies = [1, 2].map((n) => copy(`last-${n}`, path.join(last, 'binary')));
  fs.utimesSync(last, old, old);
  const independent = path.join(parent, 'code_sign_clone.independent');
  fs.mkdirSync(independent); put(path.join(independent, 'binary')); fs.utimesSync(independent, old, old);
  const build = path.join(root, 'target');
  fs.mkdirSync(build); put(path.join(build, 'output')); fs.utimesSync(path.join(build, 'output'), old, old); fs.utimesSync(build, old, old);
  const keptFd = fs.openSync(path.join(opened, 'binary'), 'r');
  t.after(() => fs.closeSync(keptFd));
  const lines = [], order = [];
  const deps = {
    ...real, buildOutputs: () => [{ dir: build, standalone: true }], buildCommands: () => [],
    remove: (dir) => { assert.ok(dir.startsWith(root + path.sep)); order.push(dir); real.remove(dir); },
  };
  assert.deepEqual(new Set(real.leakedClones({ own: true })), new Set([...shared, opened, recent, last, ...lastCopies, independent]));
  const preview = await buildSweep({ dry_run: true }, deps, (line) => lines.push(line));
  assert.equal(preview.removed.filter((x) => x.browser_copy).every((x) => x.bytes === 0 && x.allocated_bytes >= size), true);
  assert.match(buildSweepSummary(preview), /reclaimable space unknown/);
  assert.equal(order.length, 0);
  const before = free();
  const r = await buildSweep({}, deps, (line) => lines.push(line));
  const gain = free() - before;
  const browserRows = r.removed.filter((x) => x.browser_copy);
  const sharedReturn = browserRows.filter((x) => shared.includes(x.dir)).reduce((n, x) => n + x.bytes, 0);
  const lastReturn = browserRows.filter((x) => [last, ...lastCopies].includes(x.dir)).reduce((n, x) => n + x.bytes, 0);
  const controlReturn = browserRows.find((x) => x.dir === independent)?.bytes;
  assert.equal(order[0], build, 'substantial output was removed before near-zero-return copies');
  assert.ok(sharedReturn < tolerance, `shared copies reported ${sharedReturn}`);
  assert.ok(Math.abs(lastReturn - size) < tolerance, `last owner reported ${lastReturn}`);
  assert.ok(Math.abs(controlReturn - size) < tolerance, `independent control reported ${controlReturn}`);
  assert.ok(Math.abs(r.freed - gain) < tolerance, `reported ${r.freed}, observed ${gain}`);
  assert.ok(Math.abs(gain - 3 * size) < tolerance, `expected build + last owner + independent control, observed ${gain}`);
  for (const file of [original, path.join(opened, 'binary'), path.join(recent, 'binary')]) assert.equal(fs.statSync(file).size, size);
  assert.equal(r.kept['browser copy: a browser has it open'], 1);
  assert.equal(r.kept['browser copy: it changed within 1 h'], 1);
  const proof = { allocated_shared: shared.length * size, clone_creation_cost: cloneCost, shared_return: sharedReturn, last_owner_return: lastReturn, independent_return: controlReturn, reported_freed: r.freed, actual_gain: gain, tolerance };
  t.diagnostic(JSON.stringify(proof));
});
