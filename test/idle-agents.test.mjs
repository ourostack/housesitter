// The scratch and builds of agents that sit idle (src/idle-agents.mjs), on made-up files with real git, ps, lsof and renames.
// .github/workflows/idle-agents.yml runs this on a Mac too, with REAL_BUILDS=1 for output Xcode, SwiftPM and Cargo made there.
import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildSweep, buildSweepSummary, diskPruneSettings, realDiskDeps, realUserTmp, runBuildSweep, sweepHardStop } from '../src/disk-prune.mjs';
import { ASIDE, EMPTYING, SAVE, isXcodeOutput, sweepIdleScratch } from '../src/idle-agents.mjs';

// Node's lazy recursive remover retains filesystem methods: load it before any test mocks them.
const removalProbe = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-rm-'));
fs.rmSync(removalProbe, { recursive: true });

const GIB = 1073741824, HOUR = 3600000, ON = diskPruneSettings({ idle_agents: true });
const git = (d, ...a) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' }).toString();
const write = (p, text = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const xcode = (d) => { write(path.join(d, 'info.plist')); write(path.join(d, 'Build', 'Products', 'App.o')); write(path.join(d, 'ModuleCache.noindex', 'm.pcm')); };
const age = (p) => { const st = fs.lstatSync(p); if (st.isDirectory()) for (const n of fs.readdirSync(p)) age(path.join(p, n)); fs.lutimesSync(p, 1, 1); };
const files = (d) => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(d, path.join(e.parentPath, e.name))).sort();

// A made-up Mac with one session that is still running: a status-change time can't be set, so the sweep's clock is two days ahead.
function mac() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'idle-'))), tmp = path.join(home, 'tmp'), id = '00000000-0000-0000-0000-000000000001';
  const session = path.join(tmp, '-p', id), pad = path.join(session, 'scratchpad'), repo = path.join(home, 'code', 'repo'), origin = path.join(home, 'origin.git'), rows = [], lines = [];
  write(path.join(home, '.claude', 'sessions', 'me.json'), JSON.stringify({ pid: process.pid, sessionId: id }));
  write(path.join(home, '.claude', 'projects', '-p', `${id}.jsonl`), '{}');
  fs.mkdirSync(pad, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', origin]); execFileSync('git', ['init', '-q', repo]);
  write(path.join(repo, '.gitignore'), 'dd\nkeep.env\nnode_modules\nout\n'); write(path.join(repo, 'a'));
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'a'); git(repo, 'remote', 'add', 'origin', origin); git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/x'); git(repo, 'fetch', '-q');
  const away = (d) => git(d, 'remote', 'set-url', 'origin', 'https://github.com/example/repo.git'); // a remote on this Mac proves nothing
  const now = Date.now() + 48 * HOUR;
  const deps = { ...realDiskDeps({ home, state: path.join(home, 'st'), sharedTmp: tmp, claudeTmp: tmp, userTmp: path.join(home, 'user', 'T'), tempRoots: [path.join(home, 'shared'), path.join(home, 'user', 'T')], repoRoots: [path.join(home, 'code')], laneRoots: [] }), now: () => now, usage: () => ({ free: 300 * GIB, size: 460 * GIB }), sweepLog: (r) => rows.push(r) };
  const sweep = (t = ON, opts = {}, more = {}) => buildSweep({ ...opts, t }, { ...deps, ...more }, (l) => lines.push(l));
  const rescue = path.join(home, 'AgentBundles', 'disk-rescue');
  return { home, session, pad, repo, origin, now, rows, lines, sweep, deps, rescue, away, clone: (d) => { execFileSync('git', ['clone', '-q', '-b', 'x', origin, d], { stdio: 'pipe' }); away(d); }, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}
const holding = async ({ file = '', args = [], cwd }) => { // the opened file goes in the environment, so the command does not name it
  const p = spawn(process.execPath, ['-e', 'const f = process.env.HOLD; if (f) globalThis.h = require("fs").openSync(f, "r"); console.log("up"); setInterval(() => {}, 1000)', ...args], { cwd, env: { ...process.env, HOLD: file }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok) => p.stdout.once('data', ok));
  return p;
};

test('an idle but running session loses its old build and scratch folders, and keeps whatever is in use or saved nowhere else', async () => {
  const m = mac(), at = (...p) => path.join(m.pad, ...p), kids = [];
  try {
    xcode(at('dd')); xcode(path.join(m.repo, 'dd')); xcode(path.join(m.repo, 'DD4'));
    write(at('notes', 'plan.md'), 'plan'); write(at('notes', 'run.log'), 'log'); write(at('notes', 'big.bin'), Buffer.alloc(SAVE.file + 1)); write(at('notes', 'node_modules', 'p', 'i.js'));
    write(at('sealed', 'mod', 'f.go'), 'go'); fs.chmodSync(at('sealed', 'mod', 'f.go'), 0o444); fs.chmodSync(at('sealed', 'mod'), 0o555);
    m.clone(at('pushed')); write(at('pushed', 'keep.env'), 'secret'); write(at('pushed', 'node_modules', 'i.js'));
    m.away(m.repo); git(m.repo, 'worktree', 'add', '-q', '--detach', at('linked', 'wt'));
    git(m.repo, 'worktree', 'add', '-q', '--detach', at('locked', 'wt')); git(m.repo, 'worktree', 'lock', at('locked', 'wt'));
    m.clone(at('unpushed')); write(at('unpushed', 'b')); git(at('unpushed'), 'add', '.'); git(at('unpushed'), 'commit', '-qm', 'b');
    m.clone(at('unsaved')); write(at('unsaved', 'b'));
    for (const n of ['hour', 'fresh-inside', 'open', 'cwd', 'named']) write(at(n, 'deep', 'f'));
    // Work git status doesn't show, and work among what a tool made.
    m.clone(at('tagged')); write(at('tagged', 'b')); for (const a of [['checkout', '-q', '--detach'], ['add', '.'], ['commit', '-qm', 'b'], ['tag', 'mine'], ['checkout', '-q', 'x']]) git(at('tagged'), ...a);
    m.clone(at('module')); git(at('module'), 'update-index', '--add', '--cacheinfo', `160000,${git(m.repo, 'rev-parse', 'HEAD').trim()},sub`); git(at('module'), 'commit', '-qm', 'sub'); git(at('module'), 'update-ref', 'refs/remotes/origin/sub', 'HEAD'); write(at('module', 'sub', 'only-copy.md'));
    m.clone(at('nearby')); git(at('nearby'), 'remote', 'set-url', 'origin', m.origin);
    m.clone(at('elsewhere')); git(at('elsewhere'), 'config', 'core.worktree', m.repo);
    xcode(at('kept-out')); write(at('kept-out', 'mine.noindex', 'n.md'));
    m.clone(at('uncompared')); git(at('uncompared'), 'update-index', '--skip-worktree', 'a'); write(at('uncompared', 'a'), 'mine');
    m.clone(at('hushed')); git(at('hushed'), 'config', 'status.showUntrackedFiles', 'no'); write(at('hushed', 'b'));
    m.clone(at('paused')); write(path.join(at('paused'), '.git', 'rebase-merge', 'autostash'));
    m.clone(at('linked-dep', 'node_modules', 'dep')); write(at('linked-dep', 'node_modules', 'dep', 'b'));
    write(at('tgt', 'CACHEDIR.TAG')); write(at('tgt', '.rustc_info.json')); write(at('tgt', 'debug', 'c.o')); write(at('tgt', 'profiling', '.fingerprint', 'x')); write(at('tgt', 'profiling', 'c.o')); write(at('dd', 'xcodebuild.log')); write(at('my notes', 'f')); write(at('tgt', 'doc', 'mine.md')); write(at('tgt', 'findings.md')); write(at('tgt', 'runs', 'a.log'));
    for (const f of ['CACHEDIR.TAG', '.rustc_info.json', 'notes.md']) write(at('pushed', 'out', 'tgt', f));
    write(at('pushed', 'out', 'results.json')); write(path.join(m.home, 'mine', 'project', 'f'));
    write(at('vaulted', 'vault', 'f')); write(at('loose.txt')); write(path.join(m.session, 'tasks', 'old', 'f'));
    fs.symlinkSync(at('notes'), at('link'));
    age(m.session); age(path.join(m.repo, 'dd')); age(path.join(m.repo, 'DD4'));
    // Another session whose scratchpad is a link out of it.
    const other = path.join(path.dirname(m.session), '00000000-0000-0000-0000-000000000002'); fs.mkdirSync(other); fs.symlinkSync(path.join(m.home, 'mine'), path.join(other, 'scratchpad')); age(path.join(m.home, 'mine'));
    fs.utimesSync(at('hour', 'deep', 'f'), new Date(m.now - HOUR), new Date(m.now - HOUR));
    fs.utimesSync(at('fresh-inside', 'deep'), new Date(m.now - 23 * HOUR), new Date(m.now - 23 * HOUR));
    write(path.join(m.repo, 'in-use')); // the agent in the checkout, and what it works on
    kids.push(await holding({ file: at('open', 'deep', 'f') }), await holding({ cwd: at('cwd', 'deep') }), await holding({ args: [`dir=${at('named')}`] }), await holding({ cwd: m.repo }));
    const before = files(m.home);

    await m.sweep({}); assert.deepEqual(files(m.home).filter((f) => !f.startsWith('st/')), before, 'with the setting off nothing goes');
    const p = await m.sweep({}, { dry_run: true });
    assert.deepEqual(files(m.home).filter((f) => !f.startsWith('st/')), before, 'a dry run removes nothing');
    assert.deepEqual(p.removed, []); assert.match(buildSweepSummary(p), /With disk_prune\.idle_agents on, it would also free .* from 9 folder/);

    const r = await m.sweep();
    assert.deepEqual(fs.readdirSync(m.pad).sort(), ['cwd', 'elsewhere', 'fresh-inside', 'hour', 'hushed', 'link', 'linked-dep', 'locked', 'loose.txt', 'module', 'my notes', 'named', 'nearby', 'open', 'paused', 'tagged', 'uncompared', 'unpushed', 'unsaved', 'vaulted']);
    assert.deepEqual(fs.readdirSync(m.repo).sort(), ['.git', '.gitignore', 'a', 'in-use'], 'both builds left the checkout an agent works in');
    assert.ok(fs.existsSync(path.join(m.session, 'tasks', 'old', 'f'))); assert.ok(fs.existsSync(path.join(m.home, 'mine', 'project', 'f')));
    assert.deepEqual(p.with_idle_agents.removed.map((x) => x.dir).sort(), r.removed.map((x) => x.dir).sort(), 'the preview named the same folders');
    assert.doesNotMatch(git(m.repo, 'worktree', 'list'), /linked/); assert.match(git(m.repo, 'worktree', 'list'), /locked/);
    const saved = Object.fromEntries(r.removed.filter((x) => x.saved).map((x) => [path.basename(x.dir), files(path.join(x.saved, 'files'))]));
    assert.deepEqual(saved, { notes: ['plan.md', 'run.log'], pushed: ['keep.env', 'out/results.json', 'out/tgt/notes.md'], sealed: ['mod/f.go'], tgt: ['doc/mine.md', 'findings.md', 'runs/a.log'], dd: ['xcodebuild.log'], 'kept-out': ['mine.noindex/n.md'] });
    const notes = r.removed.find((x) => x.dir.endsWith('notes'));
    assert.deepEqual(notes.left_out, ['big.bin']); assert.deepEqual(JSON.parse(fs.readFileSync(path.join(notes.saved, 'removed.json'))).not_copied, ['big.bin']); assert.equal(fs.readFileSync(path.join(notes.saved, 'files', 'plan.md'), 'utf8'), 'plan'); assert.equal(fs.statSync(m.rescue).mode & 0o777, 0o700);
    const why = (n) => m.lines.filter((l) => l.includes(`kept scratch ${at(n)}: `)).at(-1)?.split(`${at(n)}: `)[1];
    assert.deepEqual(Object.fromEntries(['open', 'cwd', 'named', 'unpushed', 'unsaved', 'locked', 'vaulted', 'tagged', 'uncompared', 'hushed', 'paused', 'linked-dep', 'module', 'my notes', 'nearby'].map((n) => [n, why(n)])), {
      open: 'a process has it open', cwd: 'a process has it open', named: 'a running process names it, or works in the scratchpad itself', unpushed: 'a git checkout in it has commits that are not on a remote',
      unsaved: 'a git checkout in it has uncommitted or untracked changes', locked: 'a git worktree in it is locked', vaulted: 'it holds AgentBundles or a vault',
      tagged: 'a git checkout in it has a tag or other ref that is not on a remote branch', uncompared: 'a git checkout in it has files git was told not to compare', hushed: 'a git checkout in it has uncommitted or untracked changes',
      nearby: 'a git checkout in it has a remote that is a folder on this Mac', module: 'a git checkout in it has submodules', 'my notes': 'its name has characters a process list may show another way',
      paused: 'a git checkout in it is in the middle of a rebase, merge or bisect', 'linked-dep': 'a git checkout in it has uncommitted or untracked changes',
    });
    assert.equal(r.kept['idle agents: scratch: it changed within 24 h'], 2);
  } finally { for (const k of kids) k.kill(); m.done(); }
});

test('a folder used at the last moment, or that cannot be copied out, keeps its name and every file', async () => {
  const m = mac(), dir = path.join(m.pad, 'x'), aside = dir + ASIDE;
  try {
    write(path.join(dir, 'f'), 'mine'); age(m.pad);
    await m.sweep(ON, {}, { openSnapshot: () => (p) => p === aside });
    assert.deepEqual(files(m.pad), ['x/f']);
    // Written just after the last look at it under its own name, with an old modification time.
    await m.sweep(ON, {}, { openSnapshot: () => (p) => { if (p === dir) fs.utimesSync(path.join(dir, 'f'), m.now / 1000, m.now / 1000); return false; } });
    assert.deepEqual(files(m.pad), ['x/f']); age(m.pad);
    write(path.join(m.home, 'AgentBundles'), 'a file is in the way');
    await m.sweep(); assert.deepEqual(files(m.pad), ['x/f']); fs.rmSync(path.join(m.home, 'AgentBundles'));
    // A run that was stopped half way.
    fs.renameSync(dir, aside); await m.sweep({}, { dry_run: true }); assert.deepEqual(files(m.pad), [`x${ASIDE}/f`]);
    await m.sweep(); assert.deepEqual(files(m.pad), ['x/f']);
    await m.sweep(ON, {}, { idle: () => ({ ...m.deps.idle(), processes: () => null }) }); assert.deepEqual(files(m.pad), ['x/f'], 'no answer from ps keeps everything');
    // An agent's loop in the scratchpad runs `./x/poll.sh` and holds nothing open between ticks.
    for (const says of [{ command: `zsh -c cd ${m.pad} && while sleep 30; do ./x/poll.sh; done` }, { command: 'zsh', cwd: m.pad }, { command: 'zsh -c while sleep 30; do ../x/poll.sh; done', cwd: path.join(m.pad, 'y') }]) { await m.sweep(ON, {}, { idle: () => ({ ...m.deps.idle(), processes: () => [says] }) }); assert.deepEqual(files(m.pad), ['x/f']); }
    const lock = path.join(m.home, 'st', 'idle-agents.lock');
    // The same session and folder names in another project: neither one's copies may touch the other's.
    const twin = path.join(m.home, 'tmp', '-q', path.basename(m.session), 'scratchpad', 'x'); write(path.join(twin, 'f'), 'twin'); write(path.join(twin, 'g')); age(path.join(m.home, 'tmp'));
    const both = await m.sweep(); assert.deepEqual(both.removed.map((x) => fs.readFileSync(path.join(x.saved, 'files', 'f'), 'utf8')).sort(), ['mine', 'twin']); write(path.join(dir, 'f'), 'mine'); age(m.pad);
    write(lock, String(process.pid)); await m.sweep(); assert.deepEqual(files(m.pad), ['x/f'], 'another run is at it'); fs.rmSync(lock);
    // A removal that fails half way never gives a half-empty folder its name back, and the next run finishes it.
    const real = m.deps.remove; await m.sweep(ON, {}, { remove: (p) => { if (p.endsWith(EMPTYING)) throw new Error('stuck'); real(p); } });
    assert.deepEqual(files(m.pad), [`x${EMPTYING}/f`]); assert.ok(m.lines.some((l) => /disk-rescue.* says what it held/.test(l)));
    write(lock, '999999999'); await m.sweep(); assert.deepEqual(fs.readdirSync(m.pad), []); assert.equal(fs.existsSync(lock), false);
    write(path.join(dir, 'f'), 'mine'); age(m.pad);
    if (process.platform === 'darwin') { execFileSync('chflags', ['uchg', path.join(dir, 'f')]); await m.sweep(); assert.deepEqual(files(m.pad), ['x/f']); execFileSync('chflags', ['nouchg', path.join(dir, 'f')]); }
    for (let i = 0; i <= SAVE.files; i++) fs.writeFileSync(path.join(dir, `n${i}`), ''); age(m.pad);
    await m.sweep(); assert.ok(fs.existsSync(dir), 'too many small files to copy out');
  } finally { m.done(); }
});

test('old folders in both temp folders and old browser copies go; what is saved nowhere else, just changed or open stays', async () => {
  const m = mac(), roots = [path.join(m.home, 'shared'), path.join(m.home, 'user', 'T')], copies = path.join(m.home, 'user', 'X', 'com.google.Chrome.code_sign_clone'), kids = [];
  const big = (d) => write(path.join(d, 'big.bin'), Buffer.alloc(SAVE.file + 1)), hourAgo = (p) => fs.utimesSync(p, new Date(m.now - HOUR / 2), new Date(m.now - HOUR / 2));
  try {
    for (const root of roots) {
      for (const n of ['old', 'open', 'recent', 'node-compile-cache']) big(path.join(root, n));
      write(path.join(root, 'old', 'notes.md'), 'notes'); write(path.join(root, 'small', 'f'));
      m.clone(path.join(root, 'unpushed')); write(path.join(root, 'unpushed', 'b')); git(path.join(root, 'unpushed'), 'add', '.'); git(path.join(root, 'unpushed'), 'commit', '-qm', 'b'); big(path.join(root, 'unpushed', 'node_modules'));
      age(root); hourAgo(path.join(root, 'recent', 'big.bin'));
      kids.push(await holding({ file: path.join(root, 'open', 'big.bin') }));
    }
    for (const n of ['old', 'open', 'recent']) write(path.join(copies, `code_sign_clone.${n}`, 'Chrome.app', 'lib'));
    age(copies); hourAgo(path.join(copies, 'code_sign_clone.recent'));
    kids.push(await holding({ file: path.join(copies, 'code_sign_clone.open', 'Chrome.app', 'lib') }));
    const p = await m.sweep({}, { dry_run: true });
    assert.deepEqual([p.removed.map((x) => path.basename(x.dir)), p.with_idle_agents.removed.map((x) => x.dir)], [['code_sign_clone.old'], roots.map((d) => path.join(d, 'old'))]);
    const r = await m.sweep();
    assert.deepEqual(fs.readdirSync(copies).sort(), ['code_sign_clone.open', 'code_sign_clone.recent']);
    for (const root of roots) assert.deepEqual(fs.readdirSync(root).sort(), ['node-compile-cache', 'open', 'recent', 'small', 'unpushed']);
    assert.deepEqual(r.removed.filter((x) => x.saved).map((x) => files(path.join(x.saved, 'files'))), [['notes.md'], ['notes.md']]);
    const why = Object.fromEntries(r.largest_kept.map((x) => [path.relative(roots[0], x.dir), x.why]));
    assert.deepEqual([why.open, why.recent, why['node-compile-cache']], ['temp folder: a process has it open', 'temp folder: it changed within 24 h', 'temp folder: macOS or a tool keeps its own files in it']);
    assert.match(why.unpushed, /not on a remote|unpushed|remote/);
    assert.ok(r.largest_kept[0].bytes >= SAVE.file);
  } finally { for (const k of kids) k.kill(); m.done(); }
});

// Every folder takes this long to judge, whatever the machine.
const slowly = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const SHORT = { ...ON, buildOutputBudget: 6000, buildSweepStage: 2000 };

test('among many old folders with no files, a big one goes within two runs too short to check them all, and fewer are left after each', async () => {
  const m = mac(), root = path.join(m.home, 'shared'), left = () => fs.readdirSync(root).length;
  try {
    for (let i = 0; i < 200; i++) fs.mkdirSync(path.join(root, `a${String(i).padStart(3, '0')}`, 'one', 'two'), { recursive: true });
    for (const n of ['y-kept', 'z-big']) write(path.join(root, n, 'big.bin'), Buffer.alloc(SAVE.file + 1));
    age(root);
    const more = { idle: () => ({ ...m.deps.idle(), processes: () => [], locked: () => false, saved: (d) => !d.endsWith('y-kept') || 'it is not saved' }), openSnapshot: () => () => false, protectedDirect: (d) => { if (path.dirname(d) === root) slowly(80); return false; } };
    const counts = [left()], rows = [];
    for (let i = 0; i < 2; i++) { rows.push(await m.sweep(SHORT, {}, more)); counts.push(left()); }
    assert.ok(!fs.existsSync(path.join(root, 'z-big')), 'the big one went'); assert.ok(fs.existsSync(path.join(root, 'y-kept')));
    assert.ok(counts[0] > counts[1] && counts[1] > counts[2] + 1 && counts[2] > 2, `fewer each time, not all at once: ${counts}`);
    for (const [i, row] of rows.entries()) assert.equal(row.removed_without_files + row.removed.length, counts[i] - counts[i + 1], 'empty folders and the large folder are counted separately, whichever pass removes it');
    assert.ok(!rows.flatMap((r) => r.removed).some((x) => /^a\d/.test(path.basename(x.dir))), 'they are counted, not listed');
    // One kept for a reason has had its turn: it does not come first again.
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(m.home, 'st', 'build-sweep.json'), 'utf8')).unchecked, []);
  } finally { m.done(); }
});

test('an old temp folder with no files in it goes only when nothing uses it and nothing is put in it meanwhile', async () => {
  const m = mac(), root = path.join(m.home, 'shared'), at = (...n) => path.join(root, ...n), all = ['appeared', 'empty', 'link', 'named', 'open', 'recent', 'zero-file'];
  const idle = (processes) => () => ({ ...m.deps.idle(), processes: () => processes });
  const openSnapshot = () => { fs.writeFileSync(at('appeared', 'nested', 'new'), ''); fs.lutimesSync(at('appeared', 'nested', 'new'), 1, 1); return (p) => p === at('open'); };
  try {
    for (const n of all) fs.mkdirSync(at(n, 'nested'), { recursive: true });
    write(at('zero-file', 'nested', 'f'), ''); fs.symlinkSync('missing', at('link', 'nested', 'l'));
    age(root); fs.utimesSync(at('recent', 'nested'), new Date(m.now - HOUR), new Date(m.now - HOUR));
    await m.sweep(ON, {}, { idle: idle(null) });
    assert.deepEqual(fs.readdirSync(root).sort(), all, 'nothing goes when the processes could not be listed');
    const p = await m.sweep({}, { dry_run: true }, { idle: idle([]), openSnapshot: () => () => false });
    assert.equal(p.with_idle_agents.hollow, 4); assert.match(buildSweepSummary(p), /remove 4 temp folder\(s\) with no files in them/);
    assert.deepEqual(fs.readdirSync(root).sort(), all, 'a preview removes nothing');
    const r = await m.sweep(ON, {}, { idle: idle([{ command: `sh ${at('named')}/run` }]), openSnapshot });
    assert.deepEqual([r.removed_without_files, fs.readdirSync(root).sort()], [1, all.filter((n) => n !== 'empty')]);
    assert.ok(fs.existsSync(at('appeared', 'nested', 'new')));
  } finally { m.done(); }
});

test('with a clock of its own: many folders with no files are checked against a new list, and none of them costs a big one its turn', async (t) => {
  const m = mac(), root = path.join(m.home, 'shared'), at = (n) => path.join(root, n), left = () => fs.readdirSync(root).sort();
  const make = (hollow, big = []) => { fs.rmSync(root, { recursive: true, force: true }); for (const n of hollow) fs.mkdirSync(at(n), { recursive: true }); for (const n of big) write(path.join(at(n), 'big.bin'), Buffer.alloc(SAVE.file + 1)); age(root); };
  const names = Array.from({ length: 40 }, (_, i) => `b${String(i).padStart(2, '0')}`);
  // Each run has 300 s. Listing what is in use takes 5 s, judging `slow` its seconds, and checking a folder against the list `each`.
  const run = ({ slow = {}, each = 1, inUse = () => false, saved = () => true, ...more }) => {
    const tick = (s) => t.mock.timers.tick(s * 1000);
    const idle = { ...m.deps.idle(), folders: () => left().map(at), processes: () => { tick(5); return []; }, locked: () => false, saved, gitsIn: () => [] };
    const openSnapshot = () => { const busy = left().map(at).filter((d) => inUse(path.basename(d))); return (p) => { if (path.dirname(p) === root) tick(each / 2); return busy.includes(p); }; };
    return sweepIdleScratch({ deps: { ...m.deps, idle, openSnapshot, size: () => SAVE.file }, now: m.now, quiet: 24 * HOUR, dry: false, held: (d) => { tick(slow[path.basename(d)] || 0); return null; }, keep: () => {}, out: () => {}, until: Date.now() + 300000, temp: true, ...more });
  };
  try {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    make(names);
    // A process starts working in the last one after the first list was made.
    assert.equal(run({ inUse: () => left().length < 30 }).hollow > 10, true);
    assert.ok(left().includes('b39'), 'the one in use stays');
    make(names, ['z-big']);
    assert.deepEqual(run({ slow: { 'z-big': 80 }, ahead: [at('z-big')] }).removed.map((x) => x.dir), [at('z-big')], 'one that would take longer than there is goes all the same when it comes first');
    make(names, ['a0-stays', 'a1-big']);
    const r = run({ slow: { 'a1-big': 35 }, each: 10, saved: (d) => !d.endsWith('a0-stays') || 'it is not saved' });
    assert.ok(left().includes('b39'), 'there was no time for all the empty folders');
    assert.deepEqual(r.removed.map((x) => x.dir), [at('a1-big')], 'the newly discovered big one no longer waits for the ordinary turn');
    // Big ones that stay, each taking a minute to judge, come before all of them: the empty ones go all the same, in a turn of their own.
    const stay = Array.from({ length: 9 }, (_, i) => `a-stays${i}`), slow = Object.fromEntries(stay.map((n) => [n, 60]));
    make(names, stay);
    const first = run({ slow, each: 5, saved: () => 'it is not saved' }), then = left().filter((n) => n.startsWith('b'));
    assert.ok(first.hollow > 5 && then.length > 5, `some went and some wait: ${first.hollow}, ${then.length}`);
    assert.equal(first.nextHollow, at(then[0]));
    assert.match(path.basename(first.next), /^a-stays/, 'the others had their turn too');
    const second = run({ slow, each: 5, saved: () => 'it is not saved', next: first.next, nextHollow: first.nextHollow });
    assert.ok(second.hollow > 5 && !left().includes(then[0]));
    make(['e1', 'e2']);
    assert.equal(run({ dry: true, ahead: [at('e1')] }).hollow, 2, 'each is counted once');
    // The turn starts at a slow one while another big one comes first: both go.
    make([], ['a-quick', 'm-slow', 'n-slow']);
    assert.deepEqual(run({ slow: { 'a-quick': 1, 'm-slow': 60, 'n-slow': 60 }, ahead: [at('a-quick')], next: at('m-slow') }).removed.map((x) => x.dir), [at('a-quick'), at('m-slow')]);
  } finally { t.mock.timers.reset(); m.done(); }
});

for (const checkoutsFirst of [true, false]) test(`unmeasured large temp folders get decisions within two bounded sweeps, ${checkoutsFirst ? 'checkouts' : 'empty folders'} first`, async (t) => {
  const m = mac(), root = path.join(m.home, 'shared'), at = (n) => path.join(root, n);
  const empties = Array.from({ length: 40000 }, (_, i) => `${checkoutsFirst ? 'b' : 'a'}-empty-${String(i).padStart(5, '0')}`);
  const checkouts = Array.from({ length: 300 }, (_, i) => `${checkoutsFirst ? 'a' : 'b'}-checkout-${String(i).padStart(3, '0')}`);
  const large = ['z-large-12', 'z-large-24', 'z-large-48'], protectedNames = ['y-open', 'y-named', 'y-recent', 'y-changed', 'y-vault', 'y-held', 'y-locked'];
  const checked = [], summaries = [], real = m.deps.idle(), budget = 300000;
  const tick = (ms) => t.mock.timers.tick(ms);
  try {
    for (const [i, n] of empties.entries()) {
      fs.mkdirSync(path.join(at(n), 'one', 'two', 'three', 'four', ...(i % 4 ? [] : ['five'])), { recursive: true });
      if (i % 4) fs.mkdirSync(path.join(at(n), 'sibling'));
    }
    for (const [i, n] of checkouts.entries()) {
      const checkout = i < 30 ? path.join(at(n), 'z-checkout') : at(n);
      m.clone(checkout); write(path.join(checkout, 'work.txt'), 'only local');
      if (i % 4 === 2) git(checkout, 'checkout', '-qb', 'local');
      if (i % 4) git(checkout, 'add', 'work.txt');
      if (i % 4 === 1 || i % 4 === 2) git(checkout, 'commit', '-qm', 'only local');
      if (i % 4 === 2) git(checkout, 'checkout', '-q', 'x');
      if (i % 4 === 3) git(checkout, 'stash', 'push', '-qm', 'only local');
      write(path.join(at(n), 'out', 'payload.bin'), Buffer.alloc(i < 15 ? (64 + i) * 1048576 : i < 30 ? 48 * 1048576 + 1024 : 2 * 1048576));
      if (i < 30) for (let j = 0; j < 100; j++) fs.mkdirSync(path.join(at(n), `a-empty-${j}`));
    }
    for (const n of [...large, ...protectedNames]) write(path.join(at(n), 'nested', 'inside', 'deeper', 'payload.bin'), Buffer.alloc(Number(n.split('-').at(-1)) * 1048576 || SAVE.file + 1));
    for (const n of large) {
      m.clone(path.join(at(n), 'nested', 'inside', 'deeper', 'checkout'));
      for (let i = 0; i < 100; i++) fs.mkdirSync(path.join(at(n), `z-empty-${i}`));
    }
    write(path.join(at('y-vault'), 'vault', 'only-copy'), 'keep');
    write(path.join(at('c-small'), 'only-copy'), 'keep');
    age(root);
    for (const p of [path.join(at('y-recent'), 'nested', 'inside', 'deeper', 'payload.bin'), path.join(at('y-changed'), 'nested')]) fs.utimesSync(p, new Date(m.now - HOUR), new Date(m.now - HOUR));
    const fingerprint = (n) => files(at(n)).map((f) => [f, createHash('sha256').update(fs.readFileSync(path.join(at(n), f))).digest('hex')]);
    const protectedFiles = [...checkouts, ...protectedNames, 'c-small'].map((n) => [n, fingerprint(n)]);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    for (const name of ['lstatSync', 'readdirSync']) {
      const read = fs[name];
      t.mock.method(fs, name, (...args) => { tick(1); return read(...args); });
    }
    const idle = () => ({
      ...real, folders: () => [], processes: () => { tick(2000); return [{ command: `tool ${at('y-named')}` }]; },
      git: (d, a) => { tick(10); return real.git(d, a); },
      locked: (d) => d === at('y-locked'),
      saved: (d, skip) => {
        if (checkouts.includes(path.basename(d))) tick(15000);
        const verdict = real.saved(d, skip);
        checked.push({ pass: summaries.length + 1, name: path.basename(d), verdict });
        return verdict;
      },
    });
    const emptyCount = () => fs.readdirSync(root).filter((n) => n.includes('-empty-')).length;
    let remaining = emptyCount();
    for (let pass = 1; pass <= 2; pass++) {
      const began = Date.now(), r = await m.sweep({ ...ON, buildOutputBudget: budget, buildSweepStage: budget }, {}, {
        idle, buildOutputs: () => [], sessionScratch: () => [], leakedClones: () => [],
        protectedDirect: (d) => d === at('y-held'),
        openSnapshot: () => (d) => { if (path.dirname(d) === root) tick(500); return d === at('y-open') || d === at('y-open') + ASIDE; },
      });
      const left = emptyCount();
      summaries.push({ pass, removed_without_files: r.removed_without_files || 0, empty_remaining: left, decisions: checked.filter((x) => x.pass === pass), elapsed_ms: Date.now() - began });
      t.diagnostic(JSON.stringify(summaries.at(-1)));
      assert.ok(left < remaining && left > 0, 'eligible empty folders keep declining without consuming the whole backlog');
      assert.ok(Date.now() - began <= budget + 20000, 'the same overall budget, allowing one in-flight checkout check');
      remaining = left;
    }
    for (const n of large) {
      assert.ok(checked.some((x) => x.name === n && x.verdict === true), `${n} actually passed the saved-work decision within two sweeps`);
    }
    assert.ok(m.rows.some((r) => r.removed.some((x) => x.dir === at('z-large-48'))), 'the largest went through the real removal path');
    for (const [n, before] of protectedFiles) assert.deepEqual(fingerprint(n), before, `${n} stayed intact`);
  } finally { t.mock.restoreAll(); t.mock.timers.reset(); m.done(); }
});

test('a partial size survey continues inside a directory, drops vanished roots and leaves preview state untouched', (t) => {
  const m = mac(), root = path.join(m.home, 'shared'), at = (n) => path.join(root, n);
  try {
    for (let i = 0; i < 80; i++) write(path.join(at('a-partial'), `f${String(i).padStart(3, '0')}`));
    write(path.join(at('b-gone'), 'f'));
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    for (const name of ['lstatSync', 'readdirSync']) {
      const read = fs[name];
      t.mock.method(fs, name, (...args) => { t.mock.timers.tick(1); return read(...args); });
    }
    const idle = { ...m.deps.idle(), folders: () => fs.readdirSync(root).map(at), processes: () => [], locked: () => false, saved: () => true, gitsIn: () => [] };
    const run = (more = {}) => sweepIdleScratch({ deps: { ...m.deps, idle, openSnapshot: () => () => false }, now: m.now, quiet: 24 * HOUR, dry: true, temp: true, held: () => null, keep: () => {}, out: () => {}, until: Date.now() + 30, ...more });
    const first = run().nextSize, before = JSON.stringify(first);
    const offset = (s) => s.queue.find(([i, rel]) => s.roots[i] === at('a-partial') && rel === '')?.[2];
    assert.match(offset(first), /^f\d+$/, 'the cut is inside the directory, not just at its root');
    fs.rmSync(at('b-gone'), { recursive: true }); write(path.join(at('c-new'), 'f'));
    const second = run({ nextSize: first }).nextSize;
    assert.ok(offset(second) > offset(first), 'the next preview advances beyond the same directory entries');
    assert.equal(JSON.stringify(first), before, 'a preview does not mutate its input checkpoint');
    assert.ok(!second.roots.includes(at('b-gone')) && second.roots.includes(at('c-new')));
    assert.equal(files(at('a-partial')).length, 80, 'the preview removed no files');
  } finally { t.mock.restoreAll(); t.mock.timers.reset(); m.done(); }
});

for (const kind of ['between', 'during', 'replacement']) test(`a partial survey catches ${kind === 'replacement' ? 'a same-name directory replacement' : `entries inserted ${kind} surveys`}`, (t) => {
  const m = mac(), dir = path.join(m.home, 'shared', 'changing'), during = kind === 'during', replacement = kind === 'replacement';
  try {
    for (const n of ['a', 'b', 'c']) write(path.join(dir, n));
    write(path.join(dir, 'z-payload'), Buffer.alloc(2 * 1048576));
    let changed = false;
    const change = () => {
      changed = true; fs.unlinkSync(path.join(dir, 'a'));
      if (replacement) write(path.join(dir, 'a', 'payload.bin'), Buffer.alloc(SAVE.file + 1));
      else { fs.unlinkSync(path.join(dir, 'b')); write(path.join(dir, 'a-new-payload'), Buffer.alloc(SAVE.file + 1)); }
    };
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    for (const name of ['lstatSync', 'readdirSync']) {
      const read = fs[name];
      t.mock.method(fs, name, (...args) => {
        t.mock.timers.tick(name === 'lstatSync' && args[0] !== dir ? 7 : 1);
        const result = read(...args);
        if (during && !changed && name === 'lstatSync' && args[0] === path.join(dir, 'c')) change();
        return result;
      });
    }
    const idle = { ...m.deps.idle(), folders: () => [dir], processes: () => [], locked: () => false, saved: () => true, gitsIn: () => [] };
    const run = (nextSize) => sweepIdleScratch({ deps: { ...m.deps, idle, openSnapshot: () => () => false }, now: m.now, quiet: 24 * HOUR, dry: true, temp: true, held: () => null, keep: () => {}, out: () => {}, until: Date.now() + 30, nextSize });
    const first = run().nextSize;
    assert.ok(first.queue.length && first.found[0][1].bytes < 1048576);
    if (during) assert.ok(changed, 'the filesystem changed while the old listing was being assessed');
    else change();
    let second = run(first).nextSize;
    if (replacement) second = run(second).nextSize;
    assert.ok(second.found[0][1].bytes >= SAVE.file, 'the new payload preceding the old cursor was actually measured');
    assert.deepEqual(files(dir), replacement ? ['a/payload.bin', 'b', 'c', 'z-payload'] : ['a-new-payload', 'c', 'z-payload']);
  } finally { t.mock.restoreAll(); t.mock.timers.reset(); m.done(); }
});

test('cached checkouts preserve package-clone exemptions and do not outlive a removed checkout', async () => {
  const m = mac(), root = path.join(m.home, 'shared'), at = (n) => path.join(root, n);
  try {
    write(path.join(at('swift'), 'Package.swift'));
    write(path.join(at('swift'), '.build', 'output.bin'), Buffer.alloc(SAVE.file + 1));
    xcode(at('xcode')); write(path.join(at('xcode'), 'Build', 'output.bin'), Buffer.alloc(SAVE.file + 1));
    xcode(at('mixed')); write(path.join(at('mixed'), 'Build', 'output.bin'), Buffer.alloc(SAVE.file + 1));
    write(path.join(at('mixed'), 'project', 'Package.swift'));
    write(path.join(at('mixed'), 'project', '.build', 'output.bin'), Buffer.alloc(SAVE.file + 1));
    for (const [n, rel] of [['swift', '.build/checkouts/dep'], ['xcode', 'SourcePackages/checkouts/dep'], ['mixed', 'project/.build/checkouts/dep']]) {
      m.clone(path.join(at(n), rel)); write(path.join(at(n), rel, 'work.txt'), 'reproducible dependency');
    }
    write(path.join(at('vanished'), 'output.bin'), Buffer.alloc(SAVE.file + 1));
    age(root);
    m.deps.writeSweep({ next: { temp_size: {
      roots: [at('swift'), at('xcode'), at('vanished'), at('mixed')], queue: [[0, 'not-there']],
      found: [[0, { bytes: SAVE.worth, checkouts: ['.build/checkouts/dep'] }], [1, { bytes: SAVE.worth, checkouts: ['SourcePackages/checkouts/dep'] }], [2, { bytes: SAVE.worth, checkouts: ['a-oldrepo'] }], [3, { bytes: SAVE.worth, checkouts: ['project/.build/checkouts/dep'] }]],
    } } });
    const r = await m.sweep(ON, {}, { idle: () => ({ ...m.deps.idle(), processes: () => [], locked: () => false }), openSnapshot: () => () => false });
    assert.deepEqual(r.removed.map((x) => path.basename(x.dir)).sort(), ['mixed', 'swift', 'vanished', 'xcode']);
    assert.deepEqual(files(path.join(r.removed.find((x) => x.dir === at('swift')).saved, 'files')), ['Package.swift']);
    assert.deepEqual(files(path.join(r.removed.find((x) => x.dir === at('mixed')).saved, 'files')), ['project/Package.swift']);
  } finally { m.done(); }
});

test('early checkout decisions start no further git queries after the deadline', (t) => {
  const m = mac(), dir = path.join(m.home, 'shared', 'repo'), calls = [], real = m.deps.idle();
  try {
    m.clone(dir); write(path.join(dir, 'out', 'payload.bin'), Buffer.alloc(SAVE.file + 1)); age(dir);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const idle = { ...real, folders: () => [dir], processes: () => [], git: (d, a) => { calls.push(a); t.mock.timers.tick(100); return real.git(d, a); } };
    const nextSize = { roots: [dir], queue: [[0, 'not-there']], found: [[0, { bytes: SAVE.worth, checkouts: [''] }]] };
    const r = sweepIdleScratch({ deps: { ...m.deps, idle, openSnapshot: () => () => false }, now: m.now, quiet: 24 * HOUR, dry: true, temp: true, held: () => null, keep: () => {}, out: () => {}, until: Date.now() + 30, nextSize });
    assert.equal(calls.length, 1, 'only the already-running metadata query may finish after the deadline');
    assert.deepEqual(r.removed, []); assert.ok(fs.existsSync(dir));
  } finally { t.mock.restoreAll(); t.mock.timers.reset(); m.done(); }
});

test('more idle scratch than one run can check has all been checked after a few runs with the same short limit', async () => {
  const m = mac(), names = Array.from({ length: 12 }, (_, i) => `s${String(i).padStart(2, '0')}`), runs = [], WHY = 'a git checkout in it has commits that are not on a remote';
  const idle = () => ({ ...m.deps.idle(), processes: () => [], locked: () => false, saved: (d) => { runs.at(-1).push(path.basename(d)); slowly(700); return d.endsWith('s11') || WHY; } });
  try {
    for (const n of names) write(path.join(m.pad, n, 'f'));
    age(m.pad);
    // Only the last one may go, and those before it, which must stay, take longer than a run has.
    while (fs.existsSync(path.join(m.pad, 's11')) && runs.length < 16) { runs.push([]); await m.sweep(SHORT, {}, { idle, openSnapshot: () => () => false }); }
    assert.deepEqual(fs.readdirSync(m.pad), names.slice(0, -1), 'the last one went and the others stayed');
    assert.ok(runs.every((r) => r.length < names.length), 'no run could check them all');
    assert.deepEqual([...new Set(runs.flat())], names, 'each run went on where the one before stopped');
    assert.match(m.rows.map((r) => r.largest_kept?.map((x) => x.why).join()).join(), /not on a remote/);
  } finally { m.done(); }
});

test('listing the temp folders takes longer than a run has, and every one still gets its turn; the largest one kept for a reason is named', async () => {
  const m = mac(), root = path.join(m.home, 'shared'), names = Array.from({ length: 10 }, (_, i) => `t${i}`), checked = [];
  const idle = () => { const real = m.deps.idle(); return { ...real, processes: () => [], locked: () => false, tempFolders: () => { slowly(4500); return real.tempFolders(); }, saved: (d) => { checked.push(path.basename(d)); slowly(300); return d.endsWith('t9') || 'it is not saved'; } }; };
  // Measuring takes so long that a run has time for one folder.
  const size = (d, o) => { const n = m.deps.size(d, o); if (o) slowly(1100); return n; };
  try {
    for (const n of names) write(path.join(root, n, 'big.bin'), Buffer.alloc(n === 't9' ? SAVE.file + 1 : 2 * 1048576)); // one small enough to be copied out would free nothing
    write(path.join(root, 'a-small', 'f'));
    age(root);
    const first = await m.sweep({ ...SHORT, keptMeasure: 1000 }, {}, { idle, size, openSnapshot: () => () => false });
    assert.ok(checked.length && checked.length < names.length, 'some were checked, not all');
    assert.deepEqual(first.largest_kept.map((x) => [path.basename(x.dir), x.why]), [['t0', 'temp folder: it is not saved']]);
    for (let i = 0; new Set(checked).size < names.length && i < 12; i++) await m.sweep(SHORT, {}, { idle, openSnapshot: () => () => false });
    assert.deepEqual(fs.readdirSync(root).sort(), ['a-small', ...names.slice(0, -1)]);
    assert.deepEqual([...new Set(checked)].sort(), names);
  } finally { m.done(); }
});

test('a git that never answers cannot carry a run past its time, and the folder it was asked about stays', async () => {
  const m = mac(), root = path.join(m.home, 'shared'), slow = path.join(m.home, 'slow-git');
  try {
    fs.writeFileSync(slow, '#!/bin/sh\nexec sleep 300\n', { mode: 0o755 });
    m.clone(path.join(root, 'checkout')); write(path.join(root, 'checkout', 'node_modules', 'big.bin'), Buffer.alloc(SAVE.file + 1)); age(root);
    const real = realDiskDeps({ home: m.home, state: path.join(m.home, 'st'), sharedTmp: path.join(m.home, 'tmp'), claudeTmp: path.join(m.home, 'tmp'), userTmp: path.join(m.home, 'user', 'T'), tempRoots: [root], repoRoots: [path.join(m.home, 'code')], laneRoots: [], gitPath: slow });
    const more = { ...real, now: m.deps.now, usage: m.deps.usage, sweepLog: m.deps.sweepLog, endBy: (at) => real.endBy(at - 60000), idle() { return { ...real.idle.call(this), processes: () => [], locked: () => false }; }, openSnapshot: () => () => false }; // no minute's grace
    const began = Date.now();
    await m.sweep(SHORT, {}, more);
    assert.ok(Date.now() - began < 40000, `it took ${Date.now() - began} ms`);
    assert.ok(fs.existsSync(path.join(root, 'checkout', '.git')));
    // Past the end nothing answers as if it had looked.
    write(path.join(root, 'old', 'f')); age(path.join(root, 'old'));
    const old = path.join(root, 'old');
    m.deps.endBy(Date.now() + HOUR + 0.5); // a share of the time is seldom a whole number
    assert.ok(m.deps.quietSince(old, HOUR)); assert.equal(m.deps.openSnapshot()(old), false); assert.equal(m.deps.openFresh(old), false);
    m.deps.endBy(Date.now() - HOUR);
    assert.equal(m.deps.quietSince(old, HOUR), false); assert.equal(m.deps.openSnapshot()(old), true); assert.equal(m.deps.buildCommands(), null); assert.equal(m.deps.idle().processes(), null); if (process.platform === 'darwin') assert.equal(m.deps.idle().locked(old), true); assert.notEqual(m.deps.scratchSaved(old), true);
    // A folder already being removed is still finished.
    m.deps.remove(old); assert.ok(!fs.existsSync(old));
  } finally { m.done(); }
});

test('a run cut short keeps the place of the stages it finished, and does not count as a whole run', async () => {
  const m = mac(), file = path.join(m.home, 'st', 'build-sweep.json'), stages = [];
  try {
    write(file, JSON.stringify({ at: 5, next: { builds: '/an/old/place' } }));
    const idle = () => ({ ...m.deps.idle(), tempFolders: () => { throw new Error('stopped'); } });
    await assert.rejects(m.sweep(ON, { onStage: (s) => stages.push(s) }, { idle }), /stopped/);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.at, 5); assert.equal(saved.next.builds, null, 'the builds were gone through');
    assert.equal(stages[0], 'build output'); assert.ok(stages.length > 1, stages.join());
  } finally { m.done(); }
});

test('a run that got stuck somewhere is followed by one that passes that over, and the one after tries it again', async () => {
  const m = mac(), file = path.join(m.home, 'st', 'build-sweep.json'), old = path.join(m.home, 'shared', 'old'), more = { idle: () => ({ ...m.deps.idle(), processes: () => [], locked: () => false, saved: () => true }), openSnapshot: () => () => false };
  const go = async () => { const stages = []; const r = await m.sweep(ON, { onStage: (s) => stages.push(s) }, more); return { r, stages }; };
  try {
    write(path.join(old, 'big.bin'), Buffer.alloc(SAVE.file + 1)); age(path.join(m.home, 'shared'));
    write(file, JSON.stringify({ at: 5, next: { builds: '/a' }, stuck: ['build output', 'temp folder', 'the end'] }));
    const passed = await go();
    assert.deepEqual(passed.stages, ['idle agents', 'browser copies']); assert.ok(fs.existsSync(old));
    assert.equal(Object.keys(passed.r.kept).filter((k) => /got stuck in it/.test(k)).length, 3); assert.equal(m.rows.length, 1);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.stuck, undefined); assert.equal(saved.passed, undefined); assert.equal(saved.next.builds, '/a', 'its place waits for it');
    const next = await go();
    assert.ok(['build output', 'temp folder', 'the end'].every((s) => next.stages.includes(s))); assert.ok(!fs.existsSync(old));
  } finally { m.done(); }
});

test('on a disk too full to save anything a run still ends with its result, and passes nothing over', async () => {
  const m = mac(), stages = [];
  try {
    const r = await m.sweep(ON, { onStage: (s) => stages.push(s) }, { readSweep: () => ({ at: 5, stuck: ['temp folder'] }), writeSweep: () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } });
    assert.equal(r.action, 'swept'); assert.equal(m.rows.length, 1); assert.ok(stages.includes('temp folder')); assert.ok(m.lines.some((l) => /could not save where this run is \(ENOSPC\)/.test(l)));
  } finally { m.done(); }
});

test('a search whose time ran out before every checkout was listed keeps its place', () => {
  const m = mac(), cuts = [], look = (from, until) => { cuts.length = 0; m.deps.buildOutputs({ until, from, onCut: (d) => cuts.push(d) }); return [...cuts]; };
  try {
    assert.deepEqual(look('/zz/last', Date.now() - 1), ['/zz/last']); assert.deepEqual(look(null, Date.now() - 1), []); assert.deepEqual(look('/zz/last', Date.now() + HOUR), []);
  } finally { m.done(); }
});

test('only a real build-sweep that has something to do is watched, and it is let go at the end', async () => {
  const m = mac(), seen = [], aside = [], old = path.join(m.home, 'shared', 'old'), watch = () => { seen.push('on'); return { stage: (s) => seen.push(s), aside: (dirs) => aside.push(dirs), done: async () => seen.push('off') }; };
  try {
    await runBuildSweep({ dry_run: true, t: ON }, m.deps, () => {}, watch);
    assert.equal((await runBuildSweep({ if_due: true, t: ON }, { ...m.deps, readSweep: () => ({ at: m.now }) }, () => {}, watch)).action, 'not-due');
    assert.deepEqual(seen, []);
    write(path.join(old, 'big.bin'), Buffer.alloc(SAVE.file + 1)); age(path.join(m.home, 'shared'));
    await runBuildSweep({ if_due: true, t: ON }, { ...m.deps, idle: () => ({ ...m.deps.idle(), processes: () => [], locked: () => false, saved: () => true }), openSnapshot: () => () => false }, () => {}, watch);
    assert.ok(!fs.existsSync(old)); assert.ok(aside.some((dirs) => dirs.includes(old))); assert.deepEqual(aside.at(-1), []);
    assert.deepEqual([seen[0], seen[1], seen.at(-2), seen.at(-1)], ['on', 'build output', 'the end', 'off']); assert.equal(seen.filter((x) => x === 'on').length, 1);
  } finally { m.done(); }
});

test("another user's temp folders are left alone and not measured", async (t) => {
  const m = mac(), root = path.join(m.home, 'shared'), uid = process.getuid(), measured = [];
  const more = { idle: () => ({ ...m.deps.idle(), processes: () => [], locked: () => false }), openSnapshot: () => () => false, size: (d, o) => { measured.push(d); return m.deps.size(d, o); } };
  try {
    for (const n of ['one', `two${EMPTYING}`]) write(path.join(root, n, 'big.bin'), Buffer.alloc(SAVE.file + 1));
    age(root);
    const mine = t.mock.method(process, 'getuid', () => uid + 1);
    const r = await m.sweep(ON, {}, more);
    assert.deepEqual(fs.readdirSync(root).sort(), ['one', `two${EMPTYING}`]);
    assert.equal(Object.entries(r.kept).find(([k]) => /another user owns it/.test(k))?.[1], 1, JSON.stringify(r.kept));
    assert.ok(!measured.some((d) => d.startsWith(root)), measured.join());
    mine.mock.restore();
    await m.sweep(ON, {}, { ...more, idle: () => ({ ...more.idle(), saved: () => true }) });
    assert.deepEqual(fs.readdirSync(root), []);
  } finally { m.done(); }
});

test('a sweep stuck in a call that never returns is ended, and its log names the stage', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-')), state = path.join(home, 'st');
  try {
    write(path.join(state, 'build-sweep.json'), JSON.stringify({ at: 5, next: { builds: '/a' }, passed: ['idle agents'] }));
    for (const d of [`free${ASIDE}`, `taken${ASIDE}`, 'taken', `gone${EMPTYING}`]) write(path.join(home, d, 'f'), d);
    const code = `const { sweepHardStop } = await import(${JSON.stringify(new URL('../src/disk-prune.mjs', import.meta.url).href)});
      const s = sweepHardStop({ ms: 500, home: ${JSON.stringify(home)}, state: ${JSON.stringify(state)} }); s.stage('temp folder'); s.aside(${JSON.stringify(['free', 'taken', 'gone'].map((n) => path.join(home, n)))});
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`;
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' });
    assert.equal(await new Promise((ok) => p.on('exit', (_, signal) => ok(signal))), 'SIGKILL');
    const log = fs.readFileSync(path.join(home, 'Library', 'Logs', 'housesitter', 'build-sweep.jsonl'), 'utf8'), row = JSON.parse(log);
    assert.ok(log.endsWith('}\n')); assert.equal(row.action, 'hung'); assert.equal(row.stage, 'temp folder');
    const saved = JSON.parse(fs.readFileSync(path.join(state, 'build-sweep.json'), 'utf8'));
    assert.ok(saved.at > 5, 'the same run does not start again ten minutes later'); assert.deepEqual(saved.next, { builds: '/a' }); assert.deepEqual(saved.stuck, ['idle agents', 'temp folder']); assert.equal(saved.passed, undefined);
    // What it had set aside has its name again, unless something else took that.
    assert.deepEqual(fs.readdirSync(home).filter((n) => /free|taken|gone/.test(n)).sort(), ['free', `gone${EMPTYING}`, 'taken', `taken${ASIDE}`]); assert.equal(fs.readFileSync(path.join(home, 'taken', 'f'), 'utf8'), 'taken');
    // One that ends in time is not touched.
    const s = sweepHardStop({ ms: 300, home, state }); await s.done(); await new Promise((ok) => setTimeout(ok, 500));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a run that was asleep for longer than it may take is not taken for a stuck one', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nap-'));
  try {
    const code = `const { sweepHardStop } = await import(${JSON.stringify(new URL('../src/disk-prune.mjs', import.meta.url).href)});
      const s = sweepHardStop({ ms: 3000, home: ${JSON.stringify(home)}, state: ${JSON.stringify(home)} }); s.stage('temp folder');
      await new Promise((ok) => setTimeout(ok, 300)); console.log('up'); await new Promise((ok) => setTimeout(ok, 1000)); s.stage('idle agents'); await new Promise((ok) => setTimeout(ok, 300)); await s.done();`;
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] }), end = new Promise((ok) => p.on('exit', (n, signal) => ok(signal ?? n)));
    await new Promise((ok) => p.stdout.once('data', ok));
    p.kill('SIGSTOP'); await new Promise((ok) => setTimeout(ok, 4000)); p.kill('SIGCONT');
    assert.equal(await end, 0); assert.deepEqual(fs.readdirSync(home), []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a run that ends while it clears folders gives none of them a new change time, and every folder goes in the end', async () => {
  const m = mac(), names = Array.from({ length: 50 }, (_, i) => `s${String(i).padStart(2, '0')}`), left = () => fs.readdirSync(m.pad);
  const idle = () => ({ ...m.deps.idle(), processes: () => [], locked: () => false, saved: () => true });
  try {
    for (const n of names) write(path.join(m.pad, n, 'f'));
    age(m.pad);
    const changed = Object.fromEntries(names.map((n) => [n, fs.lstatSync(path.join(m.pad, n)).ctimeMs]));
    let runs = 0;
    for (; left().length && runs < 12; runs++) {
      await m.sweep(SHORT, {}, { idle, openSnapshot: () => () => false, remove: (p) => { if (p.endsWith(EMPTYING)) slowly(200); m.deps.remove(p); } });
      for (const n of left()) assert.equal(fs.lstatSync(path.join(m.pad, n)).ctimeMs, changed[n], `${n} was left alone`);
    }
    assert.deepEqual(left(), []); assert.ok(runs > 1, 'one run could not clear them all');
  } finally { m.done(); }
});

test('folders already set aside are finished when listing what is open outlasts the time there is', async () => {
  const m = mac(); let stop = Infinity;
  const idle = () => ({ ...m.deps.idle(), processes: () => [], locked: () => false, saved: () => true });
  const openSnapshot = () => { if (fs.readdirSync(m.pad).some((n) => n.endsWith(ASIDE))) slowly(7000); const late = Date.now() > stop; return () => late; };
  try {
    for (const n of ['a', 'b']) write(path.join(m.pad, n, 'f'));
    age(m.pad);
    await m.sweep(SHORT, {}, { idle, openSnapshot, endBy: (at) => { stop = at; } });
    assert.deepEqual(fs.readdirSync(m.pad), []);
  } finally { m.done(); }
});

test('a folder an earlier run set aside gets its name back however little time there is, and one that is slow to check for locked files holds up no other', async () => {
  const m = mac(), at = (n) => path.join(m.pad, n);
  try {
    for (const n of [`a${ASIDE}`, 'b', 'c']) write(path.join(at(n), 'f'));
    age(m.pad);
    await m.sweep({ ...ON, buildOutputBudget: 0, buildSweepStage: 0 }); assert.ok(fs.existsSync(at('a')));
    fs.rmSync(at('a'), { recursive: true }); write(path.join(at('b'), 'f')); age(m.pad);
    const idle = () => ({ ...m.deps.idle(), processes: () => [], locked: (d, until) => { if (d !== at('b')) return false; slowly(Math.max(0, until - Date.now()) + 1); return true; } });
    for (let i = 0; fs.existsSync(at('c')) && i < 3; i++) await m.sweep(SHORT, {}, { idle, openSnapshot: () => () => false });
    assert.deepEqual(fs.readdirSync(m.pad), ['b']);
    // A tool made a new folder under the name of one that was set aside: both go, one run after the other.
    for (const n of ['a', `a${ASIDE}`]) write(path.join(at(n), 'f'), n);
    age(m.pad);
    const r = [await m.sweep(), await m.sweep()].flatMap((x) => x.removed).filter((x) => path.basename(x.dir).startsWith('a'));
    assert.deepEqual(r.map((x) => fs.readFileSync(path.join(x.saved, 'files', 'f'), 'utf8')), [`a${ASIDE}`, 'a']);
  } finally { m.done(); }
});

test('an answer that is not this user\'s own temp folder is never swept', () => {
  for (const r of [{ status: 0, stdout: '' }, { status: 0, stdout: '\n' }, { status: 0, stdout: '.' }, { status: 0, stdout: `${os.homedir()}\n` }, { status: 1, stdout: '/tmp' }, { status: null, stdout: '', error: new Error('late') }]) assert.equal(realUserTmp(() => r), null);
  if (process.platform === 'darwin') assert.match(realUserTmp(), /^\/private\/var\/folders\/.+\/T$/);
});

test('Xcode output is known by what it holds, and never when anything else lies beside it or Git tracks a file in it', async () => {
  const m = mac(), sources = path.join(m.pad, 'sources'), kept = path.join(m.repo, 'dd');
  try {
    xcode(sources); assert.ok(isXcodeOutput(sources)); write(path.join(sources, 'main.swift')); assert.equal(isXcodeOutput(sources), false);
    xcode(kept); git(m.repo, 'add', '-f', 'dd/info.plist'); age(m.repo);
    await m.sweep(); assert.ok(fs.existsSync(kept));
    // Under the floor too, a folder found this way waits the whole day: the shorter quiet is for the names the sweep always took.
    git(m.repo, 'rm', '-q', '--cached', 'dd/info.plist'); const at = new Date(Date.now() - 2 * HOUR), old = (p) => { if (fs.lstatSync(p).isDirectory()) for (const n of fs.readdirSync(p)) old(path.join(p, n)); fs.utimesSync(p, at, at); };
    old(kept); await m.sweep(ON, {}, { usage: () => ({ free: GIB, size: 460 * GIB }), caches: () => [] }); assert.ok(fs.existsSync(kept));
  } finally { m.done(); }
});

test('only a simulator somebody made, shut down and unused for a day, is deleted, and only when asked to', async () => {
  const m = mac(), old = m.now - 48 * HOUR, gone = [], sim = (name, more = {}) => ({ udid: `U-${name}`, dir: `/d/${name}`, name, type: 'iPhone 17', state: 'Shutdown', used: old, bytes: GIB, ...more });
  const all = [sim('left'), sim('iPhone 17'), sim('no-type', { type: undefined }), sim('renamed', { own: true }), sim('booted', { state: 'Booted' }), sim('recent', { used: m.now - HOUR }), sim('undated', { used: NaN }), sim('named'), sim('started-since')];
  let asked = 0;
  const simulators = { list: () => { asked++; return all.map((d) => (d.name === 'started-since' && asked > 1 ? { ...d, state: 'Booted' } : d)); }, remove: (u) => { gone.push(u); return true; } };
  const more = { simulators, idle: () => ({ ...m.deps.idle(), processes: () => [{ command: 'xcodebuild test -destination id=u-NAMED' }] }) }, SIMS = diskPruneSettings({ idle_simulators: true });
  try {
    await m.sweep({}, {}, more); await m.sweep(ON, {}, more); assert.deepEqual(gone, [], 'off unless its own setting is on'); assert.equal(asked, 0);
    const p = await m.sweep({}, { dry_run: true }, more); assert.deepEqual(gone, []); assert.match(buildSweepSummary(p), /idle_simulators on, it would also free 2\.0 GiB from 2 simulator/);
    asked = 0; const r = await m.sweep(SIMS, {}, more);
    assert.deepEqual(gone, ['U-left']); assert.equal(r.freed, GIB);
    await m.sweep(SIMS, {}, { ...more, simulators: { ...simulators, list: () => null } }); await m.sweep(SIMS, {}, { simulators, idle: () => ({ ...m.deps.idle(), processes: () => null }) });
    assert.deepEqual(gone, ['U-left'], 'no answer from simctl or ps keeps them all');
    // Each one that was unused but kept is named with the reason, and one that could not be checked goes in a later sweep.
    const said = () => m.lines.splice(0).filter((l) => /simulator/.test(l)).map((l) => l.replace(/^.*build-sweep: /, '')); said(); let up = false; gone.length = 0;
    const slow = { simulators: { ...simulators, list: () => [sim('left')] }, idle: () => ({ ...m.deps.idle(), processes: () => (up ? [] : null) }) };
    assert.equal((await m.sweep(SIMS, {}, slow)).kept['simulator: the running processes could not be listed'], 1); assert.deepEqual(said(), ['kept simulator left (U-left): the running processes could not be listed']);
    up = true; await m.sweep(SIMS, {}, slow); assert.deepEqual(gone, ['U-left']); said();
    asked = 0; await m.sweep(SIMS, {}, { ...slow, simulators: { ...simulators, list: () => (asked++ ? null : [sim('left')]) } }); assert.deepEqual(said(), ['kept simulator left (U-left): it could not be listed again']);
    asked = 0; await m.sweep(SIMS, {}, { ...slow, simulators: { ...simulators, list: () => (asked++ ? [] : [sim('left')]) } }); assert.deepEqual(said(), [], 'somebody else deleted it');
  } finally { m.done(); }
});

test('a real Mac: simctl deletes an unused simulator somebody made, and Xcode\'s own and a started one stay', { skip: !process.env.REAL_BUILDS && 'set REAL_BUILDS=1 on a Mac with Xcode' }, async () => {
  const limit = 5 * 60000, simctl = (...a) => { try { return execFileSync('xcrun', ['simctl', ...a], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: limit }).trim(); } catch (e) { throw e.code === 'ETIMEDOUT' ? new Error(`simctl ${a[0]} did not finish within its ${limit / 60000} minutes`) : e; } }, user = path.join(os.userInfo().homedir);
  const m = mac(), made = [], { simulators } = realDiskDeps({ home: user, state: path.join(m.home, 'st') }), list = () => simulators.list() ?? assert.fail('simctl did not list the simulators within its limit'), get = (u) => list().find((d) => d.udid === u);
  // The type and iOS of one that is there: Xcode also lists types that no installed iOS runs.
  const [runtime, type] = Object.entries(JSON.parse(simctl('list', '-j', 'devices')).devices).flatMap(([r, ds]) => ds.filter((d) => d.isAvailable && d.name.startsWith('iPhone')).map((d) => [r, { identifier: d.deviceTypeIdentifier, name: d.name }])).at(-1);
  const make = (name) => { const u = simctl('create', name, type.identifier, runtime); made.push(u); return u; };
  try {
    const own = list().filter((d) => d.name === d.type).map((d) => d.udid); assert.ok(own.length > 0, 'the runner has Xcode\'s own'); console.log(`${own.length} named after their type, ${list().filter((d) => d.own).length} recorded as macOS's own`);
    const [left, on, typed] = [make('left-over'), make('in-use'), make(type.name)], first = list().find((d) => d.own), before = get(on).used;
    assert.ok(first, 'macOS records its own'); assert.ok(![left, on, typed].some((u) => get(u).own)); simctl('rename', first.udid, 'renamed'); // recorded, so it stays under any name
    simctl('boot', on); simctl('bootstatus', on); console.log('starting it moved its last use:', get(on).used > before);
    // A simulator that is starting slows a hosted Mac until `ps` alone takes most of its 60 s limit (#1779). A sweep keeps what it
    // can't check, says so, and a later one takes it: so only that reason is worth another sweep, and any other fails here by name.
    const until = Date.now() + 8 * 60000, sweep = async (now) => {
      for (let i = 1; ; i++) {
        m.lines.length = 0;
        const { kept } = await m.sweep(diskPruneSettings({ idle_simulators: true }), {}, { simulators, now: () => now }), said = [JSON.stringify(kept), ...m.lines.filter((l) => /simulator/.test(l))].join('\n'); console.log(`sweep ${i} kept ${said}`);
        if (!/could not be listed|no time left/.test(said)) return { said, there: new Map(list().map((d) => [d.udid, d])) };
        assert.ok(i < 4 && Date.now() < until, `sweep ${i} still could not check every simulator: ${said}`);
      }
    };
    let { said, there } = await sweep(Date.now()); assert.ok([left, on, typed].every((u) => there.has(u)), `just made, so all stay: ${said}`);
    ({ said, there } = await sweep(m.now)); assert.ok(!there.has(left), `the sweep kept left-over: ${said}`); assert.equal(there.get(on)?.state, 'Booted', said); assert.ok(there.has(typed), said); assert.ok(own.every((u) => there.has(u)), said); assert.equal(there.get(first.udid)?.name, 'renamed', said);
    assert.equal(fs.existsSync(path.join(user, 'Library', 'Developer', 'CoreSimulator', 'Devices', left)), false);
    simctl('shutdown', on); ({ said, there } = await sweep(Date.now())); assert.equal(there.get(on)?.state, 'Shutdown', `it was used just now: ${said}`);
  } finally { try { const f = list().find((d) => d.name === 'renamed'); if (f) simctl('rename', f.udid, f.type); } catch { /* a runner */ } try { simctl('shutdown', made[1]); } catch { /* already */ } for (const u of made) { try { simctl('delete', u); } catch { /* deleted */ } } m.done(); }
});

test('real output of Xcode, SwiftPM and Cargo goes whole, and nothing of it is copied out', { skip: !process.env.REAL_BUILDS && 'set REAL_BUILDS=1 on a Mac with Xcode and Cargo' }, async () => {
  const m = mac(), pkg = path.join(m.pad, 'pkg'), dep = path.join(m.home, 'dep'), run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 28 });
  try {
    write(path.join(dep, 'Package.swift'), '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "dep", products: [.library(name: "Dep", targets: ["Dep"])], targets: [.target(name: "Dep")])\n');
    write(path.join(dep, 'Sources', 'Dep', 'd.swift'), 'public let d = 1\n');
    execFileSync('git', ['init', '-q', dep]); git(dep, 'add', '.'); git(dep, 'commit', '-qm', 'd'); git(dep, 'tag', '1.0.0');
    write(path.join(pkg, 'Package.swift'), `// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "demo", dependencies: [.package(url: "file://${dep}", from: "1.0.0")], targets: [.executableTarget(name: "demo", dependencies: [.product(name: "Dep", package: "dep")])])\n`);
    write(path.join(pkg, 'Sources', 'demo', 'main.swift'), 'import Dep\nprint(d)\n');
    run('swift', ['build'], pkg);
    run('xcodebuild', ['build', '-scheme', 'demo', '-destination', 'platform=macOS', '-derivedDataPath', path.join(m.pad, 'dd')], pkg);
    write(path.join(m.pad, 'crate', 'Cargo.toml'), '[package]\nname = "c"\nversion = "0.1.0"\nedition = "2021"\n'); write(path.join(m.pad, 'crate', 'src', 'main.rs'), 'fn main() {}\n');
    run('cargo', ['build', '-q'], path.join(m.pad, 'crate')); run('cargo', ['build', '-q', '--target-dir', path.join(m.pad, 'tgt')], path.join(m.pad, 'crate'));
    console.log(`Xcode wrote: ${fs.readdirSync(path.join(m.pad, 'dd')).join(', ')}`);
    assert.ok(isXcodeOutput(path.join(m.pad, 'dd')));
    // Built just now, all of it stays by the real clock.
    await m.sweep(ON, {}, { now: Date.now }); assert.deepEqual(fs.readdirSync(m.pad).sort(), ['crate', 'dd', 'pkg', 'tgt']);
    const r = await m.sweep();
    console.log(m.lines.join('\n'));
    assert.deepEqual(fs.readdirSync(m.pad), []);
    const saved = Object.fromEntries(r.removed.map((x) => [path.basename(x.dir), x.saved ? files(path.join(x.saved, 'files')) : []]));
    assert.deepEqual(saved, { crate: ['Cargo.lock', 'Cargo.toml', 'src/main.rs'], dd: [], pkg: ['Package.resolved', 'Package.swift', 'Sources/demo/main.swift'], tgt: [] });
  } finally { m.done(); }
});
