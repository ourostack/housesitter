// The Rust build folder all checkouts share: single stale builds go, under cargo's own locks, and the folder itself stays.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { clearReplaced, moveStale, sharedCargoTarget, trimSharedCargoTarget } from '../src/shared-cargo-target.mjs';

const H = 3600000, mac = { skip: process.platform !== 'darwin' && 'lockf and lsof are a Mac\'s' };
const opts = { quiet: 2 * H, publishedQuiet: 168 * H, commands: '/sbin/launchd\n' };

function home(t, config = (dir) => `[build]\njobs = 4\ntarget-dir = "${dir}" # shared\n`) {
  const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shared-target-'))), dir = path.join(h, 'pool'), debug = path.join(dir, 'debug');
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  fs.mkdirSync(path.join(h, '.cargo')); fs.mkdirSync(debug, { recursive: true });
  fs.writeFileSync(path.join(h, '.cargo', 'config.toml'), config(dir));
  fs.writeFileSync(path.join(dir, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55');
  for (const l of ['.cargo-lock', '.cargo-build-lock']) fs.writeFileSync(path.join(debug, l), '');
  return { h, dir, debug };
}
function age(dir, hours) {
  const at = new Date(Date.now() - hours * H);
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) age(p, hours); else fs.utimesSync(p, at, at); }
  fs.utimesSync(dir, at, at);
}
function unit(debug, crate, hash, hours, source = '/Users/me/code/app/src/lib.rs') {
  const u = path.join(debug, 'build', crate, hash);
  fs.mkdirSync(path.join(u, 'fingerprint'), { recursive: true }); fs.mkdirSync(path.join(u, 'out'));
  fs.writeFileSync(path.join(u, 'fingerprint', 'lib'), 'x'); fs.writeFileSync(path.join(u, 'out', `${crate}.rlib`), 'y'.repeat(9000));
  fs.writeFileSync(path.join(u, 'out', `${crate}.d`), `${u}/out/${crate}.rlib: ${source}\n`);
  age(u, hours); return u;
}
function cache(debug, name, hours) { const d = path.join(debug, 'incremental', name); fs.mkdirSync(path.join(d, 's-1'), { recursive: true }); fs.writeFileSync(path.join(d, 's-1', 'dep-graph.bin'), 'z'); age(d, hours); return d; }
const there = (...ps) => ps.map((p) => fs.existsSync(p));

test('the shared folder is the one cargo\'s config names, and only a real, tagged folder with no checkout in it', (t) => {
  const a = home(t); assert.equal(sharedCargoTarget(a.h), a.dir);
  assert.equal(sharedCargoTarget(home(t, (d) => `build.target-dir = '${d}'\n`).h)?.endsWith('/pool'), true);
  assert.equal(sharedCargoTarget(home(t, () => '[build]\njobs = 4\n').h), null);
  assert.equal(sharedCargoTarget(home(t, (d) => `[other]\ntarget-dir = "${d}"\n`).h), null);
  assert.equal(sharedCargoTarget(home(t, () => '[build]\ntarget-dir = "target"\n').h), null);
  fs.writeFileSync(path.join(a.dir, 'Cargo.toml'), ''); assert.equal(sharedCargoTarget(a.h), null);
  fs.rmSync(path.join(a.dir, 'Cargo.toml')); fs.rmSync(path.join(a.dir, 'CACHEDIR.TAG')); assert.equal(sharedCargoTarget(a.h), null);
  fs.rmSync(path.join(a.h, '.cargo'), { recursive: true }); assert.equal(sharedCargoTarget(a.h), null);
});

test('stale builds and caches go; fresh ones, published crates, cargo\'s locks and the finished programs stay', mac, (t) => {
  const { dir, debug } = home(t), registry = '/Users/me/.cargo/registry/src/index/serde-1/src/lib.rs';
  const old = unit(debug, 'app', 'a1', 3), fresh = unit(debug, 'app', 'a2', 1), dep = unit(debug, 'serde', 'b1', 30, registry), ancient = unit(debug, 'serde', 'b2', 200, registry);
  const c1 = cache(debug, 'app-1', 3), c2 = cache(debug, 'app-2', 0.5), legacy = path.join(debug, 'build', 'ring-123'); fs.mkdirSync(path.join(legacy, 'out'), { recursive: true }); age(legacy, 90);
  fs.writeFileSync(path.join(debug, 'app'), 'program');
  const dry = trimSharedCargoTarget(dir, { ...opts, dry: true }); assert.equal(dry.removed, 3); assert.deepEqual(there(old, ancient, c1), [true, true, true]);
  const r = trimSharedCargoTarget(dir, opts);
  assert.deepEqual({ removed: r.removed, kept: r.kept, busy: r.busy }, { removed: 3, kept: 0, busy: 0 }); assert.ok(r.bytes >= 18000);
  assert.deepEqual(there(old, ancient, c1), [false, false, false]);
  assert.deepEqual(there(fresh, dep, c2, legacy, path.join(debug, 'app'), path.join(debug, '.cargo-lock')), Array(6).fill(true));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['CACHEDIR.TAG', 'debug']);
});

test('while a build holds any of cargo\'s locks nothing goes, and the next pass takes it', mac, async (t) => {
  for (const lock of ['.cargo-lock', '.cargo-build-lock']) {
    const { dir, debug } = home(t), old = unit(debug, 'app', 'a1', 3);
    const build = spawn('/usr/bin/lockf', ['-k', path.join(debug, lock), '/bin/sh', '-c', 'echo on; read x'], { stdio: ['pipe', 'pipe', 'ignore'] });
    await once(build.stdout, 'data');
    const r = trimSharedCargoTarget(dir, { ...opts, lockWait: 1 });
    assert.deepEqual([r.removed, r.busy, fs.existsSync(old)], [0, 1, true]);
    build.stdin.end('\n'); await once(build, 'exit');
    assert.equal(trimSharedCargoTarget(dir, opts).removed, 1);
  }
});

const on = (o = {}) => ({ openFiles: () => 'p1\nn/dev/null\n', commands: () => '/sbin/launchd\n', clock: Date.now, ...o });

test('a build a process has open stays, and everything does when open files can\'t be listed', (t) => {
  const { dir, debug } = home(t), a = unit(debug, 'app', 'a1', 3), b = unit(debug, 'app', 'a10', 3), c = cache(debug, 'app-1', 3), o = { ...opts, now: Date.now() }, aside = path.join(dir, 'aside');
  assert.deepEqual(moveStale(debug, aside, [a, b, c], o, on({ openFiles: () => null })), { moved: 0, bytes: 0, kept: 3 });
  const r = moveStale(debug, aside, [a, b, c], o, on({ openFiles: () => `p12\nftxt\nn${a}/out/app\nn${c}/s-1/dep-graph.bin\n` }));
  assert.deepEqual([r.moved, r.kept], [1, 2]); assert.deepEqual(there(a, b, c), [true, false, true]);
});

test('while cargo runs tests or a program only caches go, since it may not have started everything; a build keeps its locks itself', (t) => {
  for (const [line, goes] of [['/Users/me/.rustup/toolchains/x/bin/cargo test --locked', false], ['cargo +stable run', false], ['cargo-nextest nextest run', false], ['/Users/me/.cargo/bin/cargo-llvm-cov llvm-cov', false], ['cargo', false], [null, false], ['/x/bin/cargo build --tests', true], ['/x/bin/cargo +stable clippy', true], ['vim cargo test', true]]) {
    const { dir, debug } = home(t), a = unit(debug, 'app', 'a1', 3), c = cache(debug, 'app-1', 3);
    moveStale(debug, path.join(dir, 'aside'), [a, c], { ...opts, commands: undefined, now: Date.now() }, on({ commands: () => line }));
    assert.deepEqual(there(a, c), [!goes, false], String(line));
  }
});

test('one written to since it was listed stays, and nothing moves after the end it was given', (t) => {
  const { dir, debug } = home(t), a = unit(debug, 'app', 'a1', 3), b = unit(debug, 'app', 'a2', 3), aside = path.join(dir, 'aside'), now = Date.now();
  age(a, 0); let asked = 0;
  assert.deepEqual([moveStale(debug, aside, [a], { ...opts, now }, on()).moved, moveStale(debug, aside, [b], { ...opts, now, end: 5 }, on({ clock: () => { asked++; return 5; } })).moved, asked], [0, 0, 1]);
  assert.deepEqual(there(a, b), [true, true]);
});

test('nothing reached through a link goes', mac, (t) => {
  const { h, dir, debug } = home(t), other = path.join(h, 'checkout', 'target', 'debug'); fs.mkdirSync(other, { recursive: true }); fs.writeFileSync(path.join(other, '.cargo-lock'), '');
  const theirs = unit(other, 'app', 'a1', 30), cached = cache(other, 'app-1', 30);
  fs.symlinkSync(path.dirname(other), path.join(dir, 'x')); fs.symlinkSync(path.join(other, 'build'), path.join(debug, 'build')); fs.symlinkSync(path.join(other, 'incremental'), path.join(debug, 'incremental'));
  assert.equal(trimSharedCargoTarget(dir, opts).removed, 0); assert.deepEqual(there(theirs, cached), [true, true]);
});

test('a read-only folder a build script left goes too, and what a run that was cut off had moved aside goes in the next one', mac, (t) => {
  const { dir, debug } = home(t), old = unit(debug, 'app', 'a1', 3), ro = path.join(old, 'out', 'assets'); fs.mkdirSync(ro); fs.writeFileSync(path.join(ro, 'f'), ''); age(old, 3); fs.chmodSync(ro, 0o555);
  fs.mkdirSync(path.join(dir, '.housesitter-removing-1', '0'), { recursive: true });
  assert.equal(trimSharedCargoTarget(dir, opts).removed, 1); assert.deepEqual(fs.readdirSync(dir).sort(), ['CACHEDIR.TAG', 'debug']);
});

// The objects of one run of the compiler, as rustc names them.
function objects(unit, run, hours, n = 3) {
  return Array.from({ length: n }, (_, i) => { const f = path.join(unit, 'out', `app-a1.0part${i}.${run}.rcgu.o`), at = new Date(Date.now() - hours * H); fs.writeFileSync(f, 'o'.repeat(9000)); fs.utimesSync(f, at, at); return f; });
}

test('objects of builds a later one replaced go, even from a fresh build while a test runs; the newest and everything else stay', mac, (t) => {
  const { dir, debug } = home(t), u = unit(debug, 'app', 'a1', 0), first = objects(u, '0aaa', 1.5), second = objects(u, '1bbb', 1), last = objects(u, '2ccc', 0.5);
  const alone = unit(debug, 'lib', 'b1', 1), only = objects(alone, '0aaa', 1), others = ['app-a1', 'app-a1.app.123-cgu.0.rcgu.o', 'libapp.rlib', 'notes.0aaa.o'].map((n) => path.join(u, 'out', n)); for (const f of others) fs.writeFileSync(f, 'x');
  const running = { ...opts, commands: '/x/bin/cargo test\n' };
  const dry = trimSharedCargoTarget(dir, { ...running, dry: true }); assert.deepEqual([dry.removed, dry.objects], [0, 6]); assert.ok(there(...first, ...second).every(Boolean));
  const r = trimSharedCargoTarget(dir, running); assert.deepEqual([r.removed, r.objects, r.busy], [0, 6, 0]); assert.equal(r.bytes, dry.bytes); assert.ok(r.bytes >= 54000);
  assert.ok(there(...first, ...second).every((x) => !x)); assert.ok(there(...last, ...only, ...others).every(Boolean));
  assert.equal(trimSharedCargoTarget(dir, running).objects, 0);
});

test('a build made unchanged from `incremental` keeps its objects, though a run that was cut off looks newer; each crate has its own newest', (t) => {
  const { debug } = home(t), u = unit(debug, 'app', 'a1', 1), first = objects(u, '0aaa', 3), cut = objects(u, '1bbb', 2, 1), now = first.map((f) => { const l = f.replace('0aaa', '2ccc'); fs.linkSync(f, l); return l; });
  const other = path.join(u, 'out', 'tool-b1.0part.3ddd.rcgu.o'), at = new Date(Date.now() - 5 * H); fs.writeFileSync(other, 'x'); fs.utimesSync(other, at, at);
  assert.equal(clearReplaced(debug, {}, on()).objects, 0); assert.ok(there(...first, ...cut, ...now, other).every(Boolean));
});

test('removing objects doesn\'t start a build\'s quiet time again', mac, (t) => {
  const { dir, debug } = home(t), u = unit(debug, 'app', 'a1', 1.5); objects(u, '0aaa', 1.8); objects(u, '1bbb', 1.5); age(path.join(u, 'fingerprint'), 1.5); fs.utimesSync(path.join(u, 'out'), new Date(Date.now() - 1.5 * H), new Date(Date.now() - 1.5 * H));
  assert.deepEqual([trimSharedCargoTarget(dir, opts).objects, fs.existsSync(u)], [3, true]);
  assert.equal(trimSharedCargoTarget(dir, { ...opts, now: Date.now() + 0.6 * H }).removed, 1);
});

test('a replaced object stays while it is open, when open files can\'t be listed, and after the end', (t) => {
  const { debug } = home(t), u = unit(debug, 'app', 'a1', 1), old = objects(u, '0aaa', 1, 2); objects(u, '1bbb', 0.5, 2);
  assert.deepEqual(clearReplaced(debug, {}, on({ openFiles: () => null })), { objects: 0, objectBytes: 0, objectsKept: 2 });
  assert.equal(clearReplaced(debug, { end: 5 }, on({ clock: () => 5 })).objects, 0);
  assert.equal(clearReplaced(debug, {}, on({ openFiles: () => `p1\nf3\nn${old[0]}\n` })).objects, 1); assert.deepEqual(there(...old), [true, false]);
});

test('while a build holds cargo\'s lock no object goes', mac, async (t) => {
  const { dir, debug } = home(t), u = unit(debug, 'app', 'a1', 0), old = objects(u, '0aaa', 1); objects(u, '1bbb', 0.5);
  const build = spawn('/usr/bin/lockf', ['-k', path.join(debug, '.cargo-lock'), '/bin/sh', '-c', 'echo on; read x'], { stdio: ['pipe', 'pipe', 'ignore'] });
  await once(build.stdout, 'data');
  const r = trimSharedCargoTarget(dir, { ...opts, lockWait: 1 }); build.stdin.end('\n'); await once(build, 'exit');
  assert.deepEqual([r.objects, r.busy], [0, 1]); assert.ok(there(...old).every(Boolean));
});
