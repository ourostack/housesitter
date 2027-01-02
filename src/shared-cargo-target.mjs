// The one Rust build folder a Mac's cargo config shares between all checkouts (`build.target-dir` in ~/.cargo/config.toml). It is beside
// no Cargo.toml, so the build-output stage never finds it, and cargo itself removes nothing: on a Mac with many agents it grew by
// 15 GiB in three hours. Checkouts of one repository write to the same builds, and each rebuild leaves the object files of the one it
// replaced, so those go too, however new the build is.
// This takes single builds out of it, not the folder, which is never quiet. Cargo's own locks are held while they are moved aside,
// so no build meets a folder that is half gone; a build that needs one later makes it again.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LOCKS = ['.cargo-lock', '.cargo-build-lock', '.cargo-artifact-lock'];
const ASIDE = '.housesitter-removing-';
const real = fs.realpathSync.native; // as the disk spells it, which is how lsof prints it
// A folder that is really there: one reached through a link may be somebody's checkout.
const isDir = (p) => { try { return fs.lstatSync(p).isDirectory() && real(p) === p; } catch { return false; } };
const names = (p) => { try { return fs.readdirSync(p); } catch { return []; } };

/** The shared build folder that config names, or null: an absolute path to a real folder with cargo's tag, holding no checkout. */
export function sharedCargoTarget(home) {
  let text = null;
  for (const f of ['config.toml', 'config']) { try { text = fs.readFileSync(path.join(home, '.cargo', f), 'utf8'); break; } catch { /* the other name */ } }
  let section = '', dir = null;
  for (const line of (text || '').split('\n')) {
    const head = /^\s*\[\s*"?([^\]"]+)"?\s*\]\s*(#.*)?$/.exec(line);
    if (head) { section = head[1].trim(); continue; }
    const set = /^\s*("?build"?\s*\.\s*)?"?target-dir"?\s*=\s*(?:"([^"\\]+)"|'([^']+)')\s*(#.*)?$/.exec(line);
    if (set && (set[1] ? section === '' : section === 'build')) dir = set[2] ?? set[3];
  }
  if (!dir || !path.isAbsolute(dir)) return null;
  try { dir = real(dir); } catch { return null; }
  return isDir(dir) && fs.existsSync(path.join(dir, 'CACHEDIR.TAG')) && !['.git', 'Cargo.toml'].some((n) => fs.existsSync(path.join(dir, n))) ? dir : null;
}

// A profile's folder (`debug`, `release`, `<triple>/debug`) is where cargo keeps its lock.
const profilesIn = (dir) => names(dir).map((n) => path.join(dir, n)).filter(isDir).flatMap((p) => [p, ...names(p).map((n) => path.join(p, n)).filter(isDir)])
  .filter((p) => fs.existsSync(path.join(p, '.cargo-lock')));

// Bytes, and when anything in it last changed: Infinity (so it stays) when some of it can't be read.
function look(dir) {
  let bytes = 0, newest = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), s = fs.lstatSync(p);
      newest = Math.max(newest, s.mtimeMs);
      if (e.isDirectory()) walk(p); else if (s.nlink === 1) bytes += s.blocks * 512; // a second name elsewhere keeps its space
    }
  };
  try { newest = fs.lstatSync(dir).mtimeMs; walk(dir); } catch { newest = Infinity; }
  return { dir, bytes, newest };
}

// A build of a published crate serves every checkout, so it stays longer. One whose sources can't be read counts as such a build.
function published(unit) {
  const out = path.join(unit, 'out'), dep = names(out).find((n) => n.endsWith('.d'));
  try { return /\/(registry\/src|git\/checkouts)\/|\/rustlib\//.test(fs.readFileSync(path.join(out, dep), 'utf8')); } catch { return true; }
}

const listDirs = (p) => (isDir(p) ? names(p).map((n) => path.join(p, n)).filter(isDir) : []);
const isCache = (profile, dir) => path.dirname(dir) === path.join(profile, 'incremental');

/** The builds in one profile that nothing wrote to for `quiet` ms (`publishedQuiet` for published crates), each with its size. */
export function staleBuilds(profile, { now, quiet, publishedQuiet }) {
  // One folder a build: `build/<crate>/<hash>`. Cargo's older layout spreads a build over several folders, so only its `incremental` goes.
  const units = listDirs(path.join(profile, 'build')).flatMap(listDirs).filter((u) => isDir(path.join(u, 'fingerprint')) && isDir(path.join(u, 'out')));
  return [...listDirs(path.join(profile, 'incremental')), ...units].map(look)
    .filter((x) => now - x.newest >= quiet && (now - x.newest >= publishedQuiet || isCache(profile, x.dir) || !published(x.dir)));
}

const OBJECT = /^([^.]+)\.[0-9a-z]+\.([0-9a-z]+)\.rcgu\.o$/; // `<crate>-<hash>.<part>.<run of the compiler>.rcgu.o`
/** In one profile, the object files a later run of the compiler replaced: [{ file, bytes }]. rustc names them after its run and never removes them.
 * A program or library there was made from the newest run's, and holds its own code: the others only name the lines in a backtrace of an older one.
 * One with a second name stays: it may be one the newest run took unchanged, old time and all, from `incremental`. Some only older runs share
 * stay that way too, until the whole build goes. */
export function replacedObjects(profile) {
  return listDirs(path.join(profile, 'build')).flatMap(listDirs).map((u) => path.join(u, 'out')).filter(isDir).flatMap((out) => {
    const crates = new Map(); // crate -> its newest time in each run, and the files
    for (const n of names(out)) {
      const [, crate, run] = OBJECT.exec(n) ?? []; if (!run) continue;
      const file = path.join(out, n); let s; try { s = fs.lstatSync(file); } catch { continue; }
      if (!s.isFile()) continue;
      const c = crates.get(crate) ?? { runs: new Map(), files: [] }; crates.set(crate, c);
      c.runs.set(run, Math.max(c.runs.get(run) ?? 0, s.mtimeMs));
      if (s.nlink === 1) c.files.push({ run, file, bytes: s.blocks * 512 });
    }
    return [...crates.values()].flatMap(({ runs, files }) => { const last = Math.max(...runs.values()); return files.filter((x) => runs.get(x.run) < last).map(({ file, bytes }) => ({ file, bytes })); });
  });
}

const said = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60000, maxBuffer: 1 << 29 }); return !r.error && !r.signal && r.stdout ? r.stdout : null; };
const onThisMac = { openFiles: () => said('/usr/sbin/lsof', ['-nPw', '-Fn']), commands: () => said('/bin/ps', ['-axww', '-o', 'command=']), clock: Date.now };

// Cargo lets its locks go before it runs what it built, and may still need a test program it hasn't started. A command that only builds
// keeps them to its end; any other one, a plugin included, counts as running something.
// A test program some other script kept the path of isn't seen here: the quiet time is all that covers it.
const LOCKED = /^\S+ (\+\S+ )?(build|b|check|c|clippy|doc|d|fix|fmt|metadata|rustc|fetch|update|tree|locate-project)( |$)/;
const runs = (commands) => commands === null || commands.split('\n').some((l) => /^(\S*\/)?cargo(-[\w-]+)?( |$)/.test(l) && !LOCKED.test(l));

/** Removes what `replacedObjects` finds, except a file that is open, until `end`. Run with cargo's locks held; a running test needs none of them. */
export function clearReplaced(profile, { end = Infinity }, on = onThisMac) {
  const r = { objects: 0, objectBytes: 0, objectsKept: 0 }, found = replacedObjects(profile), files = found.length ? on.openFiles() : '';
  if (files === null) return { ...r, objectsKept: found.length };
  const open = new Set(files.split('\n').filter((l) => l.startsWith(`n${profile}/`)).map((l) => l.slice(1))), times = new Map();
  for (const { file, bytes } of found) {
    if (on.clock() >= end) break;
    if (open.has(file)) { r.objectsKept++; continue; }
    const out = path.dirname(file);
    try { if (!times.has(out)) times.set(out, fs.statSync(out)); fs.unlinkSync(file); r.objects++; r.objectBytes += bytes; } catch { r.objectsKept++; }
  }
  for (const [out, s] of times) try { fs.utimesSync(out, s.atimeMs / 1000, s.mtimeMs / 1000); } catch { /* it only waits longer */ } // this wasn't a build, so its quiet time goes on
  return r;
}

/** Moves those of `dirs` that are still stale and that nothing uses into `aside`, until `end`. Run with cargo's locks held. */
export function moveStale(profile, aside, dirs, { now, quiet, end = Infinity, commands }, on = onThisMac) {
  const r = { moved: 0, bytes: 0, kept: 0 }; if (!dirs.length) return r;
  const caches = runs(commands ?? on.commands()), files = on.openFiles();
  if (files === null) return { ...r, kept: dirs.length };
  const used = new Set(files.split('\n').filter((l) => l.startsWith(`n${profile}/`)).map((l) => l.slice(profile.length + 2).split('/')).map((p) => p.slice(0, p[0] === 'build' ? 3 : 2).join('/')));
  fs.mkdirSync(aside, { recursive: true });
  for (const dir of dirs) {
    if (used.has(path.relative(profile, dir)) || (caches && !isCache(profile, dir))) { r.kept++; continue; }
    const x = look(dir);
    if (!isDir(dir) || now - x.newest < quiet || on.clock() >= end) { r.kept++; continue; }
    try { fs.renameSync(dir, path.join(aside, String(r.moved))); r.moved++; r.bytes += x.bytes; } catch { r.kept++; }
  }
  return r;
}

// Removes what was moved aside. A build script can leave read-only folders; what still won't go waits, and holds nothing else up.
function clear(aside, late) {
  const writable = (d) => { fs.chmodSync(d, 0o700); for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) writable(path.join(d, e.name)); };
  for (const n of names(aside)) {
    if (late()) return;
    const p = path.join(aside, n), rm = () => fs.rmSync(p, { recursive: true, force: true });
    try { rm(); } catch { try { writable(p); rm(); } catch { /* the next pass tries again */ } }
  }
  try { fs.rmdirSync(aside); } catch { /* something in it stayed, or it was never made */ }
}

/**
 * Trims the shared build folder. A profile a build is using for the whole `lockWait` (seconds, for each lock) is left for the next pass.
 * `commands` stands in for the running commands in a test. Returns { removed, objects, bytes, kept, busy }; `removed` counts builds, `objects` files of replaced ones. A dry run takes no lock, asks nothing about use and changes nothing.
 */
export function trimSharedCargoTarget(dir, { now = Date.now(), quiet, publishedQuiet, dry = false, lockWait = 20, late = () => false, commands }) {
  const total = { removed: 0, objects: 0, bytes: 0, kept: 0, busy: 0 };
  // What a run that was cut off had already moved.
  if (!dry) for (const n of names(dir)) if (n.startsWith(ASIDE) && isDir(path.join(dir, n))) clear(path.join(dir, n), late);
  for (const profile of profilesIn(dir)) {
    if (late()) break;
    const stale = staleBuilds(profile, { now, quiet, publishedQuiet }), replaced = replacedObjects(profile);
    if (dry) {
      const left = replaced.filter((x) => !stale.some((b) => x.file.startsWith(`${b.dir}/`)));
      total.removed += stale.length; total.objects += left.length; total.bytes += [...stale, ...left].reduce((n, x) => n + x.bytes, 0); continue;
    }
    if (!stale.length && !replaced.length) continue;
    const aside = path.join(dir, `${ASIDE}${process.pid}-${path.relative(dir, profile).replaceAll('/', '-')}`), wait = LOCKS.length * lockWait * 1000;
    // Ending this command ends only the first `lockf`, so the one that moves things stops by itself, well before that.
    const opts = { now, quiet, end: Date.now() + wait + 150000, commands }, self = [process.execPath, fileURLToPath(import.meta.url), profile, aside, JSON.stringify(opts)];
    // `lockf` takes the same lock cargo does, and -k leaves the file: cargo has it open. All three, as a newer cargo may be about to make one.
    const cmd = LOCKS.reduceRight((rest, l) => ['/usr/bin/lockf', '-k', '-s', '-t', String(lockWait), path.join(profile, l), ...rest], self);
    const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', input: JSON.stringify(stale.map((x) => x.dir)), timeout: wait + 240000 });
    let did = null; try { did = JSON.parse(r.stdout); } catch { /* a lock wasn't free, or it was ended */ }
    if (did) { total.removed += did.moved; total.objects += did.objects; total.bytes += did.bytes + did.objectBytes; total.kept += did.kept + did.objectsKept; } else total.busy++;
    clear(aside, late);
  }
  return total;
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , profile, aside, opts] = process.argv;
  const moved = moveStale(profile, aside, JSON.parse(fs.readFileSync(0, 'utf8')), JSON.parse(opts));
  process.stdout.write(JSON.stringify({ ...moved, ...clearReplaced(profile, JSON.parse(opts)) }));
}
