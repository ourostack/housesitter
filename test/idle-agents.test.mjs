// The scratch and builds of agents that sit idle (src/idle-agents.mjs), on made-up files with real git, ps, lsof and renames.
// .github/workflows/idle-agents.yml runs this on a Mac too, with REAL_BUILDS=1 for output Xcode, SwiftPM and Cargo made there.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { buildSweep, buildSweepSummary, diskPruneSettings, realDiskDeps } from '../src/disk-prune.mjs';
import { ASIDE, SAVE, isXcodeOutput } from '../src/idle-agents.mjs';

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
  write(path.join(repo, '.gitignore'), 'dd\nDD4\nkeep.env\nnode_modules\n'); write(path.join(repo, 'a'));
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'a'); git(repo, 'remote', 'add', 'origin', origin); git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/x'); git(repo, 'fetch', '-q');
  const now = Date.now() + 48 * HOUR;
  const deps = { ...realDiskDeps({ home, state: path.join(home, 'st'), sharedTmp: tmp, claudeTmp: tmp, repoRoots: [path.join(home, 'code')], laneRoots: [] }), now: () => now, usage: () => ({ free: 300 * GIB, size: 460 * GIB }), sweepLog: (r) => rows.push(r) };
  const sweep = (t = ON, opts = {}, more = {}) => buildSweep({ ...opts, t }, { ...deps, ...more }, (l) => lines.push(l));
  const rescue = path.join(home, 'AgentBundles', 'disk-rescue');
  return { home, session, pad, repo, origin, now, rows, lines, sweep, deps, rescue, clone: (d) => execFileSync('git', ['clone', '-q', '-b', 'x', origin, d], { stdio: 'pipe' }), done: () => fs.rmSync(home, { recursive: true, force: true }) };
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
    git(m.repo, 'worktree', 'add', '-q', '--detach', at('linked', 'wt'));
    git(m.repo, 'worktree', 'add', '-q', '--detach', at('locked', 'wt')); git(m.repo, 'worktree', 'lock', at('locked', 'wt'));
    m.clone(at('unpushed')); write(at('unpushed', 'b')); git(at('unpushed'), 'add', '.'); git(at('unpushed'), 'commit', '-qm', 'b');
    m.clone(at('unsaved')); write(at('unsaved', 'b'));
    for (const n of ['hour', 'fresh-inside', 'open', 'cwd', 'named']) write(at(n, 'deep', 'f'));
    write(at('vaulted', 'vault', 'f')); write(at('loose.txt')); write(path.join(m.session, 'tasks', 'old', 'f'));
    fs.symlinkSync(at('notes'), at('link'));
    age(m.session); age(path.join(m.repo, 'dd')); age(path.join(m.repo, 'DD4'));
    fs.utimesSync(at('hour', 'deep', 'f'), new Date(m.now - HOUR), new Date(m.now - HOUR));
    fs.utimesSync(at('fresh-inside', 'deep'), new Date(m.now - 23 * HOUR), new Date(m.now - 23 * HOUR));
    write(path.join(m.repo, 'in-use')); // the agent in the checkout, and what it works on
    kids.push(await holding({ file: at('open', 'deep', 'f') }), await holding({ cwd: at('cwd', 'deep') }), await holding({ args: [`dir=${at('named')}`] }), await holding({ cwd: m.repo }));
    const before = files(m.home);

    await m.sweep({}); assert.deepEqual(files(m.home).filter((f) => !f.startsWith('st/')), before, 'with the setting off nothing goes');
    const p = await m.sweep({}, { dry_run: true });
    assert.deepEqual(files(m.home).filter((f) => !f.startsWith('st/')), before, 'a dry run removes nothing');
    assert.deepEqual(p.removed, []); assert.match(buildSweepSummary(p), /With disk_prune\.idle_agents on, it would also free .* from 7 folder/);

    const r = await m.sweep();
    assert.deepEqual(fs.readdirSync(m.pad).sort(), ['cwd', 'fresh-inside', 'hour', 'link', 'locked', 'loose.txt', 'named', 'open', 'unpushed', 'unsaved', 'vaulted']);
    assert.deepEqual(fs.readdirSync(m.repo).sort(), ['.git', '.gitignore', 'a', 'in-use'], 'both builds left the checkout an agent works in');
    assert.ok(fs.existsSync(path.join(m.session, 'tasks', 'old', 'f')));
    assert.deepEqual(p.with_idle_agents.removed.map((x) => x.dir).sort(), r.removed.map((x) => x.dir).sort(), 'the preview named the same folders');
    assert.doesNotMatch(git(m.repo, 'worktree', 'list'), /linked/); assert.match(git(m.repo, 'worktree', 'list'), /locked/);
    const saved = Object.fromEntries(r.removed.filter((x) => x.saved).map((x) => [path.basename(x.dir), files(x.saved)]));
    assert.deepEqual(saved, { notes: ['plan.md', 'run.log'], pushed: ['keep.env'], sealed: ['mod/f.go'] });
    const notes = r.removed.find((x) => x.dir.endsWith('notes'));
    assert.equal(notes.left_out, 1); assert.equal(fs.readFileSync(path.join(notes.saved, 'plan.md'), 'utf8'), 'plan'); assert.equal(fs.statSync(m.rescue).mode & 0o777, 0o700);
    const why = (n) => m.lines.filter((l) => l.includes(`kept scratch ${at(n)}: `)).at(-1)?.split(`${at(n)}: `)[1];
    assert.deepEqual(Object.fromEntries(['open', 'cwd', 'named', 'unpushed', 'unsaved', 'locked', 'vaulted'].map((n) => [n, why(n)])), {
      open: 'a process has it open', cwd: 'a process has it open', named: 'a running command names it', unpushed: 'a git checkout in it has commits that are not on a remote',
      unsaved: 'a git checkout in it has uncommitted or untracked changes', locked: 'a git worktree in it is locked', vaulted: 'it holds AgentBundles or a vault',
    });
    assert.equal(r.kept['idle agents: scratch: it changed within 24 h'], 2);
  } finally { for (const k of kids) k.kill(); m.done(); }
});

test('a folder used at the last moment, or that cannot be copied out, keeps its name and every file', async () => {
  const m = mac(), dir = path.join(m.pad, 'x'), aside = dir + ASIDE;
  try {
    write(path.join(dir, 'f'), 'mine'); age(m.pad);
    await m.sweep(ON, {}, { openFresh: (p) => (p === aside ? [1] : false) });
    assert.deepEqual(files(m.pad), ['x/f']);
    // Written just after the last look at it under its own name, with an old modification time.
    await m.sweep(ON, {}, { openFresh: (p) => { if (p === dir) { fs.utimesSync(path.join(dir, 'f'), m.now / 1000, m.now / 1000); } return false; } });
    assert.deepEqual(files(m.pad), ['x/f']); age(m.pad);
    write(path.join(m.home, 'AgentBundles'), 'a file is in the way');
    await m.sweep(); assert.deepEqual(files(m.pad), ['x/f']); fs.rmSync(path.join(m.home, 'AgentBundles'));
    // A run that was stopped half way.
    fs.renameSync(dir, aside); await m.sweep({}, { dry_run: true }); assert.deepEqual(files(m.pad), [`x${ASIDE}/f`]);
    await m.sweep(); assert.deepEqual(files(m.pad), ['x/f']);
    await m.sweep(ON, {}, { idle: () => ({ ...m.deps.idle(), commands: () => null }) }); assert.deepEqual(files(m.pad), ['x/f'], 'no answer from ps keeps everything');
    for (let i = 0; i <= SAVE.files; i++) fs.writeFileSync(path.join(dir, `n${i}`), ''); age(m.pad);
    await m.sweep(); assert.ok(fs.existsSync(dir), 'too many small files to copy out');
  } finally { m.done(); }
});

test('Xcode output is known by what it holds, and never when anything else lies beside it or Git tracks a file in it', async () => {
  const m = mac(), sources = path.join(m.pad, 'sources'), kept = path.join(m.repo, 'dd');
  try {
    xcode(sources); assert.ok(isXcodeOutput(sources)); write(path.join(sources, 'main.swift')); assert.equal(isXcodeOutput(sources), false);
    xcode(kept); git(m.repo, 'add', '-f', 'dd/info.plist'); age(m.repo);
    await m.sweep(); assert.ok(fs.existsSync(kept));
  } finally { m.done(); }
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
    const saved = Object.fromEntries(r.removed.map((x) => [path.basename(x.dir), x.saved ? files(x.saved) : []]));
    assert.deepEqual(saved, { crate: ['Cargo.lock', 'Cargo.toml', 'src/main.rs'], dd: [], pkg: ['Package.resolved', 'Package.swift', 'Sources/demo/main.swift'], tgt: [] });
  } finally { m.done(); }
});
