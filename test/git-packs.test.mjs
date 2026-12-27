import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Disk from '../src/disk-prune.mjs';

const GiB = 2 ** 30;
const env = {
  HOME: os.homedir(), PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: os.tmpdir(),
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

function traceGit(t, root) {
  const trace = path.join(root, 'trace.jsonl'), spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (cmd, args, options) => {
    assert.equal(options.env.GIT_NO_LAZY_FETCH, '1');
    assert.equal(options.env.GIT_ALLOW_PROTOCOL, '');
    assert.ok(options.cwd.startsWith(`${root}/`));
    assert.ok(args.includes('/usr/bin/git') && (cmd === '/usr/bin/nice' || args.includes('/usr/bin/nice')));
    return spawn(cmd, args, { ...options, env: { ...options.env, GIT_TRACE2_EVENT: trace } });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return () => fs.readFileSync(trace, 'utf8').trim().split('\n').map((s) => JSON.parse(s)).filter((r) => r.event === 'cmd_name').map((r) => r.name);
}

function fixture({ bare = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'packs-'));
  const repo = path.join(root, 'repo'), state = path.join(root, 'state');
  const common = bare ? repo : path.join(repo, '.git'), packs = path.join(common, 'objects/pack');
  fs.mkdirSync(state);
  fs.mkdirSync(repo);
  const git = (args, input) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repo, env, input, encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  git(['init', '--template=', '-q', '-b', 'main', ...(bare ? ['--bare'] : [])]);
  git(['config', 'gc.auto', '0']);
  git(['config', 'maintenance.auto', 'false']);
  const absent = git(['hash-object', '--stdin'], 'offline');
  const tree = git(['mktree', '--missing'], `100644 blob ${absent}\tmissing\n`);
  const head = git(['commit-tree', tree], 'tip');
  git(['update-ref', 'refs/heads/main', head]);
  const pack = (ids) => path.join(packs, `pack-${git(['pack-objects', '-q', path.join(packs, 'pack')], ids.join('\n') + '\n')}`);
  const empty = git(['mktree'], '');
  const unreachable = git(['commit-tree', empty], 'packed, no ref');
  const normal = pack([empty, unreachable]);
  const extra = Array.from({ length: 6 }, (_, i) => git(['commit-tree', tree], `packed promise ${i}`));
  const promised = extra.map((id) => {
    const base = pack([head, tree, ...extra.filter((x) => x !== id)]);
    fs.writeFileSync(`${base}.promisor`, `${head} refs/heads/main\n`);
    return base;
  });
  git(['prune-packed']);
  const loose = git(['commit-tree', empty], 'loose, no ref');
  git(['config', 'remote.origin.promisor', 'true']);
  git(['config', 'remote.origin.partialclonefilter', 'blob:none']);
  git(['config', 'remote.origin.url', 'offline://never']);
  if (!bare) for (const dir of ['one', 'two']) git(['worktree', 'add', '-q', '--no-checkout', '--detach', path.join(root, dir), head]);
  const ids = () => git(['cat-file', '--batch-check=%(objectname)', '--batch-all-objects']).split('\n');
  const files = () => fs.readdirSync(packs).sort();
  const bytes = () => {
    const objects = path.join(common, 'objects');
    return [objects, ...fs.readdirSync(objects, { recursive: true }).map((n) => path.join(objects, n))]
      .reduce((sum, p) => sum + fs.lstatSync(p).blocks * 512, 0);
  };
  const rows = [], lines = [];
  let data = {};
  const deps = {
    now: () => 1800000000000, usage: () => ({ free: 800 * GiB, size: 1000 * GiB }),
    readState: () => data, writeState: (s) => { data = s; }, passLog: (r) => rows.push(r),
    appWorktrees: () => new Set(), liveSessions: () => new Set(), histories: () => [], worktrees: () => [],
    caches: () => [], scratch: () => [], deadSessions: () => [], clones: () => [], tell: async () => {},
  };
  const run = (opts = {}, overrides = {}) => {
    deps.gitPacks = (options) => Disk.packUpkeep({
      ...options, state, repoRoots: [root], openFresh: () => false, protectedBy: () => false,
      available: () => 800 * GiB, hostname: 'fixture', boot: 1, ...overrides,
    });
    return Disk.pass({ t: { retainEvery: 0 }, ...opts }, deps, (l) => lines.push(l));
  };
  return { root, repo, common, state, packs, promised, normal, git, ids, files, bytes, absent, head, unreachable, loose, run, rows, lines, deps, promisedIds: [tree, head, ...extra].sort() };
}

test('hourly disk upkeep reduces duplicated packs once for a partial clone and its linked worktrees', async (t) => {
  const f = fixture(), before = f.ids(), bytes = f.bytes();
  const commands = traceGit(t, f.root);
  assert.ok(before.includes(f.unreachable) && before.includes(f.loose) && !before.includes(f.absent));
  const result = await f.run();
  assert.ok(f.bytes() < bytes, `pack allocation did not fall: ${f.lines.join('; ')}`);
  assert.equal(result.gitPacks.before, bytes);
  assert.equal(result.gitPacks.after, f.bytes());
  assert.equal(result.reclaimedBytes, bytes - f.bytes(), result.gitPacks?.message);
  assert.equal(commands().filter((s) => s === 'pack-objects').length, 1);
  assert.ok(!commands().includes('fetch'));
  assert.equal(f.rows[0].reclaimedBytes, result.reclaimedBytes);
  assert.deepEqual(f.ids(), before);
  t.diagnostic(result.gitPacks.message);
  assert.equal(f.files().filter((n) => n.endsWith('.promisor')).length, 1);
  const idx = path.join(f.packs, f.files().find((n) => n.endsWith('.promisor')).replace(/\.promisor$/, '.idx'));
  assert.deepEqual(f.git(['show-index'], fs.readFileSync(idx)).split('\n').map((line) => line.split(' ')[1]), f.promisedIds);
  assert.ok(fs.existsSync(`${f.normal}.idx`));
  assert.ok(fs.existsSync(path.join(f.common, 'objects', f.loose.slice(0, 2), f.loose.slice(2))));
  assert.equal(f.git(['worktree', 'list', '--porcelain']).match(/^worktree /gm).length, 3);
  for (const idx of f.files().filter((n) => n.endsWith('.idx'))) f.git(['verify-pack', path.join(f.packs, idx)]);
  assert.equal((await f.run({ t: {} })).reclaimedBytes, 0);
  assert.equal(f.rows[1].retention, false);
});

test('object allocation falls while free space falls too; a later ordinary pass samples only that volume and takes no credit', async (t) => {
  const f = fixture(), before = f.bytes(), device = fs.statSync(f.packs).dev;
  let now = f.deps.now(), samples = 0;
  f.deps.now = () => now;
  f.deps.usage = () => ({ free: (f.files().length > 10 ? 238 : 235) * GiB, size: 1000 * GiB });
  f.deps.freeOnDevice = (id) => { samples++; assert.equal(id, device); return 250 * GiB; };
  const r = await f.run();
  assert.ok(before > f.bytes());
  assert.equal(r.reclaimedBytes, before - f.bytes());
  assert.equal(f.rows[0].free, 238 * GiB);
  assert.equal(f.rows[0].after, 235 * GiB);
  assert.equal(samples, 0);
  now += 60000;
  await f.run({ t: {} });
  assert.equal(samples, 0);
  now += 9 * 60000;
  const later = await f.run({ t: {} });
  assert.equal(later.reclaimedBytes, 0);
  assert.equal(f.rows.at(-1).retention, false);
  assert.equal(f.rows.at(-1).gitPackVolume.free, 250 * GiB);
  assert.equal(f.rows.at(-1).gitPackVolume.repackedAt, f.rows[0].at);
  assert.equal(samples, 1);
  t.diagnostic(`objects/ shrank by ${r.reclaimedBytes} bytes; simulated free GiB 238 -> 235, then 250 after ten minutes; later credit ${later.reclaimedBytes}`);
  now += 10 * 60000;
  await f.run({ t: {} });
  assert.equal(samples, 1);
});

test('preview preserves the pending sample, and a missing Git volume never inherits the system disk reading', async () => {
  const now = 1800000000000;
  let state = { retentionAt: now, pendingGitPackVolume: { at: now - 10 * 60000, device: 7 } };
  const deps = {
    now: () => now, usage: () => ({ free: 800 * GiB }), readState: () => state, writeState: (s) => { state = s; },
    freeOnDevice: () => null,
  };
  assert.equal((await Disk.pass({ dry_run: true }, deps)).gitPackVolume, undefined);
  assert.equal(state.pendingGitPackVolume.device, 7);
  const r = await Disk.pass({}, deps);
  assert.ok(r.gitPackVolume.unavailable);
  assert.equal(r.gitPackVolume.free, undefined);
  assert.equal(r.reclaimedBytes, 0);
});

test('final review: two forced passes inside five minutes cannot overwrite the first volume sample', async () => {
  let now = 1800000000000, state = {}, repacks = 0;
  const sampled = [];
  const deps = {
    now: () => now, usage: () => ({ free: 800 * GiB, size: 1000 * GiB }),
    readState: () => state, writeState: (s) => { state = s; },
    appWorktrees: () => new Set(), liveSessions: () => new Set(), histories: () => [], worktrees: () => [],
    caches: () => [], scratch: () => [], deadSessions: () => [], clones: () => [], tell: async () => {},
    gitPacks: () => ({ status: 'repacked', bytes: 4096, device: ++repacks, message: 'repacked' }),
    freeOnDevice: (device) => { sampled.push(device); return 250 * GiB; },
  };
  await Disk.pass({ force: true }, deps);
  const first = state.pendingGitPackVolume;
  now += 60000;
  const deferred = await Disk.pass({ force: true }, deps);
  assert.deepEqual(state.pendingGitPackVolume, first);
  assert.equal(deferred.reclaimedBytes, 0);
  assert.equal(repacks, 1);
  now += 4 * 60000;
  await Disk.pass({ force: true }, deps);
  assert.deepEqual(sampled, [1]);
  assert.equal(state.pendingGitPackVolume.device, 2);
  now += 5 * 60000;
  await Disk.pass({}, deps);
  assert.deepEqual(sampled, [1, 2]);
});

test('a bare mirror previews without writes, and safe mode and existing locks leave all packs alone', async () => {
  const f = fixture({ bare: true }), before = f.files();
  assert.equal((await f.run({ dry_run: true })).reclaimedBytes, 0);
  assert.match(f.lines.join(' '), /would repack/);
  assert.deepEqual(f.files(), before);
  assert.deepEqual(fs.readdirSync(f.state), []);
  assert.equal(f.rows.length, 0);
  await f.run({ t: { safeMode: true } });
  fs.mkdirSync(path.join(f.state, 'git-packs.lock'));
  assert.equal((await f.run()).reclaimedBytes, 0);
  assert.match(JSON.stringify(f.rows.at(-1)), /lock/);
  assert.deepEqual(f.files(), before);
});

test('a closed preboot fetch marker is told from a live and a personal one, and while either is there nothing is deleted', async () => {
  const f = fixture();
  const stale = `${f.promised[0]}.keep`, live = `${f.promised[1]}.keep`, personal = `${f.promised[2]}.keep`;
  const tmp = path.join(f.packs, 'tmp_pack_ABC123');
  fs.writeFileSync(stale, 'fetch-pack 111 on fixture\n');
  fs.writeFileSync(personal, 'keep this\n');
  fs.writeFileSync(tmp, 'unknown');
  const boot = fs.statSync(stale).ctimeMs + 1;
  fs.writeFileSync(live, 'fetch-pack 222 on fixture\n');
  fs.utimesSync(live, new Date(boot + 1000), new Date(boot + 1000));
  const files = f.files();
  await f.run({}, { boot });
  assert.match(JSON.stringify(f.rows[0]), /1 preboot.*1 active.*1 personal.*1 temporary/);
  assert.deepEqual(f.files(), files);
  assert.equal(fs.readFileSync(personal, 'utf8'), 'keep this\n');
  assert.equal(fs.readFileSync(tmp, 'utf8'), 'unknown');
});

test('an uncertain open-file result, low space, alternates, protected paths and unsupported indexes preserve originals', async () => {
  const f = fixture(), before = f.files();
  for (const overrides of [{ openFresh: () => true }, { openFresh: () => null }, { available: () => 0 }, { protectedBy: () => true }]) {
    const r = await f.run({}, overrides);
    assert.equal(r.reclaimedBytes, 0);
    assert.deepEqual(f.files(), before);
  }
  const alternate = path.join(f.common, 'objects/info/alternates');
  fs.writeFileSync(alternate, 'unavailable\n');
  await f.run();
  assert.match(JSON.stringify(f.rows.at(-1)), /alternate/);
  fs.renameSync(alternate, path.join(f.packs, 'multi-pack-index'));
  await f.run();
  assert.match(JSON.stringify(f.rows.at(-1)), /multi-pack-index/);
  assert.deepEqual(f.files(), ['multi-pack-index', ...before]);
});

test('a real overlapping Git repack sees the replacement kept; uncertainty during handoff gets no credit', async () => {
  const f = fixture(), ids = f.ids();
  let survivor;
  const r = await f.run({}, { openFresh: () => {
    const pin = f.files().find((n) => n.endsWith('.keep'));
    if (pin && !survivor) {
      f.git(['repack', '-ad', '--keep-unreachable', '--threads=1', '-q']);
      survivor = pin.replace(/\.keep$/, '.pack');
    }
    return false;
  } });
  assert.ok(f.files().includes(survivor));
  assert.equal(r.reclaimedBytes, 0);
  assert.match(f.lines.join(' '), /interrupted/);
  assert.deepEqual(f.ids(), ids);
  assert.ok(f.files().some((n) => n.endsWith('.keep')));
  assert.equal((await f.run()).reclaimedBytes, 0);
  assert.match(f.lines.at(-2), /recovery/);
});

test('an interruption after moving an index preserves every original and leaves the replacement pinned', async (t) => {
  const f = fixture(), ids = f.ids(), originals = f.files();
  const rename = fs.renameSync;
  let interrupted = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (path.dirname(from) === f.packs) { interrupted = true; throw new Error('interrupted'); }
  });
  const r = await f.run();
  assert.ok(interrupted);
  assert.equal(r.reclaimedBytes, 0);
  assert.deepEqual(f.ids(), ids);
  const old = path.join(f.common, 'objects/housesitter-packs/old');
  assert.ok(originals.every((n) => f.files().includes(n) || fs.existsSync(path.join(old, n))));
  assert.ok(f.files().some((n) => n.endsWith('.keep')));
});

test('an appearing personal keep file stops the handoff without touching its pack', async () => {
  const f = fixture(), files = f.files();
  const keep = `${f.promised[0]}.keep`;
  let checks = 0;
  const r = await f.run({}, { openFresh: () => {
    if (++checks === 2) fs.writeFileSync(keep, 'personal');
    return false;
  } });
  assert.equal(r.reclaimedBytes, 0);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'personal');
  assert.deepEqual(f.files(), [...files, path.basename(keep)].sort());
});

test('redirecting the pack directory during the open check does not grant permission to its target', async () => {
  const f = fixture(), original = path.join(f.common, 'objects/previous'), files = f.files();
  const result = await f.run({}, { openFresh: () => {
    fs.renameSync(f.packs, original);
    fs.symlinkSync(original, f.packs);
    return false;
  } });
  assert.equal(result.reclaimedBytes, 0);
  assert.match(result.gitPacks.message, /path changed/);
  assert.ok(fs.lstatSync(f.packs).isSymbolicLink());
  assert.deepEqual(f.files(), files);
});

test('a 25-minute repack may finish, but starting late or running into the verification reserve keeps originals', async () => {
  const f = fixture(), initial = f.files();
  const start = Date.now(), min = 60000;
  const elapsed = (minutes) => () => start + (fs.existsSync(path.join(f.common, 'objects/housesitter-packs/new.pack')) ? minutes * min : 0);
  assert.equal((await f.run({}, { clock: () => start + 22 * min })).reclaimedBytes, 0);
  assert.equal((await f.run({}, { clock: elapsed(52) })).reclaimedBytes, 0);
  assert.deepEqual(f.files(), initial);
  assert.ok((await f.run({}, { clock: elapsed(25) })).reclaimedBytes > 0);
});

test('time already spent before disk retention consumes the guard budget too', async () => {
  const progress = {}, now = Date.now();
  const stop = Disk.hangGuard({ progress, now: () => now - 56 * 60000, setTimer: () => null, clearTimer: () => {} });
  const r = await Disk.pass({ progress }, {
    now: () => now, readState: () => ({}), writeState: () => {}, usage: () => ({ free: 800 * GiB, size: 1000 * GiB }),
    gitPacks: () => assert.fail('cannot start with less than five minutes left on the guard'),
  });
  stop();
  assert.equal(r.reclaimedBytes, 0);
});

test('a forced pass reports net allocation once and respects the global and Git maintenance locks', async () => {
  const f = fixture({ bare: true }), before = f.bytes();
  const other = path.join(f.common, 'objects/maintenance.lock');
  fs.writeFileSync(other, 'another writer');
  assert.equal((await f.run()).reclaimedBytes, 0);
  assert.equal(fs.readFileSync(other, 'utf8'), 'another writer');
  fs.renameSync(other, path.join(f.state, 'previous'));
  const result = await f.run({ force: true });
  assert.equal(result.action, 'pruned');
  assert.equal(result.reclaimedBytes, before - f.bytes());
  assert.ok(result.reclaimedBytes > 0);
  assert.equal(f.rows.at(-1).gitPacks.bytes, result.reclaimedBytes);
});

test('a changed replacement pin is never removed or credited', async () => {
  const f = fixture(), before = f.ids();
  let personal;
  const result = await f.run({}, { openFresh: () => {
    const name = f.files().find((n) => n.endsWith('.keep'));
    if (name && !personal) {
      personal = path.join(f.packs, name);
      fs.renameSync(personal, path.join(f.state, 'prior-pin'));
      fs.writeFileSync(personal, 'new owner');
    }
    return false;
  } });
  assert.equal(fs.readFileSync(personal, 'utf8'), 'new owner');
  assert.equal(result.gitPacks.status, 'failed');
  assert.equal(result.reclaimedBytes, 0);
  assert.deepEqual(f.ids(), before);
});

test('an invalid index cannot hide its unique objects from the comparison', async () => {
  const f = fixture(), files = f.files();
  const idx = `${f.promised[0]}.idx`;
  fs.chmodSync(idx, 0o600);
  fs.writeFileSync(idx, 'invalid');
  const result = await f.run();
  assert.equal(result.reclaimedBytes, 0);
  assert.deepEqual(f.files(), files);
});

test('a change to the loose object set while preparing the replacement aborts retirement', async () => {
  const f = fixture(), before = f.files();
  let scans = 0, extra;
  const result = await f.run({}, { available: () => {
    if (++scans === 2) extra = f.git(['hash-object', '-w', '--stdin'], 'arrived during repack');
    return 800 * GiB;
  } });
  assert.ok(f.ids().includes(extra));
  assert.match(result.gitPacks.message, /IDs changed/);
  assert.equal(result.reclaimedBytes, 0);
  assert.deepEqual(f.files(), before);
});

test('an absent subtree that exists on the offline remote stops maintenance before pack-objects', async (t) => {
  const f = fixture(), remote = path.join(f.root, 'remote.git');
  f.git(['init', '--bare', '--template=', '-q', remote]);
  const blob = f.git(['--git-dir', remote, 'hash-object', '-w', '--stdin'], 'remote only');
  const missing = f.git(['--git-dir', remote, 'mktree'], `100644 blob ${blob}\tfile\n`);
  const tree = f.git(['mktree', '--missing'], `040000 tree ${missing}\tsubdir\n`);
  f.git(['update-ref', 'refs/heads/gap', f.git(['commit-tree', tree], 'incomplete')]);
  f.git(['config', 'remote.origin.url', remote]);
  assert.equal(f.git(['--git-dir', remote, 'cat-file', '-t', missing]), 'tree');
  const commands = traceGit(t, f.root), before = f.files(), ids = f.ids();
  assert.ok(!ids.includes(missing));
  const r = await f.run();
  assert.match(r.gitPacks.message, /missing tree|tree or commit/);
  assert.equal(r.reclaimedBytes, 0);
  assert.ok(!commands().includes('fetch') && !commands().includes('pack-objects'));
  assert.deepEqual(f.files(), before);
  assert.deepEqual(f.ids(), ids);
});

test('a missing parent of a local, non-promisor commit stops the pack child without a fetch', async (t) => {
  const f = fixture(), files = f.files();
  const missing = f.git(['hash-object', '--stdin'], 'unavailable parent');
  const who = 'Fixture <fixture@example.invalid> 1700000000 +0000';
  const commit = f.git(['hash-object', '-t', 'commit', '-w', '--stdin'], `tree ${f.git(['mktree'], '')}\nparent ${missing}\nauthor ${who}\ncommitter ${who}\n\nlocal\n`);
  f.git(['update-ref', 'refs/heads/local', commit]);
  const commands = traceGit(t, f.root);
  const r = await f.run();
  assert.ok(commands().includes('rev-list'));
  assert.ok(!commands().includes('fetch') && !commands().includes('pack-objects'));
  assert.equal(r.reclaimedBytes, 0);
  assert.match(r.gitPacks.message, /tree or commit|rev-list/);
  assert.deepEqual(f.files(), files);
});

test('final review: a shallow boundary hiding a missing parent blocks both preview and repacking', async () => {
  const f = fixture(), before = f.files();
  const parent = f.git(['hash-object', '--stdin'], 'absent parent');
  const who = 'Fixture <fixture@example.invalid> 1700000000 +0000';
  const tip = f.git(['hash-object', '-t', 'commit', '-w', '--stdin'], `tree ${f.git(['mktree'], '')}\nparent ${parent}\nauthor ${who}\ncommitter ${who}\n\nshallow\n`);
  f.git(['update-ref', 'refs/heads/local', tip]);
  fs.writeFileSync(path.join(f.common, 'shallow'), `${tip}\n`);
  assert.equal(f.git(['rev-list', '--parents', tip]), tip, 'Git hides the missing parent at the boundary');
  const preview = await f.run({ dry_run: true });
  const result = await f.run();
  assert.equal(result.reclaimedBytes, 0);
  assert.match(result.gitPacks.message, /shallow/);
  assert.match(preview.gitPacks.message, /shallow/);
  assert.deepEqual(f.files(), before);
});

test('a replaced input during packing retains staging evidence and prevents an automatic retry', async (t) => {
  const f = fixture(), old = `${f.promised[0]}.pack`, original = fs.statSync(old);
  const write = fs.writeSync;
  let replaced = false;
  t.mock.method(fs, 'writeSync', (fd, data, ...rest) => {
    if (!replaced && Buffer.isBuffer(data) && data.subarray(0, 4).toString() === 'PACK') {
      replaced = true;
      fs.renameSync(old, path.join(f.state, 'previous-pack'));
      fs.writeFileSync(old, 'another owner');
      throw new Error('failed with a changed input');
    }
    return write(fd, data, ...rest);
  });
  const r = await f.run();
  assert.equal(r.reclaimedBytes, 0);
  assert.ok(replaced);
  assert.equal(fs.readFileSync(old, 'utf8'), 'another owner');
  assert.equal(fs.statSync(path.join(f.state, 'previous-pack')).ino, original.ino);
  assert.ok(fs.existsSync(path.join(f.common, 'objects/housesitter-packs/all')));
  assert.match((await f.run()).gitPacks.message, /recovery/);
  assert.ok(!fs.existsSync(path.join(f.common, 'objects/maintenance.lock')));
});

test('review: a direct writer moving an input during failure cleanup cannot turn a scratch unlink into a last-link deletion', async (t) => {
  const f = fixture(), original = `${f.promised[0]}.pack`, initial = fs.statSync(original);
  const write = fs.writeSync, unlink = fs.unlinkSync;
  const work = path.join(f.common, 'objects/housesitter-packs');
  let failed = false, moved = false, exposed = false;
  t.mock.method(fs, 'writeSync', (fd, data, ...rest) => {
    if (Buffer.isBuffer(data) && data.subarray(0, 4).toString() === 'PACK') {
      failed = true;
      throw new Error('stop at pack output');
    }
    return write(fd, data, ...rest);
  });
  t.mock.method(fs, 'unlinkSync', (p) => {
    if (failed && !moved && p.startsWith(`${work}/`)) {
      moved = true;
      exposed = fs.statSync(original).nlink !== 1;
      fs.renameSync(original, path.join(f.state, 'writer'));
    }
    unlink(p);
  });
  const result = await f.run();
  assert.ok(moved);
  assert.equal(exposed, false, 'no staging link may share the input inode');
  assert.equal(fs.statSync(path.join(f.state, 'writer')).ino, initial.ino);
  assert.equal(result.reclaimedBytes, 0);
  assert.ok(fs.existsSync(path.join(work, 'all')), 'uncertain recovery retains the inventory');
});

for (const type of ['tree', 'commit']) test(`review: an unreferenced ${type} with a missing dependency stops before packing`, async (t) => {
  const f = fixture(), missing = f.git(['hash-object', '--stdin'], 'missing');
  const who = 'Fixture <fixture@example.invalid> 1700000000 +0000';
  if (type === 'tree') f.git(['mktree', '--missing'], `040000 tree ${missing}\tgap\n`);
  else f.git(['hash-object', '-t', 'commit', '-w', '--stdin'], `tree ${f.git(['mktree'], '')}\nparent ${missing}\nauthor ${who}\ncommitter ${who}\n\ndangling\n`);
  const commands = traceGit(t, f.root), files = f.files();
  const r = await f.run();
  assert.ok(!commands().includes('pack-objects') && !commands().includes('fetch'));
  assert.equal(r.reclaimedBytes, 0);
  assert.deepEqual(f.files(), files);
  assert.match(r.gitPacks.message, /tree or commit|rev-list/);
});

test('review: unrelated object-store shrinkage cannot inflate the replacement credit', async (t) => {
  const f = fixture(), unrelated = path.join(f.common, 'objects/info/other');
  fs.writeFileSync(unrelated, Buffer.alloc(32768, 7));
  const otherBytes = fs.statSync(unrelated).blocks * 512;
  const before = f.bytes();
  let checks = 0;
  const r = await f.run({}, { openFresh: () => {
    if (++checks === 2) fs.renameSync(unrelated, path.join(f.state, 'other'));
    return false;
  } });
  assert.ok(r.reclaimedBytes > 0);
  assert.equal(r.gitPacks.before - r.gitPacks.after, before - f.bytes());
  assert.equal(r.gitPacks.delta, before - f.bytes());
  assert.equal(r.reclaimedBytes, before - f.bytes() - otherBytes);
  assert.equal(r.gitPacks.replacementBytes, r.reclaimedBytes);
  t.diagnostic(`raw object-store drop ${r.gitPacks.delta}, unrelated ${otherBytes}, credited ${r.reclaimedBytes}`);
});

test('review: time exhausted inside the final open check cannot publish even a pin', async () => {
  const f = fixture(), before = f.files(), start = Date.now();
  let checks = 0, now = start;
  const r = await f.run({}, { clock: () => now, openFresh: () => {
    if (++checks === 2) now += 51 * 60000;
    return false;
  } });
  assert.equal(r.reclaimedBytes, 0);
  assert.deepEqual(f.files(), before);
  assert.ok(!fs.existsSync(path.join(f.common, 'objects/housesitter-packs')));
});

test('review: discovery and failed cleanup stop at their own deadlines', async (t) => {
  const f = fixture(), list = fs.readdirSync;
  let reads = 0, now = Date.now();
  t.mock.method(fs, 'readdirSync', (p, ...rest) => {
    if (p.startsWith(f.root)) { reads++; now += 25 * 60000; }
    return list(p, ...rest);
  });
  const r = await f.run({}, { clock: () => now });
  assert.equal(r.reclaimedBytes, 0);
  assert.ok(reads <= 1, `discovery continued after its deadline: ${reads} reads`);
  t.mock.restoreAll();
  const write = fs.writeSync;
  now = Date.now();
  t.mock.method(fs, 'writeSync', (fd, data, ...rest) => {
    if (Buffer.isBuffer(data) && data.subarray(0, 4).toString() === 'PACK') {
      now += 56 * 60000;
      throw new Error('no cleanup time left');
    }
    return write(fd, data, ...rest);
  });
  const failed = await f.run({}, { clock: () => now });
  assert.equal(failed.reclaimedBytes, 0);
  assert.ok(fs.existsSync(path.join(f.common, 'objects/housesitter-packs/all')));
});

test('review: a failed first repository cannot starve the next eligible one', async () => {
  const first = fixture(), second = fixture(), a = first.bytes(), b = second.bytes();
  const options = { repoRoots: [first.root, second.root], available: (p) => p.startsWith(first.root + '/') ? 0 : 800 * GiB };
  await first.run({}, options);
  if (second.bytes() === b) await first.run({}, options);
  assert.equal(first.bytes(), a);
  assert.ok(second.bytes() < b);
});

test('final review: a preboot open check using the entire budget gives the next repository the next pass', async () => {
  const first = fixture({ bare: true }), second = fixture({ bare: true });
  const keep = `${first.promised[0]}.keep`;
  fs.writeFileSync(keep, 'fetch-pack 123 on fixture\n');
  const before = second.bytes();
  let now = Date.now(), probes = 0;
  const overrides = {
    repoRoots: [first.root, second.root], clock: () => now, boot: fs.statSync(keep).ctimeMs + 1000,
    openFresh: (p) => { if (p === keep) { probes++; now += 21 * 60000; } return false; },
  };
  await first.run({}, overrides);
  assert.equal(second.bytes(), before);
  now = Date.now();
  const result = await first.run({}, overrides);
  assert.equal(probes, 1);
  assert.ok(second.bytes() < before && result.reclaimedBytes > 0);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'fetch-pack 123 on fixture\n');
});

test('an unfinished download from before the restart goes with the repack, and a recent or uncertain one stops it', async () => {
  const f = fixture(), tmp = path.join(f.packs, 'tmp_pack_a1B2c3');
  fs.writeFileSync(tmp, 'unknown owner');
  const old = fs.statSync(tmp), before = f.bytes();
  assert.equal((await f.run()).reclaimedBytes, 0, 'a recent temporary file may still be in use');
  assert.equal((await f.run({}, { boot: old.ctimeMs + 1000, openFresh: () => null })).reclaimedBytes, 0, 'an uncertain open check blocks retirement');
  const r = await f.run({}, { boot: old.ctimeMs + 1000 });
  assert.ok(r.reclaimedBytes > 0);
  assert.equal(r.reclaimedBytes, before - f.bytes());
  assert.ok(!fs.existsSync(tmp));
  assert.match(r.gitPacks.message, /removed 1 unfinished download from before the restart/);
});

test('a download opened again during the repack is left alone', async () => {
  const f = fixture(), tmp = path.join(f.packs, 'tmp_pack_a1B2c3');
  fs.writeFileSync(tmp, 'unknown owner');
  let asked = 0;
  const r = await f.run({}, { boot: fs.statSync(tmp).ctimeMs + 1000, openFresh: (p) => p === tmp && ++asked > 1 });
  assert.equal(asked, 2);
  assert.ok(r.reclaimedBytes > 0);
  assert.equal(fs.readFileSync(tmp, 'utf8'), 'unknown owner');
});

test('trouble while removing an unfinished download does not lose the result of the repack', async () => {
  const f = fixture(), tmp = path.join(f.packs, 'tmp_pack_a1B2c3');
  fs.writeFileSync(tmp, 'unknown owner');
  let asked = 0;
  const r = await f.run({}, { boot: fs.statSync(tmp).ctimeMs + 1000, openFresh: (p) => { if (p === tmp && ++asked > 1) throw new Error('cannot tell'); return false; } });
  assert.equal(asked, 2);
  assert.equal(r.gitPacks.status, 'repacked');
  assert.ok(r.reclaimedBytes > 0 && fs.existsSync(tmp));
});

test('markers left by fetches killed before the restart no longer stop the repack, and no object is lost (#1531)', async () => {
  const f = fixture(), ids = f.ids(), before = f.bytes();
  const markers = f.promised.slice(0, 3).map((b) => `${b}.keep`);
  // Git itself writes the text, so a change of its wording fails here.
  const source = path.join(f.root, 'source'), into = path.join(f.root, 'into');
  for (const args of [['init', '-q', source], ['-C', source, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'one'], ['init', '-q', into], ['-C', into, 'fetch-pack', '-q', '-k', '-k', source, 'HEAD']]) execFileSync('/usr/bin/git', args, { env: { ...env, GIT_ALLOW_PROTOCOL: 'file' }, stdio: ['ignore', 'ignore', 'pipe'], timeout: 5000 });
  const packs = path.join(into, '.git/objects/pack');
  const text = fs.readFileSync(path.join(packs, fs.readdirSync(packs).find((n) => n.endsWith('.keep'))), 'utf8');
  const hostname = /^fetch-pack \d+ on (\S+)\n$/.exec(text)[1];
  for (const m of markers) fs.writeFileSync(m, text);
  const boot = Math.max(...markers.map((m) => fs.statSync(m).ctimeMs)) + 1;
  assert.equal((await f.run({}, { hostname, boot: boot - 60000 })).reclaimedBytes, 0, 'written since the restart: its fetch may still be running');
  const r = await f.run({}, { hostname, boot });
  assert.ok(r.reclaimedBytes > 0 && f.bytes() < before, f.lines.join('; '));
  assert.deepEqual(f.ids(), ids);
  assert.ok(!f.files().some((n) => n.endsWith('.keep')), f.files().join());
  for (const idx of f.files().filter((n) => n.endsWith('.idx'))) f.git(['verify-pack', path.join(f.packs, idx)]);
});

test('a failed pack write releases only its own scratch and locks, so the next due pass can finish', async (t) => {
  const f = fixture(), files = f.files(), ids = f.ids();
  const write = fs.writeSync;
  let failed = false;
  t.mock.method(fs, 'writeSync', (fd, data, ...rest) => {
    if (!failed && Buffer.isBuffer(data) && data.subarray(0, 4).toString() === 'PACK') {
      failed = true;
      write(fd, data.subarray(0, 4));
      throw new Error('pack write interrupted');
    }
    return write(fd, data, ...rest);
  });
  const r = await f.run();
  assert.ok(failed);
  assert.equal(r.gitPacks.status, 'failed');
  assert.equal(r.reclaimedBytes, 0);
  assert.deepEqual(f.files(), files);
  assert.deepEqual(f.ids(), ids);
  assert.ok(files.every((n) => fs.statSync(path.join(f.packs, n)).nlink === 1));
  assert.deepEqual(fs.readdirSync(f.state), []);
  for (const name of ['maintenance.lock', 'housesitter-packs']) assert.ok(!fs.existsSync(path.join(f.common, 'objects', name)));
  assert.ok((await f.run()).reclaimedBytes > 0);
});
