// What agents that sit idle for days leave behind, for `housesitter build-sweep` with `disk_prune.idle_agents` on: each folder in a
// Claude Code session's scratchpad is judged by itself, whether or not the session still runs. One goes only when nothing in it
// changed for a day, no process has it open or names it or its scratchpad, and every git checkout in it is clean and pushed. Its small files and its
// logs are copied out first. The session's own records (its history, `tasks`, `images`) and files lying loose in the scratchpad stay.
import fs from 'node:fs';
import path from 'node:path';

// A folder being removed is renamed first, so nothing can start using it meanwhile: to ASIDE for the last checks and the copies, which
// a later run undoes, then to EMPTYING, which a later run finishes, so a half-empty folder never gets its own name back.
export const ASIDE = '.housesitter-removing', EMPTYING = '.housesitter-emptying';
export const SAVE = { file: 10 * 1048576, total: 200 * 1048576, files: 5000 }; // what is copied out of one folder at most; a folder with more small files stays
const PROTECTED = /^(AgentBundles|vault|vm-extra\.img)$/i;
const LOG = /\.(log|jsonl)$/i;
const has = (...p) => fs.existsSync(path.join(...p));

// Xcode's derived data under any name (`dd`, `DD4`): known by what it holds. One other entry beside Xcode's own, such as sources when
// somebody built into the project folder itself, and it is not only build output.
export function isXcodeOutput(dir) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  const holds = (n, kind) => ents.some((e) => e.name === n && e[kind]());
  return (holds('ModuleCache.noindex', 'isDirectory') || (holds('info.plist', 'isFile') && holds('Build', 'isDirectory')))
    && ents.every((e) => /^(Build|Index|Logs|SourcePackages|TextIndex|info\.plist|\.DS_Store|.+\.noindex)$/.test(e.name));
}

// What a tool makes again: 'xcode', 'swiftpm', 'cargo' (under any name, by the cache mark and record it writes) or 'packages'; or null.
function outputKind(dir) {
  const name = path.basename(dir);
  if (name === 'node_modules' || name === '__pycache__' || (/^\.?venv$/.test(name) && has(dir, 'pyvenv.cfg'))) return 'packages';
  if (name === '.build' && has(dir, '..', 'Package.swift')) return 'swiftpm';
  if (has(dir, 'CACHEDIR.TAG') && has(dir, '.rustc_info.json')) return 'cargo';
  return isXcodeOutput(dir) ? 'xcode' : null;
}
// Cargo's own entries at the top of its folder; anything else there is somebody's.
const CARGO = /^(CACHEDIR\.TAG|\.rustc_info\.json|\.rustdoc_fingerprint\.json|\.future-incompat-report\.json|\.cargo-lock|debug|release|doc|package|tmp|build|(aarch64|arm|x86_64|i\d86|wasm|riscv|thumb)\w*-[\w.-]+)$/;
// The clones of packages Xcode and SwiftPM keep: the one place in build output where a git checkout is not somebody's work.
const PACKAGE_CLONES = { xcode: ['SourcePackages/checkouts', 'SourcePackages/repositories'], swiftpm: ['checkouts', 'repositories'] };

const under = (p, dir) => p === dir || p.startsWith(`${dir}/`);

// One walk of a folder: { why } when something in it says keep, else its build output and the package clones in that, its files outside
// build output and git checkouts. Times are the later of modification and status change, since an unpacked or copied file can carry an
// old modification time. `moved`: the top folder was just renamed.
function look(top, { since, until, moved = false }) {
  const outputs = [], clones = [], files = [], me = process.getuid?.();
  let device;
  const stack = [{ p: top, output: false, checkout: false }];
  while (stack.length) {
    const { p, output, checkout } = stack.pop();
    if (Date.now() > until) return { why: 'there was no time left to check it' };
    let st; try { st = fs.lstatSync(p); } catch { return { why: 'it could not be read' }; }
    device ??= st.dev;
    if (st.dev !== device) return { why: 'another disk is mounted in it' };
    if (me != null && st.uid !== me) return { why: 'another user owns part of it' };
    if (p !== top && PROTECTED.test(path.basename(p))) return { why: 'it holds AgentBundles or a vault' };
    if (Math.max(st.mtimeMs, moved && p === top ? 0 : st.ctimeMs) >= since) return { why: 'it changed within 24 h' };
    if (!st.isDirectory()) { if (st.isFile() && !output && !checkout) files.push({ p, size: st.size }); continue; }
    let names; try { names = fs.readdirSync(p); } catch { return { why: 'it could not be read' }; }
    const kind = output ? null : outputKind(p), git = checkout || names.includes('.git') || ['HEAD', 'objects', 'refs'].every((n) => names.includes(n));
    if (kind) { outputs.push(p); clones.push(...(PACKAGE_CLONES[kind] || []).map((n) => path.join(p, n))); }
    for (const n of names) stack.push({ p: path.join(p, n), output: output || (kind === 'cargo' ? CARGO.test(n) : Boolean(kind)), checkout: git && kind !== 'cargo' });
  }
  return { outputs, clones, files };
}

// Files git ignores in the checkouts (`.env`, notes) exist nowhere else either; null when git did not say.
function ignoredFiles(gits, outputs, git) {
  const found = [];
  for (const { dir } of gits) {
    const r = git(dir, ['--no-optional-locks', 'ls-files', '-z', '--others', '--ignored', '--exclude-standard']);
    if (r.status !== 0) return null;
    for (const rel of r.stdout.split('\0').filter(Boolean)) {
      const p = path.join(dir, rel);
      if (outputs.some((o) => under(p, o))) continue;
      let st; try { st = fs.lstatSync(p); } catch { return null; }
      if (st.isFile()) found.push({ p, size: st.size });
    }
  }
  return found;
}

// What `git status` and the branches don't show: why a checkout holds work of its own after all, or null.
function hiddenWork({ dir, gitDir, own }, git) {
  const ask = (...a) => { const r = git(dir, ['--no-optional-locks', ...a]); return r.status === 0 ? r.stdout : null; };
  if (['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'sequencer'].some((n) => has(gitDir, n))) return 'a git checkout in it is in the middle of a rebase, merge or bisect';
  if (own && has(gitDir, 'modules')) return 'a git checkout in it has submodules';
  const flags = ask('ls-files', '-v', '-z'), tags = own ? ask('log', '--oneline', '-1', '--tags', '--not', '--remotes') : '';
  if (flags == null || tags == null) return 'a git checkout in it could not be read';
  if (tags) return 'a git checkout in it has a tag that is not on a remote branch';
  return flags.split('\0').some((l) => /^[a-zS]/.test(l) && has(dir, l.slice(2))) ? 'a git checkout in it has files git was told not to compare' : null;
}

// Gives the folders in `dir` back their write permission (Go's module cache takes it away) and removes it all. Files keep their modes:
// one may be a hard link to a file elsewhere.
function empty(dir, remove) {
  const stack = [dir];
  while (stack.length) {
    const p = stack.pop(), st = fs.lstatSync(p);
    if ((st.mode & 0o700) !== 0o700) fs.chmodSync(p, st.mode | 0o700);
    for (const e of fs.readdirSync(p, { withFileTypes: true })) if (e.isDirectory()) stack.push(path.join(p, e.name));
  }
  remove(dir);
}

// Copies `files` out of `from` and reads every copy back. Only this user can open the folder they go to.
function copyOut(files, from, to) {
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const { rel } of files) {
    const a = path.join(from, rel), b = path.join(to, rel);
    fs.mkdirSync(path.dirname(b), { recursive: true, mode: 0o700 });
    fs.copyFileSync(a, b, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    if (!fs.readFileSync(a).equals(fs.readFileSync(b))) throw new Error('a copied file does not match');
    const st = fs.statSync(a); fs.utimesSync(b, st.atime, st.mtime);
  }
}

// Whether a running process works with the folder without holding it open: a command names it, or a command or working folder is the
// scratchpad itself, as in `cd <scratchpad> && while sleep 30; do ./tools/poll.sh; done`. Null when ps or lsof did not answer.
function inUse(dir, processes) {
  const says = processes(); if (!says) return null;
  const short = (p) => p.replace(/^\/private(?=\/)/, ''), pad = short(path.dirname(dir)), me = short(dir);
  const after = (p, re) => says.some((c) => c.split(p).slice(1).some((rest) => re.test(rest)));
  return after(me, /^(?![\w.-])/) || after(pad, /^\/*(?![\w.\-/])/);
}

/** Judges every scratch folder `deps.idle.folders()` names. Returns { removed: [{ dir, bytes, saved, left_out }], bytes }: `saved` is
 * where its small files went, `left_out` names those too big to copy. */
export function sweepIdleScratch({ deps, now, quiet, dry, held, keep, out, until, late = () => false }) {
  const { folders, saved, gitsIn, git, gitAt, processes, locked: fixed, rescueRoot } = deps.idle, removed = [], since = now - quiet;
  const OPEN = 'a process has it open', USED = 'a running process names or works in it, or in the scratchpad itself', plural = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
  let bytes = 0;
  for (const dir of folders()) {
    if (late()) break;
    const stay = (why) => { keep(why); if (!/changed within|no time left/.test(why)) out(`kept scratch ${dir}: ${why}`); };
    const busy = (p) => { const u = inUse(dir, processes); return u == null ? 'the running processes could not be listed' : u ? USED : deps.openFresh(p) ? OPEN : null; };
    if (dir.endsWith(EMPTYING)) { // everything in it was checked and copied out before the run that began this stopped
      const size = deps.size(dir);
      if (!dry) { try { empty(dir, deps.remove); } catch (e) { stay(`what is left of it could not be removed (${e.code || e.message})`); continue; } }
      bytes += size; removed.push({ dir, bytes: size }); out(`${dry ? 'would remove' : 'removed'} the rest of ${dir}`);
      continue;
    }
    if (dir.endsWith(ASIDE)) { // nothing was removed yet: give it its name back, and judge it another day
      const back = dir.slice(0, -ASIDE.length);
      if (!dry && !fs.existsSync(back)) fs.renameSync(dir, back);
      stay('an earlier run stopped while checking it');
      continue;
    }
    // ps and lsof write other characters their own way, so a command that names it could go unseen.
    const why = held(dir) || (/[^ -~]/.test(dir) ? 'its name has characters a process list may not show' : null);
    if (why) { stay(why); continue; }
    const seen = look(dir, { since, until });
    if (seen.why) { stay(seen.why); continue; }
    const skip = (d) => seen.clones.includes(d), ok = saved(dir, skip), gits = gitsIn(dir, skip);
    if (ok !== true || !gits) { stay(ok === true ? 'its git checkouts could not be listed' : ok); continue; }
    const hidden = gits.reduce((found, g) => found || hiddenWork(g, git), null), linked = gits.filter((g) => !g.own && !under(g.common, dir));
    if (hidden) { stay(hidden); continue; }
    if (linked.some((g) => has(g.gitDir, 'locked'))) { stay('a git worktree in it is locked'); continue; }
    const ignored = ignoredFiles(gits, seen.outputs, git);
    if (!ignored) { stay('a git checkout in it could not be read'); continue; }
    if (fixed(dir)) { stay('a file in it is locked against changes'); continue; }
    const all = [...seen.files, ...ignored].filter((f) => path.basename(f.p) !== '.DS_Store').map((f) => ({ ...f, rel: path.relative(dir, f.p) }));
    const fits = (f) => f.size <= SAVE.file || LOG.test(f.p), small = all.filter(fits), big = all.filter((f) => !fits(f)).map((f) => f.rel);
    if (small.length > SAVE.files || small.reduce((a, f) => a + f.size, 0) > SAVE.total) { stay('it holds more small files than a run copies out'); continue; }
    const size = deps.size(dir), used = busy(dir);
    if (used) { stay(used); continue; }
    const row = { dir, bytes: size, ...(big.length ? { left_out: big } : {}) };
    if (!dry) {
      const aside = dir + ASIDE, emptying = dir + EMPTYING, to = path.join(rescueRoot, `scratch-${path.basename(path.resolve(dir, '../..')).slice(0, 8)}-${path.basename(dir)}-${now}`);
      let bad = null;
      try {
        fs.renameSync(dir, aside);
        bad = look(aside, { since, until, moved: true }).why || busy(aside);
        if (!bad && small.length) { row.saved = to; copyOut(small, aside, to); }
        if (!bad) fs.renameSync(aside, emptying);
      } catch (e) { bad = `it could not be set aside and copied (${e.code || e.message})`; }
      if (bad) {
        try { if (row.saved) deps.remove(to); } catch { /* a spare copy */ }
        try { if (fs.existsSync(aside) && !fs.existsSync(dir)) fs.renameSync(aside, dir); } catch { /* the next run gives it its name back */ }
        stay(fs.existsSync(aside) ? `${bad}; it is now at ${aside}` : bad);
        continue;
      }
      try {
        empty(emptying, deps.remove);
      } catch (e) { stay(`part of it could not be removed (${e.code || e.message}); the rest is at ${emptying}${row.saved ? `, copies of its small files at ${row.saved}` : ''}`); continue; }
      // Its checkout is gone, so this only drops the repository's note of it.
      for (const g of linked) if (gitAt(g.common, ['worktree', 'remove', g.dir]).status !== 0) out(`git still lists the removed worktree ${g.dir}`);
    }
    bytes += size; removed.push(row);
    out(`${dry ? 'would remove' : 'removed'} idle scratch ${dir}: ${(size / 1073741824).toFixed(1)} GiB${small.length ? `; ${plural(small.length, 'small file')} ${dry ? 'would be ' : ''}copied to ${row.saved || rescueRoot}` : ''}${big.length ? `; not copied, over ${SAVE.file / 1048576} MiB: ${big.slice(0, 5).join(', ')}${big.length > 5 ? ` and ${big.length - 5} more` : ''}` : ''}`);
  }
  return { removed, bytes };
}

/** Runs `work` unless another run is at it: two would undo each other's renames. A lock whose process is gone, or 6 hours old, is taken over. */
export function oneAtATime(file, alive, work) {
  const take = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); };
  try { take(); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let stale; try { stale = !alive(Number(fs.readFileSync(file, 'utf8'))) || Date.now() - fs.statSync(file).mtimeMs > 6 * 3600000; } catch { stale = false; }
    if (!stale) return null;
    fs.rmSync(file, { force: true });
    try { take(); } catch { return null; }
  }
  try { return work(); } finally { fs.rmSync(file, { force: true }); }
}
