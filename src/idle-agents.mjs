// What agents that sit idle for days leave behind, for `housesitter build-sweep` with `disk_prune.idle_agents` on: each folder in a
// Claude Code session's scratchpad is judged by itself, whether or not the session still runs. One goes only when nothing in it
// changed for a day, no process has it open or names it, and every git checkout in it is clean and pushed. Its small files and its
// logs are copied out first. The session's own records (its history, `tasks`, `images`) and files lying loose in the scratchpad stay.
import fs from 'node:fs';
import path from 'node:path';

export const ASIDE = '.housesitter-removing'; // a folder being removed carries this name, so nothing can start using it meanwhile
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

// Anything a tool makes again: Xcode's, SwiftPM's, folders with the standard cache mark (Cargo writes it), and installed packages.
function isOutput(dir) {
  const name = path.basename(dir);
  if (name === 'node_modules' || name === '__pycache__') return true;
  if (name === '.build') return has(dir, '..', 'Package.swift');
  if (/^\.?venv$/.test(name)) return has(dir, 'pyvenv.cfg');
  try { if (fs.readFileSync(path.join(dir, 'CACHEDIR.TAG'), 'latin1').startsWith('Signature: 8a477f597d28d172789f06886806bc55')) return true; } catch { /* no mark */ }
  return isXcodeOutput(dir);
}

const under = (p, dir) => p === dir || p.startsWith(`${dir}/`);

// One walk of a folder: { why } when something in it says keep, else its build output, its files outside build output and git
// checkouts, and the folders that need their write permission back before they can be emptied. Times are the later of modification
// and status change, since an unpacked or copied file can carry an old modification time. `moved`: the top folder was just renamed.
function look(top, { since, until, moved = false }) {
  const outputs = [], files = [], readOnly = [], me = process.getuid?.();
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
    if ((st.mode & 0o700) !== 0o700) readOnly.push({ p, mode: st.mode });
    let names; try { names = fs.readdirSync(p); } catch { return { why: 'it could not be read' }; }
    const made = output || isOutput(p), git = checkout || names.includes('.git') || ['HEAD', 'objects', 'refs'].every((n) => names.includes(n));
    if (made && !output) outputs.push(p);
    for (const n of names) stack.push({ p: path.join(p, n), output: made, checkout: git });
  }
  return { outputs, files, readOnly };
}

// Files git ignores in the checkouts (`.env`, notes) exist nowhere else either; null when git did not say.
function ignoredFiles(gits, outputs, { git, rebuildable }) {
  const found = [];
  for (const { dir } of gits) {
    const r = git(dir, ['--no-optional-locks', 'ls-files', '-z', '--others', '--ignored', '--exclude-standard']);
    if (r.status !== 0) return null;
    for (const rel of r.stdout.split('\0').filter(Boolean)) {
      const p = path.join(dir, rel), parts = rel.split('/');
      if (outputs.some((o) => under(p, o)) || parts.some((_, i) => rebuildable.test(parts.slice(0, i + 1).join('/')))) continue;
      let st; try { st = fs.lstatSync(p); } catch { return null; }
      if (st.isFile()) found.push({ p, size: st.size });
    }
  }
  return found;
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

const locked = (dir) => {
  try { return has(path.resolve(dir, fs.readFileSync(path.join(dir, '.git'), 'utf8').match(/^gitdir:\s*(.+)$/m)[1].trim()), 'locked'); } catch { return true; }
};

/** Judges every scratch folder `deps.idle.folders()` names. Returns { removed: [{ dir, bytes, saved, left_out }], bytes }. */
export function sweepIdleScratch({ deps, now, quiet, dry, held, keep, out, until, late = () => false }) {
  const { folders, saved, gitsIn, git, gitAt, commands, rescueRoot, rebuildable } = deps.idle, removed = [], since = now - quiet;
  let bytes = 0;
  const running = commands();
  for (const dir of folders()) {
    if (late()) break;
    const stay = (why) => { keep(why); if (!/changed within|no time left/.test(why)) out(`kept scratch ${dir}: ${why}`); };
    if (dir.endsWith(ASIDE)) { // a run that was cut short left it: give it its name back, and judge it another day
      const back = dir.slice(0, -ASIDE.length);
      if (!dry && !fs.existsSync(back)) fs.renameSync(dir, back);
      stay('an earlier run stopped while removing it');
      continue;
    }
    if (!running) { stay('ps did not answer'); continue; }
    const says = dir.replace(/^\/private(?=\/)/, ''), named = running.some((c) => c.split(says).slice(1).some((rest) => !/^[\w.-]/.test(rest)));
    const why = held(dir) || (named ? 'a running command names it' : null);
    if (why) { stay(why); continue; }
    const seen = look(dir, { since, until });
    if (seen.why) { stay(seen.why); continue; }
    const skip = (d) => seen.outputs.includes(d), ok = saved(dir, skip), gits = gitsIn(dir, skip);
    if (ok !== true || !gits) { stay(ok === true ? 'its git checkouts could not be listed' : ok); continue; }
    const linked = gits.filter((g) => !g.own && !under(g.common, dir));
    if (linked.some((g) => locked(g.dir))) { stay('a git worktree in it is locked'); continue; }
    const ignored = ignoredFiles(gits, seen.outputs, { git, rebuildable });
    if (!ignored) { stay('a git checkout in it could not be read'); continue; }
    const all = [...seen.files, ...ignored].filter((f) => path.basename(f.p) !== '.DS_Store').map((f) => ({ ...f, rel: path.relative(dir, f.p) }));
    const small = all.filter((f) => f.size <= SAVE.file || LOG.test(f.p));
    if (small.length > SAVE.files || small.reduce((a, f) => a + f.size, 0) > SAVE.total) { stay('it holds more small files than a run copies out'); continue; }
    const size = deps.size(dir), isOpen = 'a process has it open';
    if (deps.openFresh(dir)) { stay(isOpen); continue; }
    const row = { dir, bytes: size, left_out: all.length - small.length };
    if (!dry) {
      const aside = dir + ASIDE, to = path.join(rescueRoot, `scratch-${path.basename(path.resolve(dir, '../..')).slice(0, 8)}-${path.basename(dir)}-${now}`);
      let bad = null, emptying = false;
      try {
        fs.renameSync(dir, aside);
        bad = look(aside, { since, until, moved: true }).why || (deps.openFresh(aside) ? isOpen : null);
        if (!bad) {
          if (small.length) { copyOut(small, aside, to); row.saved = to; }
          emptying = true;
          for (const r of seen.readOnly) fs.chmodSync(path.join(aside, path.relative(dir, r.p)), r.mode | 0o700);
          deps.remove(aside);
        }
      } catch (e) { bad = `it could not be ${emptying ? 'removed' : 'set aside and copied'} (${e.code || e.message})`; }
      if (bad) {
        try { if (fs.existsSync(aside) && !fs.existsSync(dir)) fs.renameSync(aside, dir); } catch { /* the next run gives it its name back */ }
        stay(fs.existsSync(aside) ? `${bad}; it is now at ${aside}` : bad);
        continue;
      }
      // Its checkout is gone, so this only drops the repository's note of it.
      for (const g of linked) if (gitAt(g.common, ['worktree', 'remove', g.dir]).status !== 0) out(`git still lists the removed worktree ${g.dir}`);
    }
    bytes += size; removed.push(row);
    const plural = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
    out(`${dry ? 'would remove' : 'removed'} idle scratch ${dir}: ${(size / 1073741824).toFixed(1)} GiB${small.length ? `; ${plural(small.length, 'small file')} ${dry ? 'would be ' : ''}copied to ${row.saved || rescueRoot}` : ''}${row.left_out ? `; ${plural(row.left_out, 'file')} over ${SAVE.file / 1048576} MiB not copied` : ''}`);
  }
  return { removed, bytes };
}
