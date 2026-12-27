// One pack family per retention pass. A normal `repack -ad` deletes its inputs
// before we can verify them and prunes loose copies, even with --keep-unreachable.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

const MiB = 2 ** 20, maxIds = 192 * MiB;
const present = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs && a.mode === b.mode && a.uid === b.uid;
const unchanged = (a, b) => same(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs;
const check = (ok, why) => { if (!ok) throw new Error(why); };
const availableHere = (p) => { const s = fs.statfsSync(p); return s.bavail * s.bsize; };
const allocated = (s) => s.blocks * 512;
const kept = (why) => ({ status: 'kept', bytes: 0, message: `kept Git packs: ${why}` });
const failed = (why) => ({ status: 'failed', bytes: 0, message: `Git pack upkeep failed: ${why}` });
const owned = (s) => s?.uid === process.getuid() && !(s.mode & 0o022);
const regular = (p) => {
  const s = present(p);
  check(owned(s) && s.isFile() && s.nlink === 1, 'unverified file ownership or links');
  return s;
};

// No shell, helpers, inherited Git environment or transport. Only single-process
// builtins; wait for close even on overflow, write failure or timeout.
async function git(ctx, dir, args, { objects, input, output, compare, limit = 1024, end = ctx.until } = {}) {
  const timeout = Math.floor(end - ctx.clock());
  check(timeout > 0, 'time budget exhausted');
  const env = {
    PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    ...(objects ? { GIT_OBJECT_DIRECTORY: objects } : {}),
  };
  const [cmd, argv] = ctx.background(ctx.gitPath, ['--git-dir', dir, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args]);
  const fd = input ? fs.openSync(input, 'r') : null;
  let ref, child, closed, bytes = 0, text = '';
  try {
    if (compare) ref = fs.openSync(compare, 'r');
    child = spawn(cmd, argv, { cwd: dir, env, stdio: [fd ?? 'ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' });
    let error, stderr = '';
    child.stderr.on('data', (data) => { if (stderr.length < 512) stderr += data.toString().slice(0, 512); });
    child.on('error', (e) => { error = e; });
    closed = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      check(bytes <= limit && ctx.clock() < end, 'Git exceeded the space or time budget');
      if (args[0] === 'rev-list') {
        check(!chunk.includes(0x3f), 'missing tree or commit; repair the clone before retrying');
      } else if (ref != null) {
        const buf = Buffer.allocUnsafe(chunk.length);
        check(fs.readSync(ref, buf) === chunk.length && buf.equals(chunk), 'local object IDs changed');
      } else if (output != null) {
        check(fs.writeSync(output, chunk) === chunk.length, 'short write while staging Git packs');
      } else if (args[0] !== 'cat-file') text += chunk.toString();
    }
    const code = await closed;
    const partial = args[0] === 'cat-file' && stderr.trim() === 'warning: This repository uses promisor remotes. Some objects may not be loaded.';
    check(!error && code === 0 && (!stderr || partial), `git ${args[0]} reported a problem or timed out`);
    if (ref != null) check(fs.fstatSync(ref).size === bytes, 'local object IDs changed');
    return args[0] === 'cat-file' ? bytes : text.trim();
  } finally {
    if (child?.pid && child.exitCode == null && !child.signalCode) child.kill('SIGKILL');
    if (closed) await closed;
    if (fd != null) fs.closeSync(fd);
    if (ref != null) fs.closeSync(ref);
  }
}

const inventory = (ctx, dir, options) => git(ctx, dir, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)'], { limit: maxIds, ...options });

// cat-file can silently skip a broken index. Check the v2 index's fanout,
// pack ID and checksum before trusting the inventory, without buffering it.
function checkIndex(base, count, ctx, end, mark) {
  const fd = fs.openSync(`${base}.idx`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const size = fs.fstatSync(fd).size, buf = Buffer.alloc(65536);
    const hash = createHash('sha1');
    check(size >= 1032 + count * 28 + 40 && size <= 1032 + count * 36 + 40, 'invalid pack index length');
    for (let at = 0; at < size - 20;) {
      check(ctx.clock() < end, 'pack index verification timed out');
      const n = Math.min(buf.length, size - 20 - at);
      check(fs.readSync(fd, buf, 0, n, at) === n, 'short pack index');
      if (!at) check(buf.readUInt32BE(0) === 0xff744f63 && buf.readUInt32BE(4) === 2 && buf.readUInt32BE(1028) === count, 'invalid pack index header');
      hash.update(buf.subarray(0, n));
      at += n;
    }
    check(fs.readSync(fd, buf, 0, 40, size - 40) === 40 && base.endsWith(buf.toString('hex', 0, 20)) && hash.digest().equals(buf.subarray(20, 40)), 'pack index checksum mismatch');
    for (let i = 0; i < count; i += 3000) {
      check(ctx.clock() < end, 'pack selection timed out');
      const n = Math.min(count - i, 3000) * 20;
      check(fs.readSync(fd, buf, 0, n, 1032 + 20 * i) === n, 'short pack index');
      for (let j = 0; j < n; j += 20) mark(buf, j);
    }
  } finally { fs.closeSync(fd); }
}

// Select only this family's IDs. Never hardlink a live input into scratch:
// a direct repacker could remove its name just as an aborted pass unlinks ours.
function selectIds(ctx, c, all, count, output) {
  const raw = Buffer.allocUnsafe(count * 20), selected = new Uint8Array(count);
  const fd = fs.openSync(all, 'r'), chunk = Buffer.alloc(4096 * 41);
  try {
    for (let i = 0; i < count; i += 4096) {
      check(ctx.clock() < ctx.startBy, 'object selection timed out');
      const n = Math.min(count - i, 4096);
      check(fs.readSync(fd, chunk, 0, n * 41) === n * 41, 'short object inventory');
      const hex = chunk.toString('ascii', 0, n * 41).replaceAll('\n', '');
      check(raw.write(hex, i * 20, 'hex') === n * 20, 'invalid object inventory');
    }
  } finally { fs.closeSync(fd); }
  // Narrow each lookup to the matching first two bytes. A heavily duplicated
  // store can have millions of index entries but only a few IDs per prefix.
  const start = new Uint32Array(65537);
  for (let i = 0; i < count; i++) start[raw.readUInt16BE(i * 20) + 1]++;
  for (let i = 1; i < start.length; i++) start[i] += start[i - 1];
  const mark = (ids, at) => {
    const prefix = ids.readUInt16BE(at);
    let lo = start[prefix], hi = start[prefix + 1];
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const cmp = raw.compare(ids, at, at + 20, mid * 20, mid * 20 + 20);
      if (!cmp) { selected[mid] = 1; return; }
      if (cmp < 0) lo = mid + 1;
      else hi = mid;
    }
    throw new Error('pack index disagrees with local inventory');
  };
  for (const [base, n] of c.counts) checkIndex(path.join(c.packs, base), n, ctx, ctx.startBy, mark);
  let total = 0;
  for (let i = 0; i < count; i += 4096) {
    check(ctx.clock() < ctx.startBy, 'object selection timed out');
    let lines = '';
    for (let j = i; j < Math.min(i + 4096, count); j++) {
      if (selected[j]) lines += `${raw.toString('hex', j * 20, j * 20 + 20)}\n`;
    }
    check(fs.writeSync(output, lines) === lines.length, 'short write of selected object IDs');
    total += lines.length / 41;
  }
  return total;
}

function candidate(ctx, repo) {
  // A linked worktree never grants authority over the checkout its pointer names.
  const dot = path.join(repo, '.git'), meta = present(dot);
  if (meta && !meta.isDirectory()) return;
  const common = meta ? dot : repo, objects = path.join(common, 'objects'), packs = path.join(objects, 'pack');
  if (ctx.held(repo) || ctx.held(common) || fs.realpathSync(repo) !== repo) return;
  const dirs = [repo, common, objects, packs].map((p) => [p, fs.lstatSync(p)]);
  const config = path.join(common, 'config'), configStat = regular(config);
  check(configStat.size < MiB && !/^\s*(?:(?:preciousObjects|objectFormat|sharedRepository)\b|\[\s*include)/im.test(fs.readFileSync(config, 'utf8')), 'unsupported Git storage configuration');
  const checkDirs = () => {
    check(fs.realpathSync(packs) === packs && dirs.every(([p, s]) => owned(s) && s.isDirectory() && same(s, present(p))), 'repository path changed');
  };
  const checkPath = () => {
    checkDirs();
    check(unchanged(configStat, present(config)) && !present(`${config}.lock`), 'Git configuration changed');
    check(!ctx.held(repo) && !ctx.held(common), 'protected repository');
    check(!present(path.join(common, 'commondir')) && !present(path.join(common, 'gc.pid')), 'repository is busy or redirected');
    // rev-list treats shallow boundaries as roots, hiding missing parents.
    check(!present(path.join(common, 'shallow')) && !present(path.join(common, 'shallow.lock')), 'shallow history or a changing shallow boundary');
    const info = path.join(objects, 'info');
    check(!present(info) || (present(info).isDirectory() && !present(path.join(info, 'alternates')) && !present(path.join(info, 'http-alternates'))), 'alternate object store');
    check(!present(path.join(packs, 'multi-pack-index')) && !present(path.join(packs, 'multi-pack-index.d')), 'unsupported multi-pack-index');
  };
  checkPath();
  const work = path.join(objects, 'housesitter-packs');
  check(!present(work), 'previous pack recovery needs inspection');
  const names = fs.readdirSync(packs);
  if (names.length < 4) return;
  const groups = [[], []], files = new Map(), dead = [];
  let preboot = 0, active = 0, personal = 0, temp = 0, busyTemp = false;
  for (const n of names) {
    check(ctx.clock() < ctx.startBy, 'pass deadline reached');
    if (/^tmp_pack_[a-zA-Z0-9]{6}$/.test(n)) {
      const p = path.join(packs, n), s = regular(p);
      files.set(n, s);
      temp++;
      dead.push([p, s]);
      if (!(Math.max(s.ctimeMs, s.birthtimeMs, s.mtimeMs) < ctx.boot) ||
          ctx.openFresh(p, { checkedFile: true, until: ctx.startBy }) !== false || !unchanged(s, present(p))) busyTemp = true;
      continue;
    }
    check(/^pack-[a-f0-9]{40}\.(pack|idx|promisor|rev|keep)$/.test(n), 'unknown pack files or metadata');
    const p = path.join(packs, n), s = regular(p);
    files.set(n, s);
    if (n.endsWith('.keep')) {
      const match = s.size <= 512 && /^fetch-pack [1-9]\d* on ([^\s]+)\n$/.exec(fs.readFileSync(p, 'utf8'));
      if (!match || match[1] !== ctx.hostname) personal++;
      else if (Math.max(s.ctimeMs, s.birthtimeMs, s.mtimeMs) < ctx.boot && ctx.openFresh(p, { checkedFile: true, until: ctx.startBy }) === false) preboot++;
      else active++;
    }
  }
  // Git's fetch writes `fetch-pack <pid> on <host>` to lock its pack until its refs are updated, then removes it. After
  // a restart that process is gone, so the marker protects nothing: its pack is repacked like the rest, with every
  // object kept. (`git fetch-pack -k -k` leaves the same text as a lock its caller should remove; that ends at a
  // restart too.) A tmp_pack_* from before the restart is a download nobody can finish; `git prune` removes those too.
  // Any other text in a .keep is somebody's choice and stops the repack.
  if (active || personal || busyTemp) return kept(`${preboot} preboot fetch, ${active} active or uncertain fetch, ${personal} personal or unknown keep, ${temp} temporary files`);
  for (const n of names) {
    check(ctx.clock() < ctx.startBy, 'pass deadline reached');
    if (n.startsWith('tmp_pack_')) continue;
    const base = n.split('.')[0];
    check(files.has(`${base}.idx`) && files.has(`${base}.pack`), 'incomplete pack');
    if (n.endsWith('.pack')) groups[Number(files.has(`${base}.promisor`))].push(base);
  }
  const weight = (g) => g.reduce((sum, b) => sum + files.get(`${b}.idx`).size, 0);
  const group = weight(groups[1]) > weight(groups[0]) ? groups[1] : groups[0];
  if (group.length < 2) return;
  let entries = 0;
  const counts = new Map();
  for (const base of group) {
    check(ctx.clock() < ctx.startBy, 'pass deadline reached');
    const fd = fs.openSync(path.join(packs, `${base}.pack`), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const h = Buffer.alloc(12);
      const trailer = Buffer.alloc(20);
      check(fs.readSync(fd, h) === 12 && h.toString('ascii', 0, 4) === 'PACK' && [2, 3].includes(h.readUInt32BE(4)), 'unrecognized pack');
      check(fs.readSync(fd, trailer, 0, 20, fs.fstatSync(fd).size - 20) === 20 && base.endsWith(trailer.toString('hex')), 'pack ID mismatch');
      const count = h.readUInt32BE(8);
      counts.set(base, count);
      entries += count;
    } finally { fs.closeSync(fd); }
  }
  if (group.some((base) => counts.get(base) * 2 > entries)) return;
  return { common, objects, packs, work, checkPath, checkDirs, group, files, counts, entries, dead, promisor: group === groups[1], partial: groups[1].length > 0 };
}

function lock(dir) {
  fs.mkdirSync(dir, { mode: 0o700 });
  const held = fs.lstatSync(dir);
  const verify = () => check(same(held, present(dir)), 'lock ownership changed');
  return { verify, bytes: allocated(held), release() { verify(); fs.rmdirSync(dir); } };
}

async function repack(ctx, c, count) {
  const { objects, packs, checkPath, group, files, entries } = c;
  const chosen = new Set(group);
  const originals = [...files].filter(([n]) => chosen.has(n.split('.')[0]));
  const oldPacks = originals.reduce((sum, [, s]) => sum + allocated(s), 0);
  const maxPack = originals.reduce((sum, [n, s]) => sum + (n.endsWith('.pack') ? s.size : 0), 0);
  const enough = () => check(ctx.available(packs) >= ctx.floor + maxPack + 2 * maxIds + 40 * count, 'not enough free space to verify a replacement');
  const verifyBy = ctx.until - 5 * 60000;
  const time = (end) => check(ctx.clock() < end, 'pack deadline reached');
  const idle = (end) => {
    check(ctx.clock() < end && ctx.openFresh(packs, { until: end, strict: true }) === false, 'packs may be in use or time ran out');
    time(end);
    checkPath();
    check(fs.readdirSync(packs).length === files.size, 'pack files changed');
    for (const [n, s] of files) {
      time(end);
      check(unchanged(s, present(path.join(packs, n))), 'pack files changed');
    }
    time(end);
  };
  enough();
  // --missing=print disables lazy fetch even on older Git. With no names or
  // blobs, '?' can only mark missing history or a directory tree.
  const graph = ['rev-list', '--objects', '--all', '--reflog', '--indexed-objects', ...(c.partial ? ['--filter=blob:none'] : []), '--missing=print', '--no-object-names'];
  if (ctx.dry) await git(ctx, c.common, graph, { limit: maxIds, end: ctx.startBy });
  idle(ctx.startBy);
  check(ctx.clock() < ctx.startBy && ctx.clock() < verifyBy, 'pass deadline reached');
  if (ctx.dry) return { status: 'preview', entries, objects: count, bytes: 0, message: `would repack Git packs after checking unreachable objects: ${entries} entries for ${count} local objects` };

  const device = fs.lstatSync(objects).dev;
  const writer = lock(path.join(objects, 'maintenance.lock'));
  try {
    checkPath();
    const before = ctx.sizeOf(objects, { device, until: ctx.startBy, clock: ctx.clock }) - writer.bytes;
    const newPacks = await replace(ctx, c, { writer, idle, originals, count, maxPack, oldPacks, verifyBy, graph, time, enough });
    // The repack is done, so trouble here must not lose its result: a download that can't be removed waits for the next one.
    let abandoned = 0, removed = 0;
    const tidyBy = ctx.until - 60000; // leaves time to measure
    for (const [p, s] of c.dead) {
      try {
        if (ctx.clock() >= tidyBy || ctx.openFresh(p, { checkedFile: true, until: tidyBy }) !== false) continue;
        checkPath();
        if (!unchanged(s, present(p)) || present(p).nlink !== 1) continue;
        fs.unlinkSync(p);
        abandoned += allocated(s);
        removed++;
      } catch { /* left where it is */ }
    }
    const after = ctx.sizeOf(objects, { device, until: ctx.until, clock: ctx.clock }) - writer.bytes;
    checkPath();
    writer.verify();
    const replacementBytes = oldPacks - newPacks + abandoned, delta = before - after;
    const bytes = Math.max(0, Math.min(delta, replacementBytes));
    return { status: 'repacked', entries, objects: count, device, before, after, delta, replacementBytes, bytes,
      message: `Git packs: ${entries} entries for ${count} local objects; object store ${before} -> ${after} allocated bytes; credited ${bytes} bytes${removed ? `; removed ${removed} unfinished download${removed === 1 ? '' : 's'} from before the restart` : ''}` };
  } finally { writer.release(); }
}

async function replace(ctx, c, { writer, idle, originals, count, maxPack, oldPacks, verifyBy, graph, time, enough }) {
  const { objects, packs, work, checkPath, files, entries, promisor } = c;
  const created = new Map();
  const track = (p) => { created.set(p, fs.lstatSync(p)); return p; };
  const mkdir = (p) => { fs.mkdirSync(p, { mode: 0o700 }); return track(p); };
  const put = (p, text) => { fs.writeFileSync(p, text, { flag: 'wx', mode: 0o600 }); return track(p); };
  const link = (p, to) => { fs.linkSync(p, to); return track(to); };
  const save = async (p, fn) => {
    const fd = fs.openSync(p, 'wx', 0o400);
    try {
      const result = await fn(fd);
      fs.fsyncSync(fd);
      return result;
    } finally {
      created.set(p, fs.fstatSync(fd));
      fs.closeSync(fd);
      check(unchanged(created.get(p), present(p)), 'staging output changed');
    }
  };
  const discard = (p, s) => {
    time(ctx.until);
    check(s.isDirectory() ? same(s, present(p)) : unchanged(s, present(p)), `staging path changed; inspect ${work}`);
    if (s.isDirectory()) fs.rmdirSync(p);
    else fs.unlinkSync(p);
    created.delete(p);
  };
  let publishing = false, verified = false;
  try {
    checkPath();
    time(ctx.startBy);
    mkdir(work);
    put(path.join(work, 'HEAD'), 'ref: refs/heads/main\n');
    mkdir(path.join(work, 'refs'));
    const fresh = mkdir(path.join(mkdir(path.join(work, 'objects')), 'pack'));
    const retired = mkdir(path.join(work, 'old'));
    const all = path.join(work, 'all'), ids = path.join(work, 'ids');
    const inventoryBytes = await save(all, (output) => inventory(ctx, work, { objects, output, end: ctx.startBy }));
    check(inventoryBytes === count * 41, 'local object count changed');
    // Include loose, dangling and packed roots as well as refs, reflogs and indexes.
    await git(ctx, c.common, [...graph, '--stdin'], { input: all, limit: maxIds, end: ctx.startBy });
    const selected = await save(ids, (output) => selectIds(ctx, c, all, count, output));
    check(selected > 0 && entries >= 2 * selected, 'too few duplicates in one pack family');
    enough();
    check(ctx.clock() < ctx.startBy, 'pass deadline reached before packing');
    const pack = path.join(work, 'new.pack'), idx = path.join(work, 'new.idx');
    await save(pack, (output) => git(ctx, work, ['pack-objects', '--stdout', '--threads=1', '--window-memory=32m', '-q'], { objects, input: ids, output, limit: maxPack, end: verifyBy }));
    // index-pack runs in an empty object database. No original, alternate or
    // promisor remote can supply a missing delta base during verification.
    const hash = await git(ctx, work, ['index-pack', '--no-rev-index', '--threads=1', pack], { end: verifyBy });
    track(idx);
    check(/^[a-f0-9]{40}$/.test(hash), 'invalid replacement pack ID');
    const base = `pack-${hash}`;
    check(![...files.keys()].some((n) => n.startsWith(`${base}.`)), 'replacement already exists');
    const replacement = [];
    if (promisor) replacement.push(put(path.join(fresh, `${base}.promisor`), ''));
    replacement.push(link(pack, path.join(fresh, `${base}.pack`)), link(idx, path.join(fresh, `${base}.idx`)));
    await inventory(ctx, work, { compare: ids, end: verifyBy });
    const newPacks = replacement.reduce((sum, p) => sum + allocated(present(p)), 0);
    check(newPacks < oldPacks, 'replacement would not save space');
    const expected = replacement.map((p) => [path.join(packs, path.basename(p)), created.get(p)]);
    await inventory(ctx, work, { objects, compare: all, end: verifyBy });
    idle(verifyBy);
    writer.verify();
    ctx.lock.verify();
    // Git's index-pack --keep ordering: reserve a previously absent name
    // before publishing the pack or its index. A concurrent repack sees
    // either no such pack or a kept pack. Never overwrite an existing name.
    const pin = path.join(packs, `${base}.keep`);
    const marker = put(path.join(work, 'pin'), 'housesitter: verifying pack replacement\n');
    time(verifyBy);
    fs.linkSync(marker, pin);
    publishing = true;
    files.set(path.basename(pin), present(pin));
    for (const p of replacement) {
      time(verifyBy);
      fs.linkSync(p, path.join(packs, path.basename(p)));
      files.set(path.basename(p), present(p));
    }
    idle(verifyBy);
    const pinned = () => {
      c.checkDirs();
      writer.verify();
      ctx.lock.verify();
      check(ctx.clock() < ctx.until && unchanged(created.get(marker), present(pin)) && expected.every(([p, s]) => unchanged(s, present(p))), 'replacement or keep changed during retirement');
      time(ctx.until);
    };
    // Keep every old file recoverable, including sidecars, through the last comparison.
    // A dead fetch's marker goes first: a pack that still has one looks kept. The replacement is already live and pinned.
    const turn = (n) => (n.endsWith('.keep') ? 0 : n.endsWith('.idx') ? 1 : 2);
    for (const [n, s] of originals.sort(([a], [b]) => turn(a) - turn(b))) {
      pinned();
      const live = path.join(packs, n), old = path.join(retired, n);
      const keep = path.join(packs, `${n.split('.')[0]}.keep`);
      check(unchanged(s, present(live)) && (live === keep || !present(keep)) && !present(old), 'original pack changed or became kept');
      time(ctx.until);
      fs.renameSync(live, old);
      if (!unchanged(s, present(old)) || present(keep)) {
        fs.linkSync(old, live);
        throw new Error('file changed during retirement');
      }
      track(old);
      files.delete(n);
    }
    await inventory(ctx, work, { objects, compare: all });
    idle(ctx.until);
    pinned();
    for (const [n] of originals) {
      time(ctx.until);
      check(present(path.join(retired, n)).nlink === 1, 'original pack acquired another link');
    }
    verified = true;
    // The pin is the last live name released, after retiring the backups.
    for (const [p, s] of [...created].reverse()) {
      if (p === work || p === marker) continue;
      pinned();
      discard(p, s);
    }
    pinned();
    const released = path.join(work, 'released');
    fs.renameSync(pin, released);
    if (!unchanged(created.get(marker), present(released))) {
      fs.linkSync(released, pin);
      throw new Error('keep changed during release');
    }
    track(released);
    publishing = false;
    return newPacks;
  } catch (e) {
    if (publishing) throw new Error(`pack handoff interrupted (${e.message}); inspect ${work} before retrying`);
    throw e;
  } finally {
    if (!publishing) {
      checkPath();
      for (const [p, s] of [...created].reverse()) {
        time(ctx.until);
        writer.verify();
        ctx.lock.verify();
        if (!verified) {
          for (const [n, stat] of originals) {
            time(ctx.until);
            check(unchanged(stat, present(path.join(packs, n))), `originals changed; inspect ${work}`);
          }
        }
        discard(p, s);
      }
    }
  }
}

export async function maintainPacks({ clock = Date.now, boot = Date.now() - os.uptime() * 1000, hostname = os.hostname(), available = availableHere, gitPath = '/usr/bin/git', ...options }) {
  const ctx = { clock, boot, hostname, available, gitPath, ...options };
  try { return await run(ctx); }
  catch (e) { return e.code === 'EEXIST' ? kept('a lock or existing file blocks maintenance') : failed(e.message); }
}

async function run(ctx) {
  let reason;
  try {
    if (!ctx.dry) ctx.lock = lock(path.join(ctx.state, 'git-packs.lock'));
    const repos = [...new Set(ctx.repos(() => ctx.clock() >= ctx.startBy))];
    const start = repos.indexOf(ctx.previous) + 1;
    for (let i = 0; i < repos.length; i++) {
      const repo = repos[(start + i) % repos.length];
      if (ctx.clock() >= ctx.startBy) return kept('pass deadline reached');
      // Even the first marker's open-file probe can consume the pass budget.
      if (!ctx.dry) ctx.advance?.(repo);
      let c, bytes;
      try {
        c = candidate(ctx, repo);
        if (!c) continue;
        if (c.status) { reason ??= c; continue; }
        // Including loose objects makes this a conservative lower bound on duplication.
        bytes = await inventory(ctx, c.common, { end: ctx.startBy });
        check(bytes > 0 && bytes % 41 === 0, 'unsupported object inventory');
        if (c.entries < 2 * (bytes / 41)) continue;
      } catch (e) { reason ??= kept(e.message); continue; }
      return await repack(ctx, c, bytes / 41);
    }
    return reason;
  } finally { ctx.lock?.release(); }
}
