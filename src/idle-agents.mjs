// What agents that sit idle for days leave behind, for `housesitter build-sweep` with `disk_prune.idle_agents` on: each folder in a
// Claude Code session's scratchpad, and in the temp folders, is judged by itself, whether or not the session still runs. One goes only when nothing in it
// changed for a day, no process has it open or names it or its scratchpad, and every git checkout in it is clean and pushed. Its small files and its
// logs are copied out first. The session's own records (its history, `tasks`, `images`) and files lying loose in the scratchpad stay.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// A folder being removed is renamed first, so nothing can start using it meanwhile: to ASIDE for the last checks and the copies, which
// a later run undoes, then to EMPTYING, which a later run finishes, so a half-empty folder never gets its own name back.
export const ASIDE = '.housesitter-removing', EMPTYING = '.housesitter-emptying';
export const SAVE = { file: 10 * 1048576, total: 200 * 1048576, files: 5000, worth: 1048576 }; // what is copied out of one folder at most, and a folder with more small files stays; one in a temp folder that holds files and would free less than `worth` beyond that stays too
const PROTECTED = /^(AgentBundles|vault|vm-extra\.img)$/i;
const LOG = /\.(log|jsonl)$/i;
const has = (...p) => fs.existsSync(path.join(...p));

// Xcode's derived data under any name (`dd`, `DD4`): known by what it holds.
const XCODE = /^(Build|Index|Logs|SourcePackages|TextIndex|info\.plist|\.DS_Store|(ModuleCache|Index|SDKStatCaches|CompilationCache|SymbolCache|Intermediates)\.noindex)$/;
const madeByXcode = (dir) => {
  const is = (n, kind) => { try { return fs.lstatSync(path.join(dir, n))[kind](); } catch { return false; } };
  return is('ModuleCache.noindex', 'isDirectory') || (is('info.plist', 'isFile') && is('Build', 'isDirectory'));
};
// ... and nothing else: with sources beside it, because somebody built into the project folder itself, it is not only build output.
export function isXcodeOutput(dir) { try { return madeByXcode(dir) && fs.readdirSync(dir).every((n) => XCODE.test(n)); } catch { return false; } }

// What a tool makes again: 'xcode', 'swiftpm', 'cargo' (under any name, by the cache mark and record it writes) or 'packages'; or null.
function outputKind(dir) {
  const name = path.basename(dir);
  if (name === 'node_modules' || name === '__pycache__' || (/^\.?venv$/.test(name) && has(dir, 'pyvenv.cfg'))) return 'packages';
  if (name === '.build' && has(dir, '..', 'Package.swift')) return 'swiftpm';
  if (has(dir, 'CACHEDIR.TAG') && has(dir, '.rustc_info.json')) return 'cargo';
  return madeByXcode(dir) ? 'xcode' : null;
}
// Whether the tool made this entry at the top of its folder; anything else there is somebody's. Cargo names a folder for each build
// profile and target, and keeps `.fingerprint` in a profile's.
const CARGO = /^(CACHEDIR\.TAG|\.rustc_info\.json|\.rustdoc_fingerprint\.json|\.future-incompat-report\.json|\.cargo-lock|debug|release|(aarch64|arm|x86_64|i\d86|wasm|riscv|thumb)\w*-[\w.-]+)$/;
const madeEntry = (kind, dir, n) => (kind === 'xcode' ? XCODE.test(n) : kind === 'cargo' ? CARGO.test(n) || has(dir, n, '.fingerprint') : Boolean(kind));
// The clones of packages Xcode and SwiftPM keep: the one place in build output where a git checkout is not somebody's work.
const PACKAGE_CLONES = { xcode: ['SourcePackages/checkouts', 'SourcePackages/repositories'], swiftpm: ['checkouts', 'repositories'] };

const under = (p, dir) => p === dir || p.startsWith(`${dir}/`);

// One walk of a folder: { why } when something in it says keep, else its build output and the package clones in that, its files outside
// build output and git checkouts, its size, and `hollow`: all its folders, the outer ones first, when it holds nothing else. Times are the later of modification and status change, since an unpacked or copied file can carry an
// old modification time. `moved`: the top folder was just renamed. `sockets`: false keeps a folder with
// one, since what listens on it may show under another name. `bare`: only whether it is hollow, so it stops at the first thing that isn't a folder.
function look(top, { since, until, moved = false, sockets = true, bare = false }) {
  const outputs = [], clones = [], files = [], me = process.getuid?.();
  let device, bytes = 0, hollow = [];
  const stack = [{ p: top, output: false, checkout: false }];
  while (stack.length) {
    const { p, output, checkout } = stack.pop();
    if (Date.now() > until) return { why: NO_TIME };
    let st; try { st = fs.lstatSync(p); } catch { return { why: 'it could not be read' }; }
    device ??= st.dev;
    if (st.dev !== device) return { why: 'another disk is mounted in it' };
    if (me != null && st.uid !== me) return { why: p === top ? NOT_OURS : 'another user owns part of it' };
    if (p !== top && PROTECTED.test(path.basename(p))) return { why: 'it holds AgentBundles or a vault' };
    if (Math.max(st.mtimeMs, moved && p === top ? 0 : st.ctimeMs) >= since) return { why: 'it changed within 24 h' };
    bytes += st.blocks * 512;
    if (bare && !st.isDirectory()) return { why: 'it holds more than folders' };
    if (!sockets && !checkout && st.isSocket()) return { why: 'it holds a socket' };
    if (!st.isDirectory()) { hollow = null; if (st.isFile() && !output && !checkout) files.push({ p, size: st.size }); continue; }
    hollow?.push(p);
    let names; try { names = fs.readdirSync(p); } catch { return { why: 'it could not be read' }; }
    const git = names.includes('.git') || ['HEAD', 'objects', 'refs'].every((n) => names.includes(n)), kind = output || git ? null : outputKind(p);
    if (kind) { outputs.push(p); clones.push(...(PACKAGE_CLONES[kind] || []).map((n) => path.join(p, n))); }
    for (const n of names) stack.push({ p: path.join(p, n), output: output || madeEntry(kind, p, n), checkout: git || (checkout && !kind) });
  }
  return { outputs, clones, files, bytes, hollow };
}

// Ordering only, never permission to remove. Walk the forest breadth first, so thousands of deep empty trees do not hide
// another root's payload. Git metadata is not useful for this estimate; checkouts still get the same full safety checks later.
function sizeHints(roots, until, previous) {
  const stamp = (dir) => { const s = fs.lstatSync(dir); return [s.dev, s.ino, s.mtimeMs, s.ctimeMs].join(':'); };
  const listingKey = (snapshot) => createHash('sha256').update(snapshot).digest('hex');
  const known = new Set(roots), continuing = Array.isArray(previous?.queue) && previous.queue.length && Array.isArray(previous.roots) && Array.isArray(previous.found);
  const me = process.getuid?.();
  const all = continuing ? previous.roots.filter((d) => known.has(d)) : [], index = new Map(all.map((d, i) => [d, i]));
  const retained = ([i]) => index.has(previous.roots[i]), remap = (i) => index.get(previous.roots[i]);
  const found = new Map(continuing ? previous.found.filter(retained).map(([i, h]) => [remap(i), { ...h, checkouts: [...h.checkouts] }]) : []);
  const queue = continuing ? previous.queue.filter(retained).map(([i, ...rest]) => [remap(i), ...rest]) : [];
  for (const dir of roots) if (!index.has(dir)) { const i = all.push(dir) - 1; index.set(dir, i); queue.push([i, '']); }
  let at = 0;
  for (; at < queue.length && Date.now() <= until; at++) {
    const [i, rel, after, savedListing, counted = 0, savedStamp] = queue[at], dir = path.join(all[i], rel);
    if (!rel && me != null) { try { if (fs.lstatSync(dir).uid !== me) continue; } catch { /* the read below says so */ } }
    const hint = found.get(i) || { bytes: 0, checkouts: [] };
    found.set(i, hint);
    let names, beforeStamp = null;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
      // Small listings can replay once (at most 64 entries). Stamp large or resumed ones before their authoritative read.
      if (names.length > 64 || typeof after === 'string') { beforeStamp = stamp(dir); names = fs.readdirSync(dir, { withFileTypes: true }); }
    } catch { hint.partial = true; continue; }
    let from = typeof after === 'string' ? after : null, scanned = counted;
    names.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const snapshot = names.map((e) => `${e.isDirectory() ? 'd' : e.isFile() ? 'f' : 'o'}${e.name}`).join('\0');
    if (from && (savedListing !== listingKey(snapshot) || savedStamp !== beforeStamp)) { hint.bytes -= counted; from = null; scanned = 0; }
    const bare = ['HEAD', 'objects', 'refs'].every((n) => names.some((e) => e.name === n));
    if ((bare || names.some((e) => e.name === '.git')) && !hint.checkouts.includes(rel)) hint.checkouts.push(rel);
    const before = hint.bytes;
    let last = from;
    for (const e of names) {
      if (from && e.name <= from) continue;
      if (Date.now() > until) { queue.push([i, rel, last, listingKey(snapshot), scanned + hint.bytes - before, beforeStamp]); break; }
      last = e.name;
      if (e.name === '.git' || (bare && ['HEAD', 'objects', 'refs'].includes(e.name))) continue;
      const p = path.join(dir, e.name);
      if (e.isFile()) { try { hint.bytes += fs.lstatSync(p).blocks * 512; } catch { hint.partial = true; } }
      else if (e.isDirectory()) queue.push([i, path.join(rel, e.name)]);
    }
  }
  const remaining = queue.slice(at), pending = new Set(remaining.map(([i]) => i));
  const hints = [...found].map(([i, h]) => ({ ...h, dir: all[i], partial: h.partial || pending.has(i) }));
  return { hints, next: { roots: all, queue: remaining, found: [...found] } };
}

export function checkoutWork(ask, own = false, root = null) {
  const st = ask('status', '--porcelain', '--untracked-files=normal'), lg = ask('log', '--oneline', '-1', 'HEAD', ...(own ? ['--branches'] : []), '--not', '--remotes');
  const why = st ? 'a git checkout in it has uncommitted or untracked changes' : lg ? 'a git checkout in it has commits that are not on a remote' : null;
  if (why) return { why, unknown: st == null || lg == null };
  const sl = own ? ask('stash', 'list') : '', wl = own ? ask('worktree', 'list', '--porcelain') : '';
  if (sl) return { why: 'a git checkout in it has a stash' };
  if ([st, lg, sl, wl].includes(null)) return { unknown: true };
  const canon = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
  return { why: root && [...wl.matchAll(/^worktree (.+)$/gm)].some((m) => fs.existsSync(m[1]) && !under(canon(m[1]), canon(root))) ? 'a git repository in it has a worktree elsewhere' : null };
}

// Follow only this path, with the full walk's per-entry output boundaries.
function packageClone(top, dir, until) {
  let output = false;
  for (let p = top; ;) {
    if (Date.now() > until) return null;
    const checkout = has(p, '.git') || ['HEAD', 'objects', 'refs'].every((n) => has(p, n)), kind = output || checkout ? null : outputKind(p);
    if (kind) {
      if ((PACKAGE_CLONES[kind] || []).some((n) => under(dir, path.join(p, n)))) return true;
    }
    if (p === dir) return false;
    const child = path.relative(p, dir).split(path.sep)[0];
    output ||= madeEntry(kind, p, child);
    p = path.join(p, child);
  }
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
  if (['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'sequencer', 'MERGE_AUTOSTASH'].some((n) => has(gitDir, n))) return 'a git checkout in it is in the middle of a rebase, merge or bisect';
  const flags = ask('ls-files', '-v', '-z'), entries = ask('ls-files', '-s', '-z'), refs = own ? ask('log', '--oneline', '-1', '--all', '--not', '--remotes') : '';
  if (flags == null || entries == null || refs == null) return 'a git checkout in it could not be read';
  if (has(gitDir, 'modules') || entries.split('\0').some((l) => l.startsWith('160000 '))) return 'a git checkout in it has submodules'; // git says nothing about files in one that isn't checked out
  // "Pushed" is git's own note of a remote. One on this Mac may be gone, or be in the same folder.
  const urls = git(dir, ['config', '--get-regexp', '^remote\\..*\\.url$']), top = ask('rev-parse', '--show-toplevel');
  if (![0, 1].includes(urls.status) || top == null) return 'a git checkout in it could not be read';
  if (urls.stdout.split('\n').filter(Boolean).some((l) => !/^(?!file:)[\w+.-]+:\/\/|^[^/\s]+:(?!\/\/)/.test(l.slice(l.indexOf(' ') + 1)))) return 'a git checkout in it has a remote that is a folder on this Mac';
  if (top.replace(/\n$/, '') !== fs.realpathSync(dir)) return 'a git checkout in it keeps its files somewhere else';
  if (refs) return 'a git checkout in it has a tag or other ref that is not on a remote branch';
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

// A new folder nobody else has, that only this user can open.
function rescueFolder(root, name) { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); return fs.mkdtempSync(path.join(root, name)); }

// Copies `files` out of `from` and reads every copy back.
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

const plain = (p) => p.replace(/^\/private(?=\/)/, ''); // /tmp and /private/tmp are one folder
const says = (p, next, before = '') => new RegExp(`${before}${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${next}`);
/** Whether a running process works with the folder without holding it open: its command names it, in full or from its working folder, as
 * in `while sleep 30; do ../tools/poll.sh; done`. `processes`: [{ command, cwd }]. */
export function namedBy(dir, processes) {
  const me = plain(dir), base = path.basename(me), end = '(?![\\w.-])', full = says(me, end);
  return processes.some(({ command, cwd }) => (command.includes(base) || (cwd && under(plain(cwd), me))) && (full.test(command) || (cwd && plain(cwd) !== me && says(path.relative(plain(cwd), me), end, '(?<![\\w.-])').test(command))));
}
// Whether one works in the scratchpad itself, or names it: from there it can use any folder in it.
function inPad(pad, processes) {
  const me = plain(pad), itself = says(me, '/*(?![\\w.\\-/])');
  return processes.some(({ command, cwd }) => (cwd && plain(cwd) === me) || itself.test(command));
}

/** `list` sorted by `key`, starting at the first entry at or after `next` and going round: what the last run had no time for comes first. */
export function inTurn(list, next, key = (x) => x) {
  const all = list.map((x) => [key(x), x]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), at = next ? Math.max(0, all.findIndex(([k]) => k >= next)) : 0;
  return [...all.slice(at), ...all.slice(0, at)].map(([, x]) => x);
}

export const NO_TIME = 'there was no time left to check it';
export const SMALL = 'it would free less than 1 MiB';
export const NOT_OURS = 'another user owns it';
const BATCH = 500; // folders judged before the processes and open files are listed for them all at once: a list for each takes seconds
const GROUP = 20; // of those, how many are set aside, checked once more and removed together

/** Judges every scratch folder `deps.idle.folders()` names: those in `ahead` first, then all in turn from `next`. Returns { removed: [{ dir, bytes, saved, left_out }],
 * bytes, hollow, next }: `saved` is the folder with copies of its small files and a list, `left_out` names those too big to copy, `next` where
 * the next run starts when this one ran out of time. `temp`: the folders are in a temp folder, where a process working in the temp
 * folder itself says nothing, one that holds no files at all just goes (`hollow` counts those), and one that would free almost nothing beyond its copies stays. */
export function sweepIdleScratch({ deps, now, quiet, dry, held, keep, out, until, late = () => false, temp = false, next: from = null, nextHollow: fromHollow = null, nextSize: fromSize = null, ahead = [] }) {
  const { folders, saved, gitsIn, git, gitAt, processes, locked, rescueRoot } = deps.idle, removed = [], since = now - quiet;
  const OPEN = 'a process has it open', USED = temp ? 'a running process names it' : 'a running process names it, or works in the scratchpad itself', plural = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
  let bytes = 0, hollow = 0, next = null, nextHollow = null, nextSize = null, full = false, listing = 0; // `listing`: how long the last list of processes and open files took
  const checkouts = new Map();
  const stay = (dir, why) => { keep(why, dir); if (temp ? /could not be set aside|it is now at|could not be removed/.test(why) : !/changed within|no time left/.test(why)) out(`kept scratch ${dir}: ${why}`); };
  const place = new Map(), cut = (dir) => { if (place.has(dir) && !(place.get(next) <= place.get(dir))) next = dir; }, wait = (dir) => { cut(dir); stay(dir, NO_TIME); }; // `place`: where each folder comes in the turn
  // Asks once what runs and what is open; the answer says for each folder, now at `p`, why it is in use, or null.
  const uses = () => {
    const began = Date.now(), all = processes(), open = all && deps.openSnapshot(), pads = new Map();
    listing = Date.now() - began;
    const pad = (d) => { if (!pads.has(d)) pads.set(d, inPad(d, all)); return pads.get(d); };
    return (dir, p = dir) => (!all ? 'the running processes could not be listed' : (!temp && pad(path.dirname(dir))) || namedBy(dir, all) || (p !== dir && namedBy(p, all)) ? USED : open(p) || open(plain(p)) ? OPEN : null);
  };

  const never = (dir) => held(dir) || (/[^\w./@%+=:,~-]/.test(dir) ? 'its name has characters a process list may show another way' : null);

  // What the folder holds when it may go: { dir, linked, small, big }, or { why }, or { slow } when the walk was not done by `stop`.
  const judge = (dir, stop) => {
    const began = Date.now();
    if (dir.endsWith(EMPTYING)) return { dir, rest: true, small: [], big: [], ms: 0 }; // everything in it was checked and copied out before the run that began this stopped
    // A shell escapes a space, and ps writes other alphabets its own way, so a command that names it could go unseen.
    const why = never(dir);
    if (why) return { why };
    // A known checkout can say no without another walk of its entire parent. A yes permits nothing: all the normal checks follow.
    for (const rel of checkouts.get(dir) || []) {
      if (Date.now() > stop) return { slow: true };
      const repo = path.join(dir, rel);
      if (!has(repo, '.git') && !['HEAD', 'objects', 'refs'].every((n) => has(repo, n))) continue;
      const cached = packageClone(dir, repo, stop);
      if (cached == null) return { slow: true };
      if (cached) continue;
      let timed = false;
      const read = (d, a) => { if (Date.now() > stop) { timed = true; return { status: 1, stdout: '' }; } return git(d, a); };
      const ask = (...a) => { const r = read(repo, ['--no-optional-locks', ...a]); return r.status === 0 ? r.stdout.trim() : null; };
      const meta = ask('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'), [gitDir, common] = meta?.split('\n') || [];
      if (timed) return { slow: true };
      if (!common) return { why: 'a git checkout in it could not be read' };
      const work = checkoutWork(ask, gitDir === common, dir);
      if (timed) return { slow: true };
      if (work.why || work.unknown) return { why: work.why || 'a git checkout in it could not be read' };
      const hidden = hiddenWork({ dir: repo, gitDir, own: gitDir === common }, read);
      if (timed) return { slow: true };
      if (hidden) return { why: hidden };
      if (gitDir !== common && !under(common, dir) && has(gitDir, 'locked')) return { why: 'a git worktree in it is locked' };
    }
    const seen = look(dir, { since, until: stop, sockets: !temp });
    if (seen.why) return seen.why === NO_TIME ? { slow: true } : { why: seen.why };
    if (temp && seen.hollow) return { dir, hollow: true };
    if (temp && seen.bytes < SAVE.worth) return { why: SMALL };
    const skip = (d) => seen.clones.includes(d), ok = saved(dir, skip), gits = gitsIn(dir, skip);
    if (ok !== true || !gits) return { why: ok === true ? 'its git checkouts could not be listed' : ok };
    const hidden = gits.reduce((found, g) => found || hiddenWork(g, git), null), linked = gits.filter((g) => !g.own && !under(g.common, dir));
    if (hidden) return { why: hidden };
    if (linked.some((g) => has(g.gitDir, 'locked'))) return { why: 'a git worktree in it is locked' };
    const ignored = ignoredFiles(gits, seen.outputs, git);
    if (!ignored) return { why: 'a git checkout in it could not be read' };
    const all = [...seen.files, ...ignored].filter((f) => path.basename(f.p) !== '.DS_Store').map((f) => ({ ...f, rel: path.relative(dir, f.p) }));
    const fits = (f) => f.size <= SAVE.file || LOG.test(f.p), small = all.filter(fits), big = all.filter((f) => !fits(f)).map((f) => f.rel), copied = small.reduce((a, f) => a + f.size, 0);
    if (small.length > SAVE.files || copied > SAVE.total) return { why: 'it holds more small files than a run copies out' };
    if (temp && seen.bytes - copied < SAVE.worth) return { why: SMALL };
    return { dir, linked, small, big, ms: Date.now() - began };
  };

  const gone = (c) => {
    const { dir, small, big } = c;
    bytes += c.bytes; removed.push({ dir, bytes: c.bytes, ...(big.length ? { left_out: big } : {}), ...(c.saved ? { saved: c.saved } : {}) });
    if (c.rest) { out(`${dry ? 'would remove' : 'removed'} the rest of ${dir}`); return; }
    out(`${dry ? 'would remove' : 'removed'} idle scratch ${dir}: ${(c.bytes / 1073741824).toFixed(1)} GiB${small.length ? `; ${plural(small.length, 'small file')} ${dry ? 'would be ' : ''}copied to ${c.saved || rescueRoot}` : ''}${big.length ? `; not copied, over ${SAVE.file / 1048576} MiB: ${big.slice(0, 5).join(', ')}${big.length > 5 ? ` and ${big.length - 5} more` : ''}` : ''}`);
  };
  // Gives a folder set aside its name back.
  const back = (c, why) => {
    const aside = c.dir + ASIDE;
    try { if (c.saved) deps.remove(c.saved); } catch { /* a spare copy */ }
    try { if (fs.existsSync(aside) && !fs.existsSync(c.dir)) fs.renameSync(aside, c.dir); } catch { /* the next run gives it its name back */ }
    stay(c.dir, fs.existsSync(aside) ? `${why}; it is now at ${aside}` : why);
  };
  // Removes the folders of one group. Giving one its name back counts as a change to it today, so a group that was set aside is
  // finished even when the time runs out or enough space is free meanwhile. Returns what is in use now, for the next group.
  const clearGroup = (group) => {
    const moved = [], loose = group.filter(({ dir }, i) => {
      if (i && Date.now() > until) { wait(dir); return false; }
      if (!locked(dir, Math.max(until, Date.now() + 10000))) return true;
      stay(dir, 'a file in it is locked against changes, or it took too long to look for one');
      return false;
    });
    deps.setAside?.(loose.map((c) => c.dir));
    for (const c of loose) {
      try { if (fs.existsSync(c.dir + ASIDE)) throw new Error('that name is taken'); fs.renameSync(c.dir, c.dir + ASIDE); moved.push(c); } catch (e) { stay(c.dir, `it could not be set aside and copied (${e.code || e.message})`); }
    }
    if (!moved.length) return null;
    deps.endBy?.(Infinity); // each command still has a limit of its own
    const used = uses();
    for (const c of moved) {
      const { dir, small, big } = c, aside = dir + ASIDE, emptying = dir + EMPTYING;
      let bad = used(dir, aside);
      try {
        bad ||= look(aside, { since, until: Infinity, moved: true, sockets: !temp }).why;
        if (!bad && small.length + big.length) {
          c.saved = rescueFolder(rescueRoot, `scratch-${path.basename(path.resolve(dir, '../..')).slice(0, 8)}-${path.basename(dir)}-`);
          copyOut(small, aside, path.join(c.saved, 'files'));
          // Written before anything goes, so a run cut short still says what was here.
          fs.writeFileSync(path.join(c.saved, 'removed.json'), JSON.stringify({ dir, at: new Date(now).toISOString(), copied: small.map((f) => f.rel), not_copied: big }, null, 1));
        }
        if (!bad) fs.renameSync(aside, emptying);
      } catch (e) { bad = `it could not be set aside and copied (${e.code || e.message})`; }
      if (bad) { back(c, bad); continue; }
      try {
        // The checkout is out of its place, so this only drops the repository's note of it.
        for (const g of c.linked) if (gitAt(g.common, ['worktree', 'remove', g.dir]).status !== 0) out(`git still lists the removed worktree ${g.dir}`);
        empty(emptying, deps.remove);
      } catch (e) { stay(dir, `part of it could not be removed (${e.code || e.message}); the rest is at ${emptying}${c.saved ? `, and ${c.saved} says what it held` : ''}`); continue; }
      gone(c);
    }
    deps.setAside?.([]);
    deps.endBy?.(until);
    return used;
  };
  // Folders with no files in them have nothing to copy, and `rmdir` never takes one that got a file meanwhile. A tool can leave a hundred
  // thousand of them, so one list of what is in use serves many. Nothing in a folder shows that a process works in it now, so the list
  // is made again once it is ten seconds old, or three times as old as it took to make. Returns the last one.
  const clearHollow = (dirs, used, stop, put = wait) => {
    let asked = Date.now();
    for (const dir of dirs) {
      if (Date.now() > stop) { put(dir); continue; }
      if (Date.now() - asked > Math.max(10000, 3 * listing)) { used = uses(); asked = Date.now(); }
      const busy = used(dir), again = busy ? {} : look(dir, { since, until: Infinity }), why = busy || again.why || (again.hollow ? null : 'something was put in it just now');
      if (why) { stay(dir, why); continue; }
      try { if (!dry) for (const d of again.hollow.reverse()) fs.rmdirSync(d); hollow++; } catch (e) { stay(dir, `it holds no files, but could not be removed (${e.code || e.message})`); }
    }
    return used;
  };
  const clear = (batch) => {
    const bare = batch.filter((c) => c.hollow).map((c) => c.dir);
    if (!batch.length) return;
    let used = uses(), group = [], need = 0;
    batch = batch.filter((c) => !c.hollow);
    used = clearHollow(bare, used, batch.length ? Date.now() + (until - Date.now()) / 2 : until);
    const finish = () => { if (group.length) { used = clearGroup(group) || used; full ||= late(); } group = []; need = 0; };
    for (const c of batch) {
      const { dir } = c;
      if (full) { cut(dir); continue; }
      if (!sure.has(dir) && Date.now() > until) { finish(); wait(dir); continue; }
      const why = used(dir);
      if (why) { stay(dir, why); continue; }
      if (dry || c.rest) {
        c.bytes = deps.size(dir);
        if (!dry) { try { empty(dir, deps.remove); } catch (e) { stay(dir, `what is left of it could not be removed (${e.code || e.message})`); continue; } }
        gone(c); full = late(); continue;
      }
      // Sizing, looking again, copying and removing each take about as long as judging it did. The first folder of each kind always gets its try.
      const cost = 4 * c.ms, fits = () => Date.now() + 2 * listing + need + cost <= until;
      if (group.length === GROUP || (group.length && !fits())) finish();
      if (full) { cut(dir); continue; }
      if (!sure.has(dir) && !fits()) { wait(dir); continue; }
      c.bytes = deps.size(dir); need += cost; group.push(c);
    }
    finish();
  };

  // What an earlier run left half done comes first, wherever the turn is and however little time there is: a folder it only set aside
  // lost nothing yet, so that one gets its name back, and is judged another day. When something else has that name by now, it is
  // judged like any other.
  // Listing them can take longer than the time there is, on every run: it gets half as much again after that, or no folder would have its turn.
  const given = until - Date.now(), all = folders();
  until = Math.max(until, Date.now() + given / 2);
  deps.endBy?.(until);
  const aside = all.filter((d) => d.endsWith(ASIDE) && !fs.existsSync(d.slice(0, -ASIDE.length))), begun = all.filter((d) => d.endsWith(EMPTYING)), others = all.filter((d) => !aside.includes(d) && !begun.includes(d));
  for (const d of aside) {
    const own = d.slice(0, -ASIDE.length);
    try { if (!dry) fs.renameSync(d, own); } catch { /* the next run tries again */ }
    stay(d, 'an earlier run stopped while checking it');
  }
  // Keep the unfinished breadth-first frontier, not just its root: a deeper payload must not restart behind every empty tree.
  const sizes = [];
  if (temp) {
    const hints = sizeHints(others, Date.now() + 2 * (until - Date.now()) / 3, fromSize);
    nextSize = hints.next;
    for (const h of hints.hints) checkouts.set(h.dir, h.checkouts);
    sizes.push(...hints.hints.filter((h) => h.bytes >= SAVE.worth || h.partial).sort((a, b) => b.bytes - a.bytes).map((h) => h.dir));
  }
  // Then a quick look for temp folders with no files in them, for a third of the time left and in a turn of their own. A few checkouts can
  // take all the time a run has, so behind thousands of those they would never be reached.
  const done = new Set();
  if (temp) {
    const stop = Date.now() + (until - Date.now()) / 3, line = inTurn(others, fromHollow), left = [];
    let at = 0;
    while (at < line.length && !left.length && Date.now() <= stop) {
      const found = [], half = Date.now() + (stop - Date.now()) / 2; // the other half is for removing them
      for (; at < line.length && Date.now() <= half; at++) if (look(line[at], { since, until: half, sockets: false, bare: true }).hollow && !never(line[at])) found.push(line[at]);
      if (!found.length) continue;
      for (const d of found) done.add(d);
      clearHollow(found, uses(), stop, (d) => { left.push(d); done.delete(d); });
    }
    nextHollow = left[0] ?? line[at] ?? null;
  }
  // Then those in `ahead`, which share a third of the time, so that ones too slow to judge hold up neither each other nor the turn.
  // The first of them that may go and the turn's own first are both tried however little time is left, so neither can hold up the other.
  let batch = begun.map((d) => judge(d));
  const sure = new Set();
  const third = Date.now() + (until - Date.now()) / 3, known = new Set(others), early = new Set(), sooner = [...new Set([...sizes, ...ahead])].filter((d) => known.has(d) && !done.has(d));
  for (const d of sooner) {
    if (Date.now() > third) break;
    const c = judge(d, third);
    if (c.slow) continue;
    early.add(d);
    if (c.why) stay(d, c.why); else { batch.push(c); if (!sure.size) sure.add(d); }
  }
  const round = inTurn(others, from).filter((d) => !done.has(d)), turn = round.filter((d) => !early.has(d));
  sure.add(round[0]);
  for (const [n, d] of turn.entries()) place.set(d, n);
  let i = 0, spent = false;
  while ((batch.length || i < turn.length) && !spent && Date.now() <= until && !(full ||= late())) {
    const stop = Date.now() + (until - Date.now()) / 2; // the other half is for clearing them
    for (let judged = 0; i < turn.length && judged < BATCH && Date.now() <= stop; i++) {
      const c = judge(turn[i], stop);
      if (c.slow) {
        // It gets another try with nothing before it. One that doesn't fit in a run of its own must not hold up the rest.
        if (batch.length) break;
        if (i) { spent = true; break; }
        stay(turn[i], NO_TIME);
      } else if (c.why) stay(turn[i], c.why); else { batch.push(c); if (!c.hollow) judged++; }
    }
    clear(batch);
    batch = [];
  }
  if (i < turn.length) cut(turn[i]);
  if (!full) for (const dir of [...batch.map((c) => c.dir), ...turn.slice(i)]) wait(dir);
  if (hollow) out(`${dry ? 'would remove' : 'removed'} ${plural(hollow, 'old temp folder')} with no files in ${hollow === 1 ? 'it' : 'them'}`);
  return { removed, bytes, hollow, next, nextHollow, nextSize };
}

/** Deletes simulators somebody made and left: shut down, not used for `quiet`, and named by no running command. The ones
 * macOS made itself stay (`own`; deleted, they don't come back), and so does any that still has its device type's name. Nothing says
 * whether a person or an agent made the rest, so one a person made and named goes too, with everything in it. `sims.list()`:
 * [{ udid, name, type, own, state, used, bytes }], or null. */
export function sweepIdleSimulators({ sims, processes, now, quiet, dry, keep, out, until, late = () => false }) {
  const removed = [], why = (d, all) => {
    if (d.own || d.name === d.type || !d.type) return 'it may be one of Xcode\'s own';
    if (d.state !== 'Shutdown') return 'it is not shut down';
    if (!(d.used < now - quiet)) return 'it was used within 24 h';
    const named = ({ command }) => [d.udid, d.name].some((n) => command.toLowerCase().includes(n.toLowerCase()));
    return !all ? 'the running processes could not be listed' : all.some(named) ? 'a running process names it' : null;
  };
  let bytes = 0, spent = false;
  const found = sims.list();
  if (!found) { keep('they could not be listed'); out('kept all simulators: they could not be listed'); return { removed, bytes }; }
  for (let d of found) {
    if (late()) { out('left the simulators it had not checked yet: enough space is free now'); break; }
    const { udid } = d;
    if (Date.now() > until) { keep('there was no time left to check it'); if (!spent) out('kept the simulators it had not checked yet: there was no time left'); spent = true; continue; }
    let kept = why(d, []), all;
    const unused = !kept;
    if (!kept) kept = why(d, all = processes());
    if (!kept && !dry) { // listed again last thing: somebody may have started it since
      const again = sims.list();
      d = again?.find((x) => x.udid === udid);
      if (again && !d) continue; // somebody else deleted it
      kept = d ? why(d, all) : 'it could not be listed again';
    }
    if (kept) { keep(kept); if (unused) out(`kept simulator ${found.find((x) => x.udid === udid).name} (${udid}): ${kept}`); continue; }
    if (!dry && !sims.remove(udid)) { keep('simctl would not delete it'); out(`simctl would not delete simulator ${d.name} (${udid})`); continue; }
    bytes += d.bytes; removed.push({ dir: d.dir, simulator: d.name, bytes: d.bytes });
    out(`${dry ? 'would delete' : 'deleted'} idle simulator ${d.name} (${udid}): ${(d.bytes / 1073741824).toFixed(1)} GiB`);
  }
  return { removed, bytes };
}

/** Runs `work` unless another run is at it: two would undo each other's renames. A lock whose process is gone, or 6 hours old, is taken
 * over. Null when it could not have the lock. */
export function oneAtATime(file, alive, work) {
  const take = () => { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); return true; } catch { return false; } };
  const holder = () => { try { return Number(fs.readFileSync(file, 'utf8')); } catch { return null; } };
  if (!take()) {
    const pid = holder();
    if (pid == null || (alive(pid) && Date.now() - fs.statSync(file).mtimeMs < 6 * 3600000)) return null;
    fs.rmSync(file, { force: true });
    if (!take()) return null;
  }
  try { return work(); } finally { if (holder() === process.pid) fs.rmSync(file, { force: true }); }
}
