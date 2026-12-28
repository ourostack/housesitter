// Which worktrees get their identical files shared, and the whole stage on a made-up repository. test_share_files.py
// tests the swap itself.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Disk from '../src/disk-prune.mjs';
import { shareWorktreeFiles, SHARE } from '../src/share-files.mjs';

const DAY = 86400000, now = Date.now(), old = new Date(now - 30 * DAY);
const env = { HOME: os.homedir(), PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'F', GIT_AUTHOR_EMAIL: 'f@example.invalid', GIT_COMMITTER_NAME: 'F', GIT_COMMITTER_EMAIL: 'f@example.invalid' };

function fixture(names = ['one', 'two']) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-')));
  const home = path.join(root, 'home'), repo = path.join(home, 'code', 'repo'), state = path.join(home, 'state');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(state);
  const git = (cwd, ...a) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...a], { cwd, env, encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'big'), randomBytes(50000));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'x');
  const dirs = names.map((n) => path.join(home, 'code', n));
  for (const d of dirs) git(repo, 'worktree', 'add', '-q', '--detach', d);
  const age = (d) => { // everything that says when the worktree was last used
    const g = git(d, 'rev-parse', '--absolute-git-dir');
    if (fs.existsSync(path.join(g, 'logs'))) fs.rmSync(path.join(g, 'logs'), { recursive: true });
    for (const f of [path.join(d, 'big'), path.join(d, '.git'), path.join(g, 'index'), path.join(g, 'HEAD')]) fs.utimesSync(f, old, old);
  };
  return { root, home, repo, state, dirs, git, age };
}

// The stage with a stand-in for the helper: which jobs would run?
async function plan(f, over = {}) {
  const jobs = [], saved = [];
  const res = await shareWorktreeFiles({
    on: true, dry: false, state: f.state, until: Date.now() + 60000, platform: 'darwin', advance: (s) => saved.push(s), held: () => false,
    commonDirs: () => [path.join(f.repo, '.git')], activity: Disk.gitActivity, run: async (job) => { jobs.push(job); return { done: true, shared: 2, bytes: 100, left: {}, kept: [], recovered: 0 }; }, ...over,
  });
  return { res, jobs, saved, dirs: jobs.map((j) => j.dir) };
}

test('sharing worktree files is off unless the config says true', async () => {
  for (const c of [{}, { share_worktree_files: false }, { share_worktree_files: 'yes' }]) assert.ok(!{ ...Disk.DP, ...Disk.diskPruneSettings(c) }.shareWorktreeFiles);
  assert.equal(Disk.diskPruneSettings({ share_worktree_files: true }).shareWorktreeFiles, true);
  const f = fixture();
  f.dirs.forEach(f.age);
  assert.deepEqual([(await plan(f, { on: false })).res, (await plan(f, { platform: 'linux' })).res], [null, null]);
});

test('only idle, unheld, unlocked linked worktrees are picked, never the main checkout', async () => {
  const f = fixture(['idle', 'recent', 'held', 'locked']);
  for (const d of [f.repo, f.dirs[0], f.dirs[2], f.dirs[3]]) f.age(d);
  f.git(f.repo, 'worktree', 'lock', f.dirs[3]);
  const { jobs, res } = await plan(f, { held: (d) => d === f.dirs[2] });
  assert.deepEqual(jobs.map((j) => j.dir), [f.dirs[0]]);
  assert.equal(jobs[0].refs[0], f.dirs[1], 'the most recently used worktree is compared first');
  assert.equal(jobs[0].refs.length, 4);
  assert.deepEqual([res.worktrees, res.files, res.sharedUpTo], [1, 2, 100]);
});

test('a clone made where a moved worktree was is not a worktree', async () => {
  const f = fixture();
  f.dirs.forEach(f.age);
  fs.renameSync(f.dirs[0], `${f.dirs[0]}-moved`);
  f.git(f.home, 'clone', '-q', f.repo, f.dirs[0]);
  f.age(f.dirs[0]);
  assert.deepEqual((await plan(f)).dirs, [f.dirs[1]]);
});

test('a finished worktree is left until it is used again, and a busy one waits behind the others', async () => {
  const f = fixture();
  f.dirs.forEach(f.age);
  const first = await plan(f, { run: async (j) => (j.dir === f.dirs[0] ? { busy: 'a running process uses it', done: false } : { done: true, shared: 1, bytes: 1 }) });
  assert.deepEqual([first.res.waiting, first.res.busy], [1, { 'a running process uses it': 1 }]);
  const previous = first.saved.at(-1);
  assert.deepEqual((await plan(f, { previous })).dirs, [f.dirs[0]]);
  previous[f.dirs[1]].at = +old - DAY; // Git shows use since then
  previous['/gone'] = { at: 1, done: true };
  const again = await plan(f, { previous });
  assert.deepEqual(again.dirs, [f.dirs[1], f.dirs[0]]);
  assert.ok(!('/gone' in again.saved.at(-1)));
});

test('Git\'s index is refreshed by the pass that finishes a worktree, even if an earlier one did the sharing', async () => {
  const f = fixture(['one']);
  f.dirs.forEach(f.age);
  const part = await plan(f, { run: async () => ({ done: false, shared: 3, bytes: 1 }) });
  const next = await plan(f, { previous: part.saved.at(-1) });
  assert.equal(next.jobs[0].refresh, true);
  assert.ok(!next.saved.at(-1)[f.dirs[0]].refresh);
});

test('an interrupted run is finished even when the setting is off; a dry run saves nothing', async () => {
  const f = fixture();
  f.dirs.forEach(f.age);
  assert.equal((await plan(f, { dry: true })).saved.length, 0);
  fs.mkdirSync(path.join(f.state, 'share-files'));
  fs.writeFileSync(path.join(f.state, 'share-files', 'journal.json'), '[]');
  const { jobs } = await plan(f, { on: false });
  assert.deepEqual([jobs.length, jobs[0].dir], [1, undefined]);
  assert.equal((await plan(f, { on: false, dry: true })).res, null);
});

test('a helper error stops the stage and is said', async () => {
  const f = fixture();
  f.dirs.forEach(f.age);
  const { res } = await plan(f, { run: async () => ({ error: 'boom' }) });
  assert.equal(res.error, 'boom');
  assert.equal(res.waiting, 2);
  assert.match(res.message, /stopped: boom/);
  const dry = (await plan(f, { dry: true, run: async () => ({ error: 'boom' }) })).res;
  assert.match(dry.message, /^the preview is incomplete, it stopped early: boom; /);
  assert.doesNotMatch(dry.message, /would share/, 'a count from a preview that stopped is not an answer');
  assert.deepEqual(Disk.previewErrors({ sharedFiles: dry }), ['identical files: boom']);
});

test('a preview that runs out of time says so; one that finds a worktree in use has still finished', async () => {
  const f = fixture();
  f.dirs.forEach(f.age);
  const late = (await plan(f, { dry: true, run: async () => ({ done: false, late: true, shared: 1, bytes: 1 }) })).res;
  assert.match(late.message, /^the preview is incomplete, it stopped early: time ran out with 2 worktrees/);
  assert.equal(Disk.previewErrors({ sharedFiles: late }).length, 1);
  const never = (await plan(f, { dry: true, until: Date.now() - 1 })).res;
  assert.equal(never.outOfTime, 2);
  const busy = (await plan(f, { dry: true, run: async () => ({ done: false, busy: 'a running process uses it' }) })).res;
  assert.deepEqual([busy.waiting, Disk.previewErrors({ sharedFiles: busy })], [2, []]);
});

test('the disk pass shares them for real, and leaves Git and the files as they were', { skip: process.platform !== 'darwin' }, async () => {
  const f = fixture();
  f.dirs.forEach(f.age);
  fs.rmdirSync(f.state); // a Mac that has never run Housesitter (#1746)
  const real = Disk.realDiskDeps({ home: f.home, state: f.state, repoRoots: [path.join(f.home, 'code')], claudeTmp: path.join(f.root, 'none') });
  const rows = [];
  let data = {};
  const deps = {
    now: () => Date.now(), usage: () => ({ free: 800 * 2 ** 30, size: 1000 * 2 ** 30 }), readState: () => data, writeState: (s) => { data = s; }, passLog: (r) => rows.push(r),
    appWorktrees: () => new Set(), liveSessions: () => new Set(), histories: () => [], worktrees: () => [], caches: () => [], scratch: () => [], deadSessions: () => [], clones: () => [], tell: async () => {},
    shareFiles: (o) => real.shareFiles(o),
  };
  const ino = () => f.dirs.map((d) => fs.statSync(path.join(d, 'big')).ino), before = ino(), want = fs.readFileSync(path.join(f.repo, 'big'));
  const run = (share, opts = {}) => Disk.pass({ t: { retainEvery: 0, ...share }, ...opts }, deps, () => {});
  assert.equal((await run({})).sharedFiles, undefined);
  assert.equal((await run({ shareWorktreeFiles: true, safeMode: true })).sharedFiles, undefined);
  const dry = await run({ shareWorktreeFiles: true }, { dry_run: true });
  assert.equal(dry.sharedFiles.files, 2, JSON.stringify(dry.sharedFiles));
  assert.equal(dry.sharedFiles.error, undefined);
  assert.deepEqual(Disk.previewErrors(dry), []);
  assert.ok(!fs.existsSync(f.state), 'a preview makes nothing');
  assert.deepEqual(ino(), before);
  const got = await run({ shareWorktreeFiles: true });
  assert.equal(got.sharedFiles.error, undefined, JSON.stringify(got.sharedFiles));
  assert.ok(got.sharedFiles.files >= 1);
  assert.equal(got.reclaimedBytes ?? 0, 0, 'a guess is never counted as freed');
  assert.notDeepEqual(ino(), before);
  for (const d of f.dirs) {
    assert.ok(fs.readFileSync(path.join(d, 'big')).equals(want));
    assert.equal(Math.round(fs.statSync(path.join(d, 'big')).mtimeMs / 1000), Math.round(+old / 1000));
    assert.equal(f.git(d, 'status', '--porcelain'), '');
  }
  assert.equal(rows.at(-1).sharedFiles.files, got.sharedFiles.files);
  assert.equal((await run({ shareWorktreeFiles: true })).sharedFiles.files, 0);
  assert.equal(SHARE.quiet, 3 * DAY);
});
