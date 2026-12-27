// Disk images that finished Copilot sessions left in their files folder (#1737), for `housesitter build-sweep` with
// `disk_prune.session_images` on. Only the images go, one by one. The session's history, database, scripts and every other file stay.
import fs from 'node:fs';
import path from 'node:path';
import { loopState, readTail } from '@ouro.bot/shepherd';
import { namedBy } from './idle-agents.mjs';

const IMAGE = /\.(img|qcow2|cpio|iso)$/i, SESSION = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const gib = (b) => `${(b / 2 ** 30).toFixed(1)} GiB`;
const stat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const changed = (st) => Math.max(st.mtimeMs, st.ctimeMs);

/** Every file in a session's `files`, as { file, dir, image, checkout }: `dir` is the session's folder, `image` says its name is a disk image's, and
 * `checkout` that it lies in a Git checkout. Links aren't followed. Throws when a folder can't be read or time is up: a file nobody looked at may be
 * built on an image that would go. */
export function sessionImages(root, until = Infinity) {
  const found = [];
  if (!stat(root)) return found;
  for (const id of fs.readdirSync(root)) {
    const own = path.join(root, id), files = path.join(own, 'files');
    if (!SESSION.test(id) || !stat(own)?.isDirectory() || !stat(files)?.isDirectory()) continue;
    const todo = [{ dir: files, inside: Boolean(stat(path.join(own, '.git'))) }];
    for (let at; (at = todo.pop());) {
      const { dir } = at;
      if (Date.now() > until) throw new Error('there was no time left to list them');
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      const checkout = at.inside || entries.some((e) => e.name === '.git');
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory() && e.name !== '.git') todo.push({ dir: p, inside: checkout });
        else if (e.isFile()) found.push({ file: p, dir: own, image: IMAGE.test(e.name), checkout });
      }
    }
  }
  return found;
}

/** The image a qcow2 is built on, which it can't be read without: a path, null for none, or undefined when that can't be told. */
// A header is at most 104 bytes of fixed fields; bit 2 of the features at byte 72 says the data itself is in another file, which isn't followed.
export function builtOn(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(20);
    if (fs.readSync(fd, head, 0, 20, 0) < 20 || head.toString('latin1', 0, 4) !== 'QFI\xfb') return null;
    const features = Buffer.alloc(8);
    if (head.readUInt32BE(4) >= 3 && (fs.readSync(fd, features, 0, 8, 72) < 8 || features[7] & 4)) return undefined;
    const at = Number(head.readBigUInt64BE(8)), size = head.readUInt32BE(16);
    if (!at || !size) return null;
    if (size > 1023) return undefined; // the format's own limit
    const name = Buffer.alloc(size);
    if (fs.readSync(fd, name, 0, size, at) !== size) return undefined;
    const base = name.toString('utf8').replace(/^file:/, '');
    return /^[a-z][a-z0-9+.-]*:/i.test(base) ? undefined : path.resolve(path.dirname(file), base);
  } catch { return undefined; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Finished, with nothing written to its history for `quiet`. No history, or one that can't be read, isn't finished. */
export function sessionDone(history, now, quiet) {
  const st = stat(history);
  return Boolean(st?.isFile() && changed(st) < now - quiet && loopState(readTail(history)).why === 'task complete');
}

/** `deps`: { list(until), attached(): text naming every attached image, or null, processes(), openFresh(file), remove(file) }. */
export function sweepSessionImages({ deps, now, quiet, dry, held, keep, out, until, late = () => false }) {
  const removed = [], hours = `${quiet / 3600000} h`;
  let bytes = 0, all;
  const none = (why) => { keep(why); out(`kept all disk images of sessions: ${why}`); return { removed, bytes }; };
  try { all = deps.list(until); } catch (e) { return none(e.message); }
  const why = (x) => {
    const st = stat(x.file);
    if (!st?.isFile()) return 'it is gone';
    if (x.checkout) return 'it is in a Git checkout';
    if (held(x.file)) return 'it is under AgentBundles or a vault';
    if (st.nlink > 1) return 'another name for it would keep the space';
    if (!(changed(st) < now - quiet)) return `it changed within ${hours}`;
    return sessionDone(path.join(x.dir, 'events.jsonl'), now, quiet) ? null : 'its session has not finished, or did within that time';
  };
  const going = [];
  for (const x of all.filter((f) => f.image)) { const no = why(x); if (no) keep(no); else going.push(x); }
  if (!going.length) return { removed, bytes };
  const attached = deps.attached(), running = deps.processes();
  if (attached === null) return none('macOS did not say which images are attached');
  if (!running) return none('the running processes could not be listed');
  // A script in the session's folder may start a machine from any image there again.
  const works = (dir) => namedBy(dir, running) || running.some(({ cwd }) => `${cwd ?? ''}/`.startsWith(`${dir}/`));
  const used = (x) => (attached.includes(path.basename(x.file)) ? 'it may be attached' : works(x.dir) ? "a running process uses its session's folder" : namedBy(x.file, running) ? 'a running process names it' : deps.openFresh(x.file) ? 'a process has it open' : null);
  // What each file is built on, as the file system's own number for it: two spellings of a name can be one file. A base that is gone holds nothing.
  const number = (p) => { const st = fs.statSync(p, { throwIfNoEntry: false }); return st ? `${st.dev}:${st.ino}` : null; };
  const bases = new Map();
  for (const x of all) {
    if (Date.now() > until) return none('there was no time left to see which are built on others');
    let base = builtOn(x.file);
    if (base) try { base = number(base); } catch { base = undefined; }
    if (base === undefined) out(`could not tell whether ${x.file} is built on another image, so every other image it may need stays`);
    if (base !== null) bases.set(x, base);
  }
  const gone = new Set();
  const needed = (x) => {
    for (const [other, base] of bases) {
      if (gone.has(other) || other === x) continue;
      if (base === undefined) return 'an image that stays may be built on it';
      if (base === number(x.file)) return 'an image that stays is built on it';
    }
    return null;
  };
  // Newest first, since an image is made after the one it is built on; then once more for each layer whose dates don't follow that order.
  let left = going.map((x) => ({ x, at: stat(x.file)?.mtimeMs ?? 0 })).sort((a, b) => b.at - a.at).map(({ x }) => x);
  const reason = new Map();
  sweep: for (let again = true; again && left.length;) {
    again = false;
    const next = [];
    for (const x of left) {
      if (late()) break sweep;
      const no = Date.now() > until ? 'there was no time left to check it' : needed(x) ?? used(x) ?? why(x);
      if (no) { reason.set(x, no); if (/built on it/.test(no)) next.push(x); continue; }
      const st = stat(x.file), size = st.blocks * 512;
      if (!dry) try { deps.remove(x.file); } catch (e) { reason.set(x, `it could not be removed (${e.code || e.message})`); continue; }
      reason.delete(x); gone.add(x); again = true;
      bytes += size; removed.push({ dir: x.file, image: true, bytes: size });
      out(`${dry ? 'would remove' : 'removed'} disk image ${x.file} of a finished session: ${gib(size)}`);
    }
    left = next;
  }
  for (const no of reason.values()) keep(no);
  return { removed, bytes };
}
