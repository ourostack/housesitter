// housesitter restart-copilot --disk-prune: below 80% nothing happens; above it only safe classes are pruned, and a
// worktree that a session uses, a process has open, or that changed in the last day is never removed, whatever its name.
import './setup.mjs';
import { sandbox } from './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess, { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { sessionIndex } from '../src/session-index.mjs';
import { whyKeepTip } from '../src/worktree-hygiene.mjs';
import { diskPruneSettings, gitActivity, isOffLimits, realDiskDeps, realOpenAmong, realOpenFresh, realOpenSnapshot, standaloneCargoTargetsIn, tandemCacheTempsIn, CACHES, DP, LSOF, USER_TEMP_SKIP, floorOf, marginOf, mayThinSession, pass, whyKeep, whyKeepCache, whyKeepSession } from '../src/disk-prune.mjs';

const DAY = 24 * 3600000, GIB = 1073741824;
const NOW = Date.parse('2026-11-16T12:00:00Z');

function fake(over = {}) {
  const log = { removed: [], rescued: [], gz: [], cache: [], told: [], state: {} };
  let free = (over.freeGib ?? 60) * GIB;
  const pct = 93;
  const d = {
    now: () => NOW,
    usage: () => ({ pct, free, }),
    caches: () => over.caches || [],
    remove: (p) => { log.cache.push(p); free += 10 * GIB; },
    appWorktrees: () => new Set(over.used || []),
    liveSessions: () => new Set(over.live || []),
    worktrees: () => Object.keys(over.wts || {}),
    linked: (x) => over.wts[x].linked !== false,
    branchDone: (x) => (over.done || []).includes(x),
    sessionPin: (x) => (over.pins || {})[x] || null,
    sessionWaits: async (x) => (over.waits || {})[x] || null,
    archiveSessions: async (x) => { log.archived = [...(log.archived || []), x]; return over.archiveFail ? { ok: false, error: 'refused' } : { ok: true }; },
    open: (x) => (over.wts?.[x]?.open) || (over.landed?.[x]?.open) || (over.openFiles || []).includes(x),
    changedAt: (x) => NOW - (over.wts?.[x]?.ageMs ?? over.cloneAge?.[x] ?? 9 * DAY),
    git: (x) => ({ dirty: Boolean((over.wts?.[x] || over.gits?.[x] || {}).dirty), unpushed: Boolean((over.wts?.[x] || over.gits?.[x] || {}).unpushed) }),
    rescue: (x) => { log.rescued.push(x); return `/bundles/${x.split('/').pop()}`; },
    removalLog: (r) => { (log.removals ||= []).push(r); },
    removeWorktree: (x) => { log.removed.push(x); free += 20 * GIB; },
    landedWorktrees: () => Object.keys(over.landed || {}).map((dir) => ({ dir })),
    dirty: (x) => Boolean(over.landed?.[x]?.dirty),
    landedWhy: (x) => (over.landed?.[x] && 'why' in over.landed[x] ? over.landed[x].why : 'in origin/main'),
    removeLanded: (x) => { log.landed = [...(log.landed || []), x]; return true; },
    histories: () => over.hist || [],
    protectedBy: (x) => (over.protect || []).includes(x) ? 'launchd' : null,
    deadSessions: () => over.dead || [],
    quietFor: (dir) => (over.dead || []).find((x) => x.dir === dir)?.quietFor ?? over.quiet?.[dir] ?? Infinity,
    archivedScratch: (id) => (over.scratchOf || {})[id] || null,
    ghCacheOld: () => over.ghOld || [],
    size: (p) => over.sizes?.[p] ?? 2 * GIB,
    browserSpace: () => ({ device: 1, free }),
    clonesIn: (dirs) => over.clones?.[dirs[0]] || [],
    scratch: () => over.scratchList || [],
    leakedClones: () => over.leaked || [],
    clones: () => over.clonesList || [],
    clone: (x) => ({ unique: Boolean(over.uniq?.includes(x)) }),
    idleSessionFiles: () => over.idleFiles || [],
    regenIn: (f) => over.regen?.[f] || [],
    idleSessions: () => new Set(over.idle || []),
    thinnable: () => over.thin || [],
    thin: (x) => { log.thinned = (log.thinned || []); log.thinned.push(x); free += 10 * GIB; return true; },
    ledger: (r) => { log.ledger = (log.ledger || []); log.ledger.push(r); },
    breakdown: () => over.breakdown || null,
    sessionRows: async () => ({ archived: over.archived || [], filesArchived: new Set((over.archived || []).filter((id) => !(over.live || []).includes(id))), live: new Set(over.live || []), known: new Set([...(over.live || []), ...(over.archived || []), ...(over.listed || [])]), running: new Set(), auto: new Set() }),
    scratchHeld: () => null,
    openFresh: (p) => d.open(p),
    // Shepherd's compressHistory, as a fake: 5:1 on the history it is given, and a refusal for the ids in over.compressFails.
    compress: async (id, { dryRun }) => {
      if (over.compressFails?.includes(id)) return { id, ok: false, before: null, after: null, why: 'refused' };
      const before = (over.hist || []).find((x) => x.id === id)?.size ?? 0, after = Math.round(before / 5);
      if (!dryRun) { log.gz.push(id); free += before - after; }
      return { id, ok: true, before, after: dryRun ? null : after, why: null };
    },
    tell: async (m) => { log.told.push(m); },
    readState: () => log.state,
    writeState: (o) => { log.state = o; },
  };
  return { d, log };
}

test('whyKeep: used by a session, open in a process, changed in a day, or not a linked worktree: always kept', () => {
  const ok = { dir: '/w/a', linked: true, usedByApp: false, open: false, changedAt: NOW - 2 * DAY };
  assert.equal(whyKeep(ok, NOW), null);
  assert.match(whyKeep({ ...ok, usedByApp: true }, NOW), /session/);
  assert.match(whyKeep({ ...ok, open: true }, NOW), /process/);
  assert.match(whyKeep({ ...ok, changedAt: NOW - DAY / 2 }, NOW), /24 hours/);
  assert.match(whyKeep({ ...ok, linked: false }, NOW), /main checkout/);
});

test('a worktree in use or changed in the last day is never removed, whatever its name', async () => {
  const wts = {
    '/w/ouro-ui/drain-1718': { ageMs: 70 * 60000, dirty: true }, // a live drain lane, changed an hour ago
    '/w/ouro-ui/drain-old': { ageMs: 3 * DAY, open: true }, // a process has it open
    '/w/ouro-ui/copilot-prewarm-x': { ageMs: 3 * DAY }, // in the app's database
    '/w/ouro-ui/drain-core': { ageMs: 3 * DAY, linked: false }, // a main checkout
    '/w/ouro-ui/finished': { ageMs: 3 * DAY },
  };
  const { d, log } = fake({ wts, used: ['/w/ouro-ui/copilot-prewarm-x'] });
  const r = await pass({}, d);
  assert.deepEqual(log.removed, ['/w/ouro-ui/finished'], 'only the idle, unused, quiet worktree goes');
  assert.equal(r.action, 'pruned');
});

test('unsaved work is saved to a bundle before its worktree is removed', async () => {
  const { d, log } = fake({ wts: { '/w/r/dirty': { ageMs: 2 * DAY, dirty: true }, '/w/r/clean': { ageMs: 2 * DAY } } });
  await pass({}, d);
  assert.deepEqual(log.rescued, ['/w/r/dirty']);
  assert.deepEqual(log.removed, ['/w/r/dirty', '/w/r/clean']);
  assert.match(log.told[0], /Unsaved work from 1 worktree\(s\) was saved under ~\/AgentBundles\/disk-rescue/);
});

// Linked worktrees keep their index, HEAD and reflog under the clone's .git/worktrees; age them with the files.
const ageGitData = (clone, when) => {
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const f = path.join(p, e.name);
      if (e.isDirectory()) walk(f);
      else if (f.endsWith('/logs/HEAD')) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/> \d+ (?=[+-]\d{4})/g, `> ${Math.floor(when.getTime() / 1000)} `));
      fs.utimesSync(f, when, when);
    }
  };
  walk(path.join(clone, '.git', 'worktrees'));
};

test('every worktree removal is logged with its bundle, and a landed one with how it landed', async () => {
  const { d, log } = fake({ wts: { '/w/r/dirty': { ageMs: 2 * DAY, dirty: true } } });
  await pass({}, d);
  assert.deepEqual(log.removals.map((r) => [r.dir, r.kind, r.bundle]), [['/w/r/dirty', 'unused worktree', '/bundles/dirty']]);
  const l = fake({ landed: { '/w/r/done': {} } });
  await pass({}, l.d);
  assert.deepEqual(l.log.removals.map((r) => [r.dir, r.kind, r.why]), [['/w/r/done', 'landed worktree', 'in origin/main']]);
});

function quietWorktree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-'));
  const main = path.join(root, 'main'), wt = path.join(root, 'w');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Test User', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  git(root, 'init', '-q', '-b', 'main', main);
  fs.writeFileSync(path.join(main, 'a'), 'a');
  git(main, 'add', 'a'); git(main, 'commit', '-qm', 'init');
  git(main, 'worktree', 'add', '-q', '-b', 'w', wt);
  const gd = git(wt, 'rev-parse', '--absolute-git-dir'), log = path.join(gd, 'logs/HEAD');
  const old = new Date(Date.now() - 3 * DAY);
  ageGitData(main, old);
  for (const f of [wt, path.join(wt, '.git'), path.join(wt, 'a')]) fs.utimesSync(f, old, old);
  const d = realDiskDeps({ home: root });
  return { root, wt, git, gd, log, old, quiet: () => d.quietSince(wt, 2 * 3600000) };
}

test('gitActivity: rewriting an unchanged reflog leaves a linked worktree quiet; index, HEAD and file changes still count', () => {
  const { root, wt, gd, log, old, quiet } = quietWorktree();
  assert.equal(gitActivity(root), 0);
  assert.equal(quiet(), true);
  fs.writeFileSync(log, fs.readFileSync(log));
  assert.equal(quiet(), true, 'a maintenance rewrite added no entry');
  for (const f of [path.join(gd, 'index'), path.join(gd, 'HEAD'), path.join(wt, 'a')]) {
    const now = new Date();
    fs.utimesSync(f, now, now);
    assert.equal(quiet(), false, f);
    fs.utimesSync(f, old, old);
  }
});

test('gitActivity: a new reflog entry protects a linked worktree even with old file times', () => {
  const { wt, git, gd, log, old, quiet } = quietWorktree();
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'timestamp in message: > 1234567890 +0000');
  for (const f of [path.join(gd, 'index'), path.join(gd, 'HEAD'), log]) fs.utimesSync(f, old, old);
  assert.equal(quiet(), false);
});

test('gitActivity: an empty or invalid final entry falls back to the reflog mtime, never an earlier entry', () => {
  const { wt, log, quiet } = quietWorktree();
  const entries = fs.readFileSync(log, 'utf8');
  for (const text of ['', `${entries}\n`, `${entries}bad > 1234567890 +0000\tmessage\n`, entries.trimEnd(), entries.replace(/> \d+ /g, '> invalid ')]) {
    fs.writeFileSync(log, text);
    assert.equal(gitActivity(wt), fs.statSync(log).mtimeMs);
    assert.equal(quiet(), false);
  }
});

test('gitActivity: an unreadable reflog keeps its modification time', { skip: process.getuid?.() === 0 }, () => {
  const { wt, log } = quietWorktree();
  const recent = new Date(Date.now() - 60000);
  fs.utimesSync(log, recent, recent);
  fs.chmodSync(log, 0);
  try { assert.equal(gitActivity(wt), fs.statSync(log).mtimeMs); } finally { fs.chmodSync(log, 0o600); }
});

test('keepUnsaved keeps a dirty or unpushed worktree and writes no bundle, while a clean one still goes', async () => {
  const wts = { '/w/r/dirty': { ageMs: 2 * DAY, dirty: true }, '/w/r/ahead': { ageMs: 2 * DAY, unpushed: true }, '/w/r/clean': { ageMs: 2 * DAY } };
  const { d, log } = fake({ wts });
  await pass({ t: { keepUnsaved: true } }, d);
  assert.deepEqual(log.rescued, []);
  assert.deepEqual(log.removed, ['/w/r/clean']);
});

test('a cache that refuses to go (ENOTEMPTY) is said and the pass carries on', async () => {
  const { d, log } = fake({ caches: ['/h/.npm/_cacache', '/h/.cache/gh'], wts: { '/w/r/clean': { ageMs: 2 * DAY } } });
  const lines = [];
  d.remove = (p) => { if (p.includes('_cacache')) throw new Error('ENOTEMPTY'); log.cache.push(p); };
  await pass({}, d, (l) => lines.push(l));
  assert.ok(lines.some((l) => /could not remove cache .*_cacache: ENOTEMPTY/.test(l)));
  assert.deepEqual(log.removed, ['/w/r/clean']);
});

test('above the floor nothing is touched; it stops at floor + margin; a dry run changes nothing', async () => {
  const wts = { '/w/r/a': { ageMs: 2 * DAY }, '/w/r/b': { ageMs: 2 * DAY }, '/w/r/c': { ageMs: 2 * DAY } };
  let f = fake({ freeGib: 600, wts }); assert.equal((await pass({}, f.d)).action, 'ok'); assert.equal(f.log.removed.length, 0);
  f = fake({ freeGib: 490, wts }); await pass({ t: { margin: 5 * GIB } }, f.d); assert.equal(f.log.removed.length, 1, 'it stops once free space is floor + margin');
  f = fake({ wts }); const r = await pass({ dry_run: true }, f.d); assert.equal(f.log.removed.length, 0); assert.equal(f.log.told.length, 0); assert.equal(r.reclaimed.worktrees.length, 3);
});

test('caches go first; histories of sessions the app lists, or changed in the last day, are never compressed', async () => {
  const hist = [
    { id: 'live-1', file: '/s/live-1/events.jsonl', size: 5 * GIB, mtime: NOW - 9 * DAY },
    { id: 'fresh-2', file: '/s/fresh-2/events.jsonl', size: 5 * GIB, mtime: NOW - 3600000 },
    { id: 'small-3', file: '/s/small-3/events.jsonl', size: 1000, mtime: NOW - 9 * DAY },
    { id: 'open-5', file: '/s/open-5/events.jsonl', size: 5 * GIB, mtime: NOW - 9 * DAY },
    { id: 'gone-4', file: '/s/gone-4/events.jsonl', size: 5 * GIB, mtime: NOW - 9 * DAY },
  ];
  const { d, log } = fake({ freeGib: 60, caches: ['/h/.npm/_cacache'], hist, live: ['live-1'], openFiles: ['/s/open-5/events.jsonl'] });
  await pass({}, d);
  assert.deepEqual(log.cache, ['/h/.npm/_cacache']);
  assert.deepEqual(log.gz, ['gone-4']);
});

test('an archived session\'s history is compressed on every pass, above the floor and without waiting a day', async () => {
  const hist = [{ id: 'arch-1', file: '/s/arch-1/events.jsonl', size: 4 * GIB, mtime: NOW - 60000 }];
  const { d, log } = fake({ freeGib: 600, hist, archived: ['arch-1'] });
  const r = await pass({}, d);
  assert.equal(r.action, 'ok');
  assert.deepEqual(log.gz, ['arch-1']);
  assert.equal(r.reclaimed.histories, 4 * GIB - Math.round(4 * GIB / 5));
});

test('a live session\'s history is never compressed, above the floor or below it', async () => {
  const hist = [{ id: 'live-2', file: '/s/live-2/events.jsonl', size: 4 * GIB, mtime: NOW - 9 * DAY }];
  for (const freeGib of [600, 60]) {
    const { d, log } = fake({ freeGib, hist, live: ['live-2'] });
    await pass({}, d);
    assert.deepEqual(log.gz, [], `free ${freeGib} GiB`);
  }
});

test('an unlisted session\'s history still waits a day and the floor', async () => {
  const hist = [{ id: 'gone-7', file: '/s/gone-7/events.jsonl', size: 4 * GIB, mtime: NOW - 3 * 3600000 }];
  let f = fake({ freeGib: 600, hist }); await pass({}, f.d); assert.deepEqual(f.log.gz, [], 'above the floor');
  f = fake({ freeGib: 60, hist }); await pass({}, f.d); assert.deepEqual(f.log.gz, [], 'quiet for less than a day');
  const old = [{ ...hist[0], mtime: NOW - 2 * DAY }];
  f = fake({ freeGib: 600, hist: old }); await pass({}, f.d); assert.deepEqual(f.log.gz, [], 'above the floor, even when quiet');
  f = fake({ freeGib: 60, hist: old }); await pass({}, f.d); assert.deepEqual(f.log.gz, ['gone-7']);
});

test('a dry run compresses nothing, archived or unlisted, and reports what it would', async () => {
  const hist = [
    { id: 'arch-1', file: '/s/arch-1/events.jsonl', size: 4 * GIB, mtime: NOW - 60000 },
    { id: 'gone-7', file: '/s/gone-7/events.jsonl', size: 4 * GIB, mtime: NOW - 9 * DAY },
  ];
  const { d, log } = fake({ freeGib: 60, hist, archived: ['arch-1'] });
  const r = await pass({ dry_run: true }, d);
  assert.deepEqual(log.gz, []);
  assert.equal(r.reclaimed.histories, 8 * GIB);
});

test('reclaimed bytes are before minus after; a history Shepherd refuses is not counted', async () => {
  const hist = [
    { id: 'arch-1', file: '/s/arch-1/events.jsonl', size: 4 * GIB, mtime: NOW },
    { id: 'arch-2', file: '/s/arch-2/events.jsonl', size: 2 * GIB, mtime: NOW },
  ];
  const { d, log } = fake({ freeGib: 600, hist, archived: ['arch-1', 'arch-2'], compressFails: ['arch-2'] });
  const r = await pass({}, d);
  assert.deepEqual(log.gz, ['arch-1']);
  assert.equal(r.reclaimed.histories, 4 * GIB - Math.round(4 * GIB / 5));
});

test('an archived session with no uncompressed history is not handed to Shepherd', async () => {
  const hist = [{ id: 'arch-1', file: '/s/arch-1/events.jsonl', size: 4 * GIB, mtime: NOW }];
  const { d } = fake({ freeGib: 600, hist, archived: ['arch-1', 'arch-gone', 'arch-gz'] });
  const asked = [], { compress } = d;
  d.historyToCompress = (id) => id === 'arch-1';
  d.compress = async (id, o) => { asked.push(id); return compress(id, o); };
  await pass({}, d);
  assert.deepEqual(asked, ['arch-1']);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-')), ss = path.join(home, '.copilot', 'session-state');
  for (const [id, files] of [['plain', ['events.jsonl']], ['done', ['events.jsonl.gz']], ['both', ['events.jsonl', 'events.jsonl.gz']], ['empty', []]]) {
    fs.mkdirSync(path.join(ss, id), { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(ss, id, f), 'x');
  }
  const real = realDiskDeps({ home });
  assert.deepEqual(['plain', 'done', 'both', 'empty', 'absent'].filter(real.historyToCompress), ['plain']);
});

test('what it reclaimed is said once; when nothing is safe it says so at most once a day', async () => {
  const { d, log } = fake({ wts: { '/w/r/a': { ageMs: 2 * DAY } } });
  await pass({}, d);
  assert.equal(log.told.length, 1);
  assert.match(log.told[0], /Free space was 60.0 GiB.*1 unused worktree/);
  const n = fake({ wts: {} });
  await pass({}, n.d); await pass({}, n.d);
  assert.equal(n.log.told.length, 1);
  assert.match(n.log.told[0], /nothing safe/);
});

test('a pass that reclaims a little but stays under the floor is said at most once a day', async () => {
  const f = fake({ wts: { '/w/r/a': { ageMs: 2 * DAY }, '/w/r/b': { ageMs: 2 * DAY } } });
  await pass({}, f.d);
  f.d.now = () => NOW + 2 * 3600000;
  await pass({ force: true }, f.d);
  assert.equal(f.log.told.length, 1);
  f.d.now = () => NOW + DAY + 2 * 3600000;
  await pass({ force: true }, f.d);
  assert.equal(f.log.told.length, 2);
});

// 2026-11-16: pruning Library/Caches/github-copilot-sdk deleted the Copilot app's own CLI, which it unpacks only at
// launch, so no session could start or reopen until the app restarted. Only caches that rebuild on demand are pruned.
test('the Copilot app\'s runtime is never pruned as a cache', () => {
  assert.ok(!CACHES.some((c) => /github-copilot|copilot-sdk/i.test(c)), CACHES.join(', '));
});

test('free space is recorded about hourly, and the biggest growers are named when it speaks', async () => {
  const bd = { at: NOW, top: [{ name: 'session 93a4d349', size: 40 * GIB, grew: 6 * GIB }, { name: 'code', size: 250 * GIB, grew: 0 }] };
  const f = fake({ freeGib: 700 });
  await pass({}, f.d); await pass({}, f.d);
  assert.equal(f.log.ledger.length, 1, 'a second pass in the same hour adds no row');
  const g = fake({ freeGib: 60, breakdown: bd, wts: { '/w/r/a': { ageMs: 2 * DAY } } });
  await pass({}, g.d);
  assert.match(g.log.told[0], /Biggest sources: session 93a4d349 40.0 GiB \(\+6.0 GiB since an earlier breakdown, time unknown\)/);
});

test('growth messages keep the previous breakdown time, even when the measurement is reused', async () => {
  for (const earlier of [NOW - 3 * DAY, NOW - 7 * 3600000, null]) {
    const bd = { top: [{ name: 'swap used', size: 60 * GIB, grew: 49 * GIB }] };
    const f = fake({ freeGib: 60, breakdown: bd });
    f.log.state = { lastFree: 70 * GIB, breakdown: { ...(earlier == null ? {} : { at: earlier }), roots: {} }, retentionAt: NOW };
    const rows = []; f.d.passLog = (row) => rows.push(row);
    await pass({}, f.d);
    const since = earlier == null ? null : new Date(earlier).toISOString().replace('.000Z', 'Z');
    const text = `swap used 60.0 GiB (+49.0 GiB since ${since ?? 'an earlier breakdown, time unknown'})`;
    assert.ok(f.log.told[0].includes(text), f.log.told[0]);
    assert.equal(rows[0].breakdown.since, since);
    assert.equal(f.log.state.breakdown.since, since);

    f.d.now = () => NOW + 3600000;
    f.d.breakdown = () => { throw new Error('the measurement should be reused'); };
    f.log.state.toldAt = 0;
    await pass({ force: true }, f.d);
    assert.ok(f.log.told[1].includes(text), f.log.told[1]);
  }
});

test('a pass that found nothing safe rests an hour before it scans again', async () => {
  const f = fake({ freeGib: 60 });
  assert.equal((await pass({}, f.d)).action, 'nothing-safe');
  assert.equal((await pass({}, f.d)).action, 'resting');
  assert.equal((await pass({ force: true }, f.d)).action, 'nothing-safe', '--now ignores the rest');
});

test('whyKeepSession: listed, open or touched in two days: kept', () => {
  assert.equal(whyKeepSession({ live: false, open: false, quietFor: Infinity }), null);
  assert.match(whyKeepSession({ live: true, open: false, quietFor: Infinity }), /lists/);
  assert.match(whyKeepSession({ live: false, open: true, quietFor: Infinity }), /open/);
  assert.match(whyKeepSession({ live: false, open: false, quietFor: 0 }), /2 days/);
});

test('an unlisted, quiet session loses only files/ and images/, after its clones with unsaved work are saved; a listed or recent one loses nothing', async () => {
  const dead = [
    { id: 'gone-1', dir: '/s/gone-1', heavy: ['/s/gone-1/files', '/s/gone-1/images'] },
    { id: 'live-2', dir: '/s/live-2', heavy: ['/s/live-2/files'] },
    { id: 'recent-3', dir: '/s/recent-3', heavy: ['/s/recent-3/files'], quietFor: 0 },
  ];
  const f = fake({ dead, live: ['live-2'], clones: { '/s/gone-1/files': ['/s/gone-1/files/clone-a', '/s/gone-1/files/clone-b'] }, gits: { '/s/gone-1/files/clone-a': { dirty: true } } });
  await pass({}, f.d);
  assert.deepEqual(f.log.cache, ['/s/gone-1/files', '/s/gone-1/images']);
  assert.deepEqual(f.log.rescued, ['/s/gone-1/files/clone-a']);
});

// 2026-11-16: a worktree that launchd (or Housesitter itself) runs from must never go, however old and clean.
test('a worktree launchd runs from is never removed', async () => {
  const f = fake({ wts: { '/c/housesitter-wt/x': { ageMs: 9 * DAY }, '/c/other/y': { ageMs: 9 * DAY } }, protect: ['/c/housesitter-wt/x'] });
  await pass({}, f.d);
  assert.deepEqual(f.log.removed, ['/c/other/y']);
  assert.match(whyKeep({ dir: '/x', linked: true, protectedBy: '/c/hs', usedByApp: false, open: false, changedAt: 0 }, NOW), /launchd/);
});

test('an idle session\'s worktree is thinned; a busy one is left whole', async () => {
  const f = fake({ thin: [{ dir: '/w/a', session: 's-idle' }, { dir: '/w/b', session: 's-busy' }, { dir: '/w/c', session: 's-gone' }], idle: ['s-idle'] });
  const r = await pass({}, f.d);
  assert.deepEqual(f.log.thinned, ['/w/a']);
  assert.equal(r.action, 'pruned');
  assert.match(f.log.told[0], /1 idle worktree\(s\) made sparse/);
  const g = fake({ thin: [{ dir: '/w/a', session: 's-idle' }], idle: ['s-idle'] });
  await pass({ dry_run: true }, g.d); assert.equal(g.log.thinned, undefined, 'a dry run thins nothing');
});

test('thin uses the repository\'s own script: clean media leaves the tree, modified and untracked files stay', async () => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thin-'));
  const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' });
  const main = path.join(root, 'main'); fs.mkdirSync(main); g(main, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(main, '.github/scripts'), { recursive: true });
  fs.writeFileSync(path.join(main, '.github/scripts/lean-worktree.sh'), "#!/usr/bin/env bash\nset -euo pipefail\ncd \"${COPILOT_WORKSPACE_PATH:-.}\"\ngit sparse-checkout set --no-cone '/*' '!*.png'\n");
  for (const f of ['clean.png', 'edited.png', 'doc.md']) fs.writeFileSync(path.join(main, f), 'x');
  g(main, 'add', '-A'); g(main, 'commit', '-qm', 'one');
  const wt = path.join(root, 'wt'); g(main, 'worktree', 'add', '-q', '-b', 'b', wt);
  fs.writeFileSync(path.join(wt, 'edited.png'), 'changed'); fs.writeFileSync(path.join(wt, 'new.png'), 'mine');
  const d = realDiskDeps({ home: root });
  assert.equal(d.thin(wt), true);
  assert.ok(!fs.existsSync(path.join(wt, 'clean.png')), 'clean media is gone from the tree');
  assert.ok(fs.existsSync(path.join(wt, 'edited.png')) && fs.existsSync(path.join(wt, 'new.png')) && fs.existsSync(path.join(wt, 'doc.md')));
  assert.equal(fs.readFileSync(path.join(wt, 'edited.png'), 'utf8'), 'changed');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a full clone goes only when it holds nothing Git does not and has been quiet three days', async () => {
  const clonesList = ['/c/clean', '/c/unique', '/c/recent', '/c/used', '/c/launchd', '/c/open'];
  const f = fake({ clonesList, uniq: ['/c/unique'], cloneAge: { '/c/recent': DAY }, used: ['/c/used'], protect: ['/c/launchd'], openFiles: ['/c/open'] });
  const r = await pass({}, f.d);
  assert.deepEqual(f.log.cache, ['/c/clean']);
  assert.equal(r.reclaimed.clones.length, 1);
});

test('scratch in /private/tmp goes only when quiet for a day, not open and not something launchd runs from', async () => {
  const scratchList = ['/private/tmp/old', '/private/tmp/new', '/private/tmp/open', '/private/tmp/agent'];
  const f = fake({ scratchList, cloneAge: { '/private/tmp/new': 3600000 }, openFiles: ['/private/tmp/open'], protect: ['/private/tmp/agent'] });
  const r = await pass({}, f.d);
  assert.deepEqual(f.log.cache, ['/private/tmp/old']);
  assert.equal(r.reclaimed.scratch, 2 * GIB);
});

test('safe mode: /private/tmp scratch goes only when quiet for 6 h, saved and closed to a fresh lsof; the user temp folder is left alone', async () => {
  const T = '/private/var/folders/x/y/T/old';
  const scratchList = ['/private/tmp/old', '/private/tmp/recent', '/private/tmp/dirty', '/private/tmp/open', '/private/tmp/agent', T];
  const f = fake({ scratchList, cloneAge: { '/private/tmp/recent': 5 * 3600000 }, protect: ['/private/tmp/agent'] });
  f.d.scratchSaved = (x) => (x === '/private/tmp/dirty' ? 'a git checkout in it has commits that are not on a remote' : true);
  f.d.openFresh = (x) => x === '/private/tmp/open';
  const r = await pass({ force: true, t: { safeMode: true } }, f.d);
  assert.deepEqual(f.log.cache, ['/private/tmp/old']);
  assert.deepEqual(r.keeps.scratch, { 'changed within 6 h': 1, 'a git checkout in it has commits that are not on a remote': 1, 'a process has it open': 1, 'launchd or Housesitter runs from it': 1 });
  delete f.d.scratchSaved; f.log.cache = [];
  await pass({ force: true, t: { safeMode: true } }, f.d);
  assert.ok(!f.log.cache.includes('/private/tmp/old'), 'no way to check its checkouts: kept');
});

test('safe mode with openSnapshot: cheap checks first, then one open-file list, retaken when stale, before each removal', async () => {
  const scratchList = ['/private/tmp/a', '/private/tmp/recent', '/private/tmp/open', '/private/tmp/b', '/private/tmp/c'];
  const f = fake({ scratchList, cloneAge: { '/private/tmp/recent': 5 * 3600000 } });
  f.d.scratchSaved = () => true;
  f.d.openFresh = () => { throw new Error('no per-folder lsof when a snapshot is available'); };
  let snaps = 0, clock = 0;
  const realNow = Date.now;
  f.d.size = () => { clock += 6000; return GIB; };
  f.d.openSnapshot = () => { snaps++; return (x) => x === '/private/tmp/open'; };
  Date.now = () => realNow() + clock;
  try {
    const r = await pass({ force: true, t: { safeMode: true } }, f.d);
    assert.deepEqual(f.log.cache, ['/private/tmp/a', '/private/tmp/b', '/private/tmp/c']);
    assert.deepEqual(r.keeps.scratch, { 'changed within 6 h': 1, 'a process has it open': 1 });
    assert.equal(snaps, 2, 'retaken once it is more than 10 s old');
  } finally { Date.now = realNow; }
});

test('realOpenSnapshot: a folder a process sits in is open, a sibling is not', { skip: !fs.existsSync('/usr/sbin/lsof') && 'needs /usr/sbin/lsof' }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snap-')));
  const held = path.join(root, 'held'), free = path.join(root, 'free');
  fs.mkdirSync(held); fs.mkdirSync(free);
  const child = spawn('/bin/sleep', ['30'], { cwd: held, stdio: 'ignore' });
  try {
    await new Promise((res) => setTimeout(res, 300));
    const open = realOpenSnapshot();
    assert.equal(open(held), true);
    assert.equal(open(free), false);
  } finally { child.kill(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('scratchSaved: clean pushed checkouts pass; uncommitted, untracked, unpushed, another local branch or a stash keep the folder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ss-'));
  const g = (d, ...a) => execFileSync('git', ['-C', d, ...a], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString();
  try {
    const origin = path.join(root, 'origin.git'); execFileSync('git', ['init', '-q', '--bare', origin]);
    const mk = (name) => {
      const dir = path.join(root, name, 'nested', 'repo'); fs.mkdirSync(dir, { recursive: true });
      g(dir, 'init', '-q'); fs.writeFileSync(path.join(dir, 'a'), 'a'); fs.writeFileSync(path.join(dir, '.gitignore'), 'out\n');
      g(dir, 'add', '.'); g(dir, 'commit', '-qm', 'a'); g(dir, 'remote', 'add', 'origin', origin); g(dir, 'push', '-q', 'origin', `HEAD:refs/heads/${name}`); g(dir, 'fetch', '-q');
      return dir;
    };
    const d = realDiskDeps({ home: root, openFresh: () => false });
    const clean = mk('clean'); fs.mkdirSync(path.join(clean, 'out')); fs.writeFileSync(path.join(clean, 'out', 'x'), 'x');
    assert.equal(d.scratchSaved(path.join(root, 'clean')), true, 'ignored files do not count');
    fs.mkdirSync(path.join(root, 'plain')); assert.equal(d.scratchSaved(path.join(root, 'plain')), true);
    const dirty = mk('dirty'); fs.writeFileSync(path.join(dirty, 'a'), 'b');
    assert.match(d.scratchSaved(path.join(root, 'dirty')), /uncommitted or untracked/);
    const untr = mk('untr'); fs.writeFileSync(path.join(untr, 'new'), 'n');
    assert.match(d.scratchSaved(path.join(root, 'untr')), /uncommitted or untracked/);
    const ahead = mk('ahead'); fs.writeFileSync(path.join(ahead, 'a'), 'c'); g(ahead, 'commit', '-qam', 'c');
    assert.match(d.scratchSaved(path.join(root, 'ahead')), /not on a remote/);
    const br = mk('br'); g(br, 'switch', '-qc', 'side'); fs.writeFileSync(path.join(br, 'a'), 'd'); g(br, 'commit', '-qam', 'd'); g(br, 'switch', '-q', '-');
    assert.match(d.scratchSaved(path.join(root, 'br')), /not on a remote/);
    const st = mk('st'); fs.writeFileSync(path.join(st, 'a'), 'e'); g(st, 'stash', '-q');
    assert.match(d.scratchSaved(path.join(root, 'st')), /stash/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('leaked browser code-sign clones go on every pass, even above the floor, unless a browser has one open or it is under an hour old', async () => {
  const leaked = ['/X/e.code_sign_clone/code_sign_clone.old', '/X/e.code_sign_clone/code_sign_clone.live', '/X/e.code_sign_clone/code_sign_clone.new'];
  const f = fake({ freeGib: 900, leaked, openFiles: [leaked[1]], cloneAge: { [leaked[2]]: 600000 } });
  const r = await pass({}, f.d);
  assert.equal(r.action, 'ok');
  assert.deepEqual(f.log.cache, [leaked[0]]);
  assert.equal(r.reclaimed.browserClones, 2 * GIB);
  const dry = fake({ freeGib: 900, leaked: [leaked[0]] });
  await pass({ dry_run: true }, dry.d);
  assert.deepEqual(dry.log.cache, []);
});

test('ordinary passes include observed browser-copy gains in returned and logged totals above the floor and while resting', async () => {
  for (const resting of [false, true]) {
    const dir = '/X/browser.code_sign_clone/code_sign_clone.last', gain = 64 * 1048576;
    const f = fake({ leaked: [dir] }), rows = [];
    let free = (resting ? 100 : 600) * GIB;
    f.d.usage = () => ({ free });
    f.d.browserSpace = () => ({ device: 1, free });
    f.d.remove = (p) => { f.log.cache.push(p); free += gain; };
    f.d.passLog = (r) => rows.push(r);
    if (resting) Object.assign(f.log.state, { restUntil: NOW + 600000, restFree: free });
    const r = await pass({}, f.d);
    assert.equal(r.action, resting ? 'resting' : 'ok');
    assert.equal(r.reclaimed.browserClones, gain);
    assert.equal(r.reclaimedBytes, gain);
    assert.equal(rows[0].reclaimedBytes, gain);
    assert.equal(rows[0].after - rows[0].free, gain);
    assert.equal(r.free, free);
  }
});

test('near-floor lane output is reclaimed before a zero-return browser copy can consume the deadline', async () => {
  const dir = '/X/browser.code_sign_clone/code_sign_clone.shared', target = '/lane/run/engine/target';
  const f = fake({ freeGib: 45, leaked: [dir] }), order = [];
  f.d.laneBuildOutputs = () => [{ dir: target, runDir: '/lane/run', alive: false }];
  f.d.size = () => GIB;
  f.d.browserSpace = () => ({ device: 1, free: 45 * GIB });
  let clock = 0;
  f.d.remove = (p) => { order.push(p); if (p === dir) clock += 150; };
  const original = Date.now;
  Date.now = () => clock;
  try {
    const r = await pass({ t: { floor: 40 * GIB, margin: 10 * GIB, passDeadline: 100 } }, f.d);
    assert.deepEqual(order, [target, dir]);
    assert.equal(r.reclaimed.laneBytes, GIB);
    assert.equal(r.reclaimed.browserClones, 0);
  } finally { Date.now = original; }
});

test('near the floor, old session files go before landed worktrees, which stay when that frees enough', async () => {
  const f = fake({ freeGib: 45, archived: ['old'], scratchOf: { old: { id: 'old', dir: '/s/old', files: '/s/old/files' } }, landed: { '/w/landed': {} } });
  await pass({ t: { floor: 40 * GIB, margin: 10 * GIB } }, f.d);
  assert.deepEqual(f.log.cache, ['/s/old/files']);
  assert.equal(f.log.landed, undefined);
});

test('Spotlight journals older than 3 days go every pass, safe mode included, each one logged, hard links counted once', async () => {
  const P = '/L/PipelineStorage';
  const j = (name, ageDays, ino, size = GIB) => ({ path: `${P}/${name}`, mtime: NOW - ageDays * DAY, size, ino });
  const list = [j('Embedding/Journals/a/1.journal', 5, 7), j('Keyphrase/Journals/a/1.journal', 5, 7), j('Embedding/Journals/a/2.toc', 4, 8, 1024), j('Embedding/Journals/a/3.journal', 1, 9), j('Embedding/Journals/a/4.journal', 9, 10)];
  for (const safe of [false, true]) {
    const f = fake({ freeGib: 900, openFiles: [list[4].path] });
    f.d.spotlightJournals = () => list;
    f.d.openFresh = f.d.open;
    const rows = []; f.d.passLog = (r) => rows.push(r);
    const r = await pass({ t: { safeMode: safe } }, f.d);
    assert.equal(r.action, 'ok');
    assert.deepEqual(f.log.cache, list.slice(0, 3).map((x) => x.path), 'new and open journals stay');
    assert.deepEqual(rows[0].spotlightJournals, list.slice(0, 3).map((x) => ({ path: x.path, bytes: x.size })));
    assert.equal(r.reclaimedBytes, GIB + 1024, 'two names of one file count once');
  }
  const dry = fake({ freeGib: 900 }); dry.d.spotlightJournals = () => list;
  await pass({ dry_run: true }, dry.d);
  assert.deepEqual(dry.log.cache, []);
});

test('a pass that cannot read the Spotlight journals says so in its row instead of finding none', async () => {
  const f = fake({ freeGib: 900 });
  f.d.spotlightJournals = () => Object.assign([], { denied: 'EPERM' });
  const rows = []; f.d.passLog = (r) => rows.push(r);
  await pass({}, f.d);
  assert.deepEqual(rows[0].keeps['spotlight journals'], { 'cannot read PipelineStorage (EPERM); node needs Full Disk Access': 1 });
});

test('a resting pass that runs retention still records what retention kept', async () => {
  const f = fake({ freeGib: 60 });
  const rows = []; f.d.passLog = (r) => rows.push(r);
  assert.equal((await pass({}, f.d)).action, 'nothing-safe');
  f.d.spotlightJournals = () => Object.assign([], { denied: 'EPERM' });
  assert.equal((await pass({ t: { retainEvery: 0 } }, f.d)).action, 'resting');
  assert.deepEqual(rows.at(-1).keeps['spotlight journals'], { 'cannot read PipelineStorage (EPERM); node needs Full Disk Access': 1 });
});

test('slow browser clones cannot starve Spotlight journals: journals go first, and the clone stage stops at the deadline', async () => {
  const f = fake({ freeGib: 900, leaked: Array.from({ length: 40 }, (_, i) => `/X/b.code_sign_clone/code_sign_clone.${i}`) });
  const old = { path: '/L/PipelineStorage/Embedding/Journals/a/1.journal', mtime: NOW - 5 * DAY, size: GIB, ino: 1 };
  f.d.spotlightJournals = () => [old];
  const checked = [];
  f.d.open = (x) => { checked.push(x); const end = Date.now() + 25; while (Date.now() < end); return false; };
  const rows = []; f.d.passLog = (r) => rows.push(r);
  await pass({ t: { passDeadline: 150 } }, f.d);
  assert.deepEqual(rows[0].spotlightJournals, [{ path: old.path, bytes: GIB }]);
  assert.ok(checked.length < 40, `clone stage stopped early: ${checked.length}`);
  assert.ok(rows[0].deadline, 'the pass records that it hit the deadline');
});

test('idle build output goes, safe mode included, only when its checkout is quiet 6 h, it is ignored, and nothing has the checkout open or builds in it', async () => {
  const o = (n) => ({ dir: `/h/code/${n}/engine/target`, checkout: `/h/code/${n}` });
  const outs = [o('idle'), o('recent'), o('open'), o('building'), o('tracked'), o('AgentBundles/x')];
  const f = fake({ freeGib: 900, quiet: { [o('recent').checkout]: 0 }, openFiles: [o('open').checkout] });
  Object.assign(f.d, {
    buildOutputs: () => outs,
    buildCommands: () => [`/r/bin/cargo build --manifest-path ${o('building').checkout}/engine/Cargo.toml`],
    ignored: (d) => d !== o('tracked').dir,
    openFresh: (p) => (f.d.open(p)),
  });
  const r = await pass({ t: { safeMode: true } }, f.d);
  assert.deepEqual(f.log.cache, [o('idle').dir]);
  assert.deepEqual(r.reclaimed.buildOutput, [{ dir: o('idle').dir, bytes: 2 * GIB }]);
  assert.equal(r.reclaimedBytes, 2 * GIB);
  const noPs = fake({ freeGib: 900 });
  Object.assign(noPs.d, { buildOutputs: () => [o('idle')], buildCommands: () => null, ignored: () => true });
  await pass({}, noPs.d);
  assert.deepEqual(noPs.log.cache, [], 'without a process list nothing goes');
});

test('loose work under ~/code goes only when quiet for three days, not open, not in use and not launchd\'s', async () => {
  const junk = ['/h/code/old', '/h/code/busy', '/h/code/open', '/h/code/agent'];
  const f = fake({ cloneAge: { '/h/code/busy': 2 * DAY }, openFiles: ['/h/code/open'], protect: ['/h/code/agent'] });
  f.d.junk = () => junk;
  const r = await pass({}, f.d);
  assert.deepEqual(f.log.cache, ['/h/code/old']);
  assert.deepEqual(r.reclaimed.junk, ['/h/code/old']);
});

test('a cache that refuses to go (ENOTEMPTY) does not end the pass: the next categories still run', async () => {
  const f = fake({ caches: ['/h/.npm/_cacache'], scratchList: ['/private/tmp/old'] });
  const real = f.d.remove;
  f.d.remove = (p) => { if (p.includes('_cacache')) throw new Error('ENOTEMPTY'); real(p); };
  const r = await pass({}, f.d);
  assert.equal(r.reclaimed.caches, 0);
  assert.deepEqual(f.log.cache, ['/private/tmp/old']);
});

test('real temp folders and loose ~/code work: Apple\'s entries and git checkouts stay, old plain folders are listed', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-junk-'));
  const code = path.join(home, 'code');
  for (const d of ['repo/.git', 'plain/a', 'mixed/hunt1', 'mixed/withgit/.git']) fs.mkdirSync(path.join(code, d), { recursive: true });
  fs.writeFileSync(path.join(code, 'afile'), 'x');
  const got = realDiskDeps({ home }).junk().map((p) => path.relative(code, p)).sort();
  assert.ok(got.includes('plain') && got.includes('plain/a'));
  assert.ok(!got.some((p) => p === 'repo' || p.startsWith('repo/')), 'a checkout is not loose work');
  assert.ok(!got.some((p) => p === 'mixed' || p.startsWith('mixed/')), 'a folder holding a checkout is left to the checkout stages');
  assert.ok(!got.includes('afile'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('idle listed session: dependency folders and fully pushed clones go; unpushed or dirty clones, history and open sessions stay', async () => {
  const idleFiles = [{ id: 'aaaaaaaa1', dir: '/s/a', files: '/s/a/files' }, { id: 'bbbbbbbb2', dir: '/s/b', files: '/s/b/files' }];
  const f = fake({
    idleFiles, regen: { '/s/a/files': ['/s/a/files/x/node_modules', '/s/a/files/y/.venv'], '/s/b/files': ['/s/b/files/node_modules'] },
    clones: { '/s/a/files': ['/s/a/files/x', '/s/a/files/y'], '/s/b/files': ['/s/b/files/z'] },
    uniq: ['/s/a/files/y'], openFiles: ['/s/b'],
  });
  const r = await pass({}, f.d);
  assert.deepEqual(f.log.cache, ['/s/a/files/x/node_modules', '/s/a/files/y/.venv', '/s/a/files/x']);
  assert.deepEqual(r.reclaimed.idle, ['aaaaaaaa1']);
  assert.ok(!f.log.cache.some((p) => p.endsWith('events.jsonl') || p === '/s/a/files/y' || p.startsWith('/s/b')), 'unpushed clone, history and open session untouched');
});

test('idle listed session: a dry run removes nothing', async () => {
  const f = fake({ idleFiles: [{ id: 'cccccccc3', dir: '/s/c', files: '/s/c/files' }], regen: { '/s/c/files': ['/s/c/files/node_modules'] } });
  await pass({ dry_run: true }, f.d);
  assert.deepEqual(f.log.cache, []);
});

test('mayThinSession: running, automated and unlisted sessions are never candidates', () => {
  const sets = { live: new Set(['a', 'b', 'c']), running: new Set(['b']), automated: new Set(['c']) };
  assert.equal(mayThinSession('a', sets), true);
  assert.equal(mayThinSession('b', sets), false);
  assert.equal(mayThinSession('c', sets), false);
  assert.equal(mayThinSession('z', sets), false);
});

test('real regenIn: dependency folders are listed once (nested ones folded in), target only beside Cargo.toml', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-regen-'));
  for (const d of ['a/node_modules/dep/node_modules', 'a/src', 'b/.venv', 'c/target', 'd/target', 'e/dist']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, 'd/Cargo.toml'), '');
  const got = realDiskDeps({ home }).regenIn(home).map((p) => path.relative(home, p)).sort();
  assert.deepEqual(got, ['a/node_modules', 'b/.venv', 'd/target']);
  fs.rmSync(home, { recursive: true, force: true });
});

// 2026-11-18: every pass under the floor deleted ~/Library/Caches/ms-playwright, the next test run downloaded Chromium
// and WebKit again, and the next pass deleted them again. A cache that comes back is in use, and stays.
test('a cache removed on one pass and back on the next is kept, and that is said once', async () => {
  const pw = '/h/Library/Caches/ms-playwright';
  const f = fake({ caches: [pw], freeGib: 30 });
  await pass({}, f.d);
  assert.deepEqual(f.log.cache, [pw]);
  f.d.now = () => NOW + 2 * 3600000;
  const said = [];
  const r = await pass({}, f.d, (l) => said.push(l));
  assert.deepEqual(f.log.cache, [pw], 'the second pass leaves it alone');
  assert.equal(r.reclaimed.caches, 0);
  assert.equal(said.filter((l) => l.includes(`kept cache ${pw}`)).length, 1);
  assert.match(said.find((l) => l.includes('kept cache')), /came back/);
  assert.equal(f.log.told.length, 2, 'the keep reaches the agent even within a day of the last message');
  assert.match(f.log.told[1], /Kept 1 cache\(s\) in use \(ms-playwright\)/);
  f.d.now = () => NOW + 4 * 3600000;
  const again = [];
  await pass({}, f.d, (l) => again.push(l));
  assert.deepEqual(f.log.cache, [pw]);
  assert.equal(again.filter((l) => l.includes('kept cache')).length, 0, 'said once, not every pass');
  assert.equal(f.log.told.length, 2);
});

test('a cache a running process has open is kept', async () => {
  const f = fake({ caches: ['/h/Library/Caches/pnpm', '/h/.cache/gh'], openFiles: ['/h/Library/Caches/pnpm'] });
  await pass({}, f.d);
  assert.deepEqual(f.log.cache, ['/h/.cache/gh']);
});

test('a cache unused through the window is still removed when the floor needs it; a dry run records nothing', async () => {
  const pw = '/h/Library/Caches/ms-playwright';
  const f = fake({ caches: [pw], freeGib: 30 });
  f.log.state = { caches: { [pw]: { removedAt: NOW - 8 * DAY } } };
  await pass({}, f.d);
  assert.deepEqual(f.log.cache, [pw]);
  assert.equal(f.log.state.caches[pw].removedAt, NOW);
  const g = fake({ caches: [pw], freeGib: 30 });
  await pass({ dry_run: true }, g.d);
  assert.equal(g.log.state.caches, undefined);
  assert.equal(whyKeepCache({ open: false, removedAt: NOW - 8 * DAY }, NOW), null);
  assert.match(whyKeepCache({ open: false, removedAt: NOW - 6 * DAY }, NOW), /came back/);
  assert.match(whyKeepCache({ open: true }, NOW), /open/);
});

// 2026-11-19 13:40Z: a pass wiped ms-playwright for the first time, so nothing yet said it came back.
test('Playwright browsers survive a pass that is not urgent, even the first one', async () => {
  const pw = '/h/Library/Caches/ms-playwright', gh = '/h/.cache/gh';
  const f = fake({ caches: [pw, gh], freeGib: 175 });
  const said = [];
  await pass({ force: true }, f.d, (l) => said.push(l));
  assert.deepEqual(f.log.cache, [gh]);
  assert.match(said.join('\n'), /kept cache .*ms-playwright.*costs every lane/);
});

test('the floor is a share of the volume, so a 926 GiB disk with 190 GiB free is left alone', async () => {
  const size = 926 * GIB;
  assert.equal(floorOf({ ...DP }, size), Math.round(size * 0.2));
  assert.equal(floorOf({ ...DP }, undefined), 500 * GIB);
  assert.equal(floorOf({ ...DP, floor: 7 }, size), 7);
  assert.equal(marginOf({ ...DP }, size), Math.round(size * 0.05));
  const f = fake({ caches: ['/h/.cache/gh'], freeGib: 190 });
  const u = f.d.usage; f.d.usage = () => ({ ...u(), size });
  assert.equal((await pass({}, f.d)).action, 'ok');
  assert.deepEqual(f.log.cache, []);
  const g = fake({ caches: ['/h/.cache/gh'], freeGib: 150 });
  const v = g.d.usage; g.d.usage = () => ({ ...v(), size });
  await pass({}, g.d);
  assert.deepEqual(g.log.cache, ['/h/.cache/gh']);
});

test('a pass that ends still under the floor rests an hour, unless free space is critically low', async () => {
  const f = fake({ wts: { '/w/r/a': { ageMs: 2 * DAY } } });
  assert.equal((await pass({}, f.d)).action, 'pruned');
  assert.equal((await pass({}, f.d)).action, 'resting');
  const g = fake({ freeGib: 5, wts: { '/w/r/a': { ageMs: 2 * DAY } } });
  assert.equal((await pass({}, g.d)).after, 25 * GIB);
  assert.notEqual((await pass({}, g.d)).action, 'resting', 'below the urgent level every pass runs');
  const h = fake({ freeGib: 5 });
  h.log.state = { restUntil: NOW + 3600000 };
  assert.notEqual((await pass({}, h.d)).action, 'resting', 'a rest set when space was higher does not hold once it is critically low');
});

test('a rest ends when free space falls by more than dropBytes since it began', async () => {
  const f = fake({ wts: { '/w/r/a': { ageMs: 2 * DAY } } });
  await pass({}, f.d);
  const rest = f.log.state.restFree;
  assert.equal(typeof rest, 'number');
  const small = fake({ freeGib: (rest - 2 * GIB) / GIB }); small.log.state = { restUntil: NOW + 3600000, restFree: rest };
  assert.equal((await pass({}, small.d)).action, 'resting', 'a small fall keeps resting');
  const big = fake({ freeGib: (rest - 5 * GIB) / GIB }); big.log.state = { restUntil: NOW + 3600000, restFree: rest };
  assert.notEqual((await pass({}, big.d)).action, 'resting', 'a fall of more than dropBytes runs a pass');
});

test('a worktree an unarchived session still lists goes once its branch is merged or gone, but only if idle and not open', async () => {
  const wts = { '/w/done': { ageMs: 2 * DAY }, '/w/active': { ageMs: 2 * DAY }, '/w/fresh': { ageMs: 2 * 3600000 }, '/w/openone': { ageMs: 2 * DAY, open: true } };
  const f = fake({ wts, used: Object.keys(wts), done: ['/w/done', '/w/fresh', '/w/openone'] });
  const r = await pass({}, f.d);
  assert.deepEqual(f.log.removed, ['/w/done']);
  assert.deepEqual(r.reclaimed.worktrees, ['/w/done']);
});

test('a finished worktree whose session runs, has an automation, coordinates or is a drain target is kept; others are archived first, then removed', async () => {
  const wts = Object.fromEntries(['/w/drain', '/w/auto', '/w/run', '/w/plain'].map((k) => [k, { ageMs: 2 * DAY }]));
  const f = fake({ wts, used: Object.keys(wts), done: Object.keys(wts), pins: { '/w/drain': 'session is a drain target', '/w/auto': 'automation', '/w/run': 'running' } });
  await pass({}, f.d);
  assert.deepEqual(f.log.removed, ['/w/plain']);
  assert.deepEqual(f.log.archived, ['/w/plain']);
});

test('a finished worktree stays when its session cannot be archived', async () => {
  const wts = { '/w/a': { ageMs: 2 * DAY } };
  const f = fake({ wts, used: ['/w/a'], done: ['/w/a'], archiveFail: true });
  await pass({}, f.d);
  assert.deepEqual(f.log.removed, []);
});

test('drainTargets reads every session id the drain configs name', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { drainTargets } = await import('../src/disk-prune.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-dr-'));
  const dir = path.join(home, '.local/state/ouroboros-skills/desk/drains'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{"drains":[{"repo":"a/b","session":"3abdecbe-465a-4d40-870d-58c36ec65013"}]}');
  assert.deepEqual([...drainTargets(home)], ['3abdecbe-465a-4d40-870d-58c36ec65013']);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a low-disk pass keeps a merged session that still waits, says why, and takes the finished one', async () => {
  const wts = { '/w/waits': {}, '/w/done': {} };
  const said = 'its agent said something is still to come: "I\'ll look at 9am"';
  const f = fake({ wts, used: Object.keys(wts), done: Object.keys(wts), waits: { '/w/waits': said } });
  const lines = [];
  const r = await pass({}, f.d, (l) => lines.push(l));
  assert.deepEqual(f.log.archived, ['/w/done']);
  assert.deepEqual(f.log.removed, ['/w/done']);
  assert.ok(lines.some((l) => l.includes('/w/waits') && l.includes("I'll look at 9am")));
  assert.equal(r.keeps.worktrees['its agent said something is still to come'], 1);
});

test('the real low-disk check reads every session that uses the worktree, by any spelling of its path', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-waits-')));
  try {
    const home = path.join(root, '.copilot');
    const e = (type, data = {}) => JSON.stringify({ type, data });
    const history = (id, words) => { const d = path.join(home, 'session-state', id); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'events.jsonl'), `${[e('assistant.message', { content: words }), e('session.task_complete', { summary: words })].join('\n')}\n`); };
    const [waits, done] = ['waits', 'done'].map((n) => { const d = path.join(root, 'wt', n); fs.mkdirSync(d, { recursive: true }); return d; });
    fs.symlinkSync(path.join(root, 'wt'), path.join(root, 'link'));
    history('a', 'Released.'); history('b', "Merged. I'll look at 9am."); history('c', 'Released.'); history('d', 'All done.');
    const db = new DatabaseSync(path.join(home, 'data.db'));
    db.exec(`CREATE TABLE worktrees (id TEXT, path TEXT); CREATE TABLE workspaces (worktree_id TEXT, session_id TEXT, archived_at TEXT);
      CREATE TABLE sessions (id TEXT, archived_at TEXT, is_running INT); CREATE TABLE session_automations (session_id TEXT, owner_session_id TEXT); CREATE TABLE reusable_worktree_pool (path TEXT);`);
    for (const [id, p] of [['a', waits], ['b', path.join(root, 'link', 'waits')], ['c', done], ['d', done]]) {
      db.prepare('INSERT INTO worktrees VALUES (?, ?)').run(id, p); db.prepare('INSERT INTO workspaces VALUES (?, ?, NULL)').run(id, id); db.prepare('INSERT INTO sessions VALUES (?, NULL, 0)').run(id);
    }
    db.close();
    const real = realDiskDeps({ home: root, state: path.join(root, 'st') });
    await real.load();
    const f = fake({ wts: { [waits]: {}, [done]: {} }, used: [waits, done], done: [waits, done] });
    f.d.sessionWaits = real.sessionWaits;
    await pass({}, f.d);
    assert.deepEqual(f.log.archived, [done]);
    assert.deepEqual(f.log.removed, [done]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('low-disk decisions keep an older-than-tail shell but allow ended and known-finished long histories', async () => {
  const { sessionWaits } = await import('../src/worktree-hygiene.mjs');
  const zlib = await import('node:zlib');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-low-disk-'));
  const e = (type, data = {}) => JSON.stringify({ type, data });
  const shell = [e('session.start'), e('tool.execution_start', { toolCallId: 'b', toolName: 'bash', arguments: { mode: 'async', shellId: 'rel' } }), e('tool.execution_complete', { toolCallId: 'b', result: 'shellId: rel' })];
  const output = Array.from({ length: 4300 }, () => e('tool.output', { text: 'x'.repeat(1024) }));
  const end = e('system.notification', { kind: { shellId: 'rel' } });
  const finish = e('session.task_complete', { summary: 'Finished and released.' });
  for (const gz of [false, true]) {
    const dirs = {};
    for (const state of ['open', 'ended', 'finished']) {
      const sdir = path.join(root, `${state}-${gz}`);
      fs.mkdirSync(sdir);
      const ls = [...(state === 'finished' ? [e('session.start')] : shell), ...output, ...(state === 'ended' ? [end] : []), finish];
      const text = `${ls.join('\n')}\n`;
      assert.ok(Buffer.byteLength(text) > 4 * 1024 * 1024);
      fs.writeFileSync(path.join(sdir, gz ? 'events.jsonl.gz' : 'events.jsonl'), gz ? zlib.gzipSync(text) : text);
      dirs[state] = sdir;
    }
    const used = Object.values(dirs);
    assert.match(await sessionWaits(dirs.open), /background work/);
    const f = fake({ wts: Object.fromEntries(used.map((d) => [d, {}])), used, done: used });
    f.d.sessionWaits = sessionWaits;
    const result = await pass({}, f.d);
    assert.deepEqual(f.log.archived, [dirs.ended, dirs.finished]);
    assert.deepEqual(f.log.removed, [dirs.ended, dirs.finished]);
    assert.equal(result.keeps.worktrees['it waits on background work'], 1, JSON.stringify(result.keeps.worktrees));
  }
});

test('low-space history gathering shares the pass deadline across sessions and preserves earlier actions', async (t) => {
  const zlib = await import('node:zlib');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-low-budget-'));
  const e = (type, data = {}) => JSON.stringify({ type, data });
  t.mock.method(childProcess, 'spawn', (command, args) => {
    assert.equal(command, '/usr/bin/sqlite3');
    assert.equal(args[0], '-readonly');
    const file = args.at(-2);
    assert.ok(file.startsWith(root + path.sep));
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => {
      const db = new DatabaseSync(file, { readOnly: true });
      try { child.stdout.end(JSON.stringify(db.prepare(args.at(-1)).all())); child.emit('close', 0, null); }
      catch (error) { child.stderr.end(error.message); child.emit('close', 1, null); }
      finally { db.close(); }
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let clock = 1000, reads = 0, changeEarlier;
  const create = fs.createReadStream;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(fs, 'createReadStream', (...args) => {
    reads++; clock += 6000;
    if (reads === 3) changeEarlier?.();
    return create(...args);
  });
  for (const gz of [false, true]) {
    const home = path.join(root, String(gz)), copilotHome = path.join(home, '.copilot');
    const earlier = path.join(home, 'earlier'), shared = path.join(home, 'shared');
    fs.mkdirSync(earlier, { recursive: true }); fs.mkdirSync(shared);
    fs.mkdirSync(copilotHome, { recursive: true });
    const history = (id, ls) => {
      const dir = path.join(copilotHome, 'session-state', id);
      fs.mkdirSync(dir, { recursive: true });
      const text = `${ls.join('\n')}\n`;
      fs.writeFileSync(path.join(dir, gz ? 'events.jsonl.gz' : 'events.jsonl'), gz ? zlib.gzipSync(text) : text);
    };
    const db = new DatabaseSync(path.join(copilotHome, 'data.db'));
    db.exec(`CREATE TABLE worktrees (id TEXT, path TEXT); CREATE TABLE workspaces (worktree_id TEXT, session_id TEXT, archived_at TEXT);
      CREATE TABLE sessions (id TEXT, archived_at TEXT, is_running INT); CREATE TABLE session_automations (session_id TEXT, owner_session_id TEXT); CREATE TABLE reusable_worktree_pool (path TEXT);`);
    for (let i = 0; i < 13; i++) {
      const id = String(i), dir = i ? shared : earlier;
      history(id, [e('session.task_complete')]);
      db.prepare('INSERT INTO worktrees VALUES (?, ?)').run(id, dir);
      db.prepare('INSERT INTO workspaces VALUES (?, ?, NULL)').run(id, id);
      db.prepare('INSERT INTO sessions VALUES (?, NULL, 0)').run(id);
    }
    db.close();
    const real = realDiskDeps({ home, state: path.join(home, 'state') });
    await real.load();
    const run = async (deadline) => {
      clock = 1000; reads = 0;
      const f = fake({ wts: { [earlier]: {}, [shared]: {} }, used: [earlier, shared], done: [earlier, shared] });
      f.d.sessionWaits = real.sessionWaits;
      f.d.passLog = (row) => { f.log.pass = row; };
      return { f, result: await pass({ t: { passDeadline: deadline } }, f.d) };
    };
    const limited = await run(20000);
    assert.equal(reads, 4);
    assert.deepEqual(limited.f.log.archived, [earlier]);
    assert.deepEqual(limited.f.log.removed, [earlier]);
    assert.ok(limited.f.log.pass.deadline);
    const complete = await run(200000);
    assert.equal(reads, 13);
    assert.deepEqual(complete.f.log.archived, [earlier, shared]);
    const waiting = [
      e('tool.execution_start', { toolCallId: 'b', toolName: 'bash', arguments: { mode: 'async', shellId: 'rel' } }),
      e('tool.execution_complete', { toolCallId: 'b', result: 'shellId: rel' }), e('session.task_complete'),
    ];
    const f = fake({ wts: { [shared]: {} }, used: [shared], done: [shared] });
    f.d.sessionWaits = real.sessionWaits;
    f.d.archiveSessions = async (d, beforeSend) => {
      assert.ok(beforeSend('1'));
      history('2', waiting);
      return { ok: beforeSend('2') };
    };
    await pass({ t: { passDeadline: 200000 } }, f.d);
    assert.deepEqual(f.log.removed, []);
    history('2', [e('session.task_complete')]);
    changeEarlier = () => history('1', waiting);
    const changing = await run(200000);
    assert.deepEqual(changing.f.log.archived, [earlier]);
    assert.deepEqual(changing.f.log.removed, [earlier]);
    changeEarlier = null;
    const open = await run(200000);
    assert.deepEqual(open.f.log.removed, [earlier]);
    assert.equal(open.result.keeps.worktrees['it waits on background work'], 1);
    reads = 0;
    assert.match(await real.sessionWaits(shared, { late: () => true }), /could not be read/);
    assert.equal(reads, 0);
  }
});

test('real branchDone: merged or remote-deleted branches are done; a branch with its own commits, or still at the tip, is not', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { execFileSync } = await import('node:child_process');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-bd-'));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', cwd, ...a], { encoding: 'utf8' });
  const origin = path.join(root, 'origin.git'), main = path.join(root, 'main');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin); git(root, 'clone', '-q', origin, main);
  fs.writeFileSync(path.join(main, 'a'), '1'); git(main, 'add', 'a'); git(main, 'commit', '-qm', 'a'); git(main, 'push', '-q', 'origin', 'main');
  git(main, 'remote', 'set-head', 'origin', 'main');
  const wt = (n, commit) => { const d = path.join(root, n); git(main, 'worktree', 'add', '-q', '-b', n, d); if (commit) { fs.writeFileSync(path.join(d, n), n); git(d, 'add', n); git(d, 'commit', '-qm', n); } return d; };
  const tip = wt('tip', false), work = wt('work', true), merged = wt('merged', true), gone = wt('gone', true);
  const d = realDiskDeps({ home: root });
  assert.equal(d.branchDone(tip), false);
  git(merged, 'push', '-q', 'origin', 'merged:main');
  fs.writeFileSync(path.join(main, 'b'), '2'); git(main, 'pull', '-q', 'origin', 'main'); git(main, 'add', 'b'); git(main, 'commit', '-qm', 'b'); git(main, 'push', '-q', 'origin', 'main');
  git(gone, 'push', '-q', '-u', 'origin', 'gone'); git(main, 'push', '-q', 'origin', '--delete', 'gone');
  const d2 = realDiskDeps({ home: root });
  assert.equal(d2.branchDone(work), false);
  assert.equal(d2.branchDone(merged), true);
  assert.equal(d2.branchDone(gone), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('gitCommonDir answers as git does, for a checkout, a linked worktree, a subfolder and a non-repo', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { execFileSync } = await import('node:child_process');
  const { gitCommonDir } = await import('../src/disk-prune.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-gc-')));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', cwd, ...a], { encoding: 'utf8' });
  const main = path.join(root, 'main'); fs.mkdirSync(path.join(main, 'sub'), { recursive: true });
  git(main, 'init', '-q'); fs.writeFileSync(path.join(main, 'a'), '1'); git(main, 'add', 'a'); git(main, 'commit', '-qm', 'a');
  const wt = path.join(root, 'wt'); git(main, 'worktree', 'add', '-q', '-b', 'b', wt);
  fs.mkdirSync(path.join(root, 'plain'));
  for (const d of [main, path.join(main, 'sub'), wt]) assert.equal(gitCommonDir(d), fs.realpathSync(path.resolve(d, git(d, 'rev-parse', '--git-common-dir').trim())));
  assert.equal(gitCommonDir(path.join(root, 'plain')), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('real protectedBy: a path outside any repository is not protected just because a protected path is outside one too', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-pb-')));
  const prot = path.join(root, 'prot'), other = path.join(root, 'other');
  fs.mkdirSync(prot); fs.mkdirSync(other);
  const d = realDiskDeps({ home: root, extraProtected: [prot] });
  assert.equal(d.protectedBy(path.join(prot, 'x')), prot);
  assert.equal(d.protectedBy(other), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('real quietSince: a file or folder changed within the window is not quiet; an old one is', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-qs-')));
  const old = new Date(Date.now() - 10 * 3600000);
  const f = path.join(root, 'f'); fs.writeFileSync(f, 'x');
  const dir = path.join(root, 'd'); fs.mkdirSync(path.join(dir, 'in'), { recursive: true }); const g = path.join(dir, 'in', 'g'); fs.writeFileSync(g, 'x');
  const d = realDiskDeps({ home: root });
  assert.equal(d.quietSince(f, 3 * 3600000), false);
  fs.utimesSync(f, old, old); assert.equal(d.quietSince(f, 3 * 3600000), true);
  fs.utimesSync(dir, old, old); fs.utimesSync(path.join(dir, 'in'), old, old);
  assert.equal(d.quietSince(dir, 3 * 3600000), false);
  fs.utimesSync(g, old, old); assert.equal(d.quietSince(dir, 3 * 3600000), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the tell and result count what was kept, by reason', async () => {
  const scratchList = ['/private/tmp/a', '/private/tmp/b', '/private/tmp/c', '/private/tmp/d'];
  const f = fake({ scratchList, cloneAge: { '/private/tmp/a': 3600000, '/private/tmp/b': 3600000 }, openFiles: ['/private/tmp/c'], protect: ['/private/tmp/d'] });
  const r = await pass({}, f.d);
  assert.deepEqual(r.keeps.scratch, { 'changed within 3 h': 2, 'a process has it open': 1, 'launchd or Housesitter runs from it': 1 });
});

test('retention: an archived, quiet session loses only files/, above the floor too; live, recent or open ones keep it', async () => {
  const sc = (id) => ({ id, dir: `/s/${id}`, files: `/s/${id}/files` });
  const { d, log } = fake({
    freeGib: 600, archived: ['a-old', 'a-new', 'a-open', 'a-live'], live: ['a-live'],
    scratchOf: { 'a-old': sc('a-old'), 'a-new': sc('a-new'), 'a-open': sc('a-open'), 'a-live': sc('a-live') },
    quiet: { '/s/a-new': 3600000 }, openFiles: ['/s/a-open/files'],
    sizes: { '/s/a-old/files': 5 * GIB },
  });
  const r = await pass({}, d);
  assert.deepEqual(log.cache, ['/s/a-old/files']);
  assert.equal(r.reclaimedBytes, 5 * GIB);
  assert.equal(log.state.retention.reclaimedBytes, 5 * GIB);
  assert.ok(!log.cache.some((p) => /events|session\.db|images|checkpoints/.test(p)));
});

test('retention: a dry run removes nothing and a session without files/ is skipped', async () => {
  const { d, log } = fake({ freeGib: 600, archived: ['a-old', 'a-bare'], scratchOf: { 'a-old': { id: 'a-old', dir: '/s/a-old', files: '/s/a-old/files' } } });
  const r = await pass({ dry_run: true }, d);
  assert.deepEqual(log.cache, []);
  assert.equal(r.reclaimedBytes, 2 * GIB);
});

function archivedFilesFixture(t) {
  const home = path.join(sandbox, `archive-files-2091-${createHash('sha256').update(t.name).digest('hex').slice(0, 8)}`);
  const copilot = path.join(home, '.copilot');
  fs.mkdirSync(copilot, { recursive: true });
  const dbFile = path.join(copilot, 'data.db'), db = new DatabaseSync(dbFile);
  db.exec(`CREATE TABLE sessions (id TEXT, archived_at TEXT, is_running INT);
    CREATE TABLE workspaces (session_id TEXT, archived_at TEXT, worktree_id TEXT);
    CREATE TABLE session_automations (session_id TEXT, owner_session_id TEXT);
    CREATE TABLE worktrees (id TEXT, path TEXT);
    CREATE TABLE reusable_worktree_pool (path TEXT);`);
  t.after(() => db.close());
  t.mock.method(childProcess, 'spawn', (cmd, args) => {
    assert.equal(cmd, '/usr/bin/sqlite3');
    assert.equal(args.at(-2), dbFile);
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => {
      try { child.stdout.end(JSON.stringify(db.prepare(args.at(-1)).all())); child.emit('close', 0, null); }
      catch (e) { child.stderr.end(e.message); child.emit('close', 1, null); }
    });
    return child;
  });
  let findFailure = false;
  t.mock.method(childProcess, 'spawnSync', (cmd, args) => {
    if (cmd === '/usr/bin/du') return { status: 0, stdout: '65536\tfixture\n' };
    if (cmd !== '/usr/bin/find') return { status: 1, stdout: '', error: new Error('fixture refuses host commands') };
    if (findFailure) return { status: 1, stdout: '' };
    const cutoff = Date.now() - Number(args[2].slice(1)) * (args[1] === '-mtime' ? DAY : 60000);
    const todo = [args[0]];
    while (todo.length) {
      const p = todo.pop(), st = fs.lstatSync(p);
      if (st.mtimeMs > cutoff) return { status: 0, stdout: `${p}\n` };
      if (st.isDirectory()) todo.push(...fs.readdirSync(p).map((n) => path.join(p, n)));
    }
    return { status: 0, stdout: '' };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const real = realDiskDeps({ home, state: path.join(home, 'state'), openFresh: () => false });
  let next = 0;
  const age = (dir, at = new Date(Date.now() - 10 * DAY)) => {
    for (const n of fs.readdirSync(dir)) {
      const p = path.join(dir, n);
      if (fs.lstatSync(p).isDirectory()) age(p, at);
      else fs.utimesSync(p, at, at);
    }
    fs.utimesSync(dir, at, at);
  };
  const make = ({ sessionArchive = null, workspaceArchive = undefined, running = 0 } = {}) => {
    const id = `00000000-0000-0000-0000-${String(++next).padStart(12, '0')}`;
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(id, sessionArchive, running);
    if (workspaceArchive !== undefined) db.prepare('INSERT INTO workspaces VALUES (?, ?, NULL)').run(id, workspaceArchive);
    const dir = path.join(copilot, 'session-state', id), files = path.join(dir, 'files');
    fs.mkdirSync(files, { recursive: true });
    for (const name of ['files/note.txt', 'events.jsonl', 'images/one.png', 'checkpoints/one.json']) {
      const p = path.join(dir, ...name.split('/'));
      fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `synthetic ${name}`);
    }
    fs.writeFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'session.start', data: { sessionId: id } })}\n`);
    fs.writeFileSync(path.join(dir, 'checkpoints', 'one.json'), JSON.stringify({ content: 'synthetic checkpoint' }));
    const sessionDb = new DatabaseSync(path.join(dir, 'session.db'));
    sessionDb.exec("CREATE TABLE retained_checkpoint (content TEXT); INSERT INTO retained_checkpoint VALUES ('synthetic checkpoint')");
    sessionDb.close();
    age(dir);
    const restoreFiles = new Map(['events.jsonl', 'session.db', 'images/one.png', 'checkpoints/one.json'].map((name) => [name, fs.readFileSync(path.join(dir, ...name.split('/')))]));
    return { id, dir, files, restoreFiles };
  };
  // `idle` runs the stage that takes these in safe mode, where the archived one is off.
  const run = async ({ dry = false, idle = false, low = false, safe = false, change, overrides = {} } = {}) => {
    const f = fake({ freeGib: low ? 1 : 600 });
    Object.assign(f.d, {
      now: Date.now, load: real.load, sessionRows: real.sessionRows, archivedScratch: real.archivedScratch,
      idleSessionScratch: real.idleSessionScratch, oldSessions: real.oldSessions, deadSessions: real.deadSessions,
      liveSessions: real.liveSessions, scratchHeld: real.scratchHeld, quietFor: real.quietFor,
      openFresh: real.openFresh,
      remove: (p) => {
        f.log.cache.push(p);
        if (path.basename(p) === 'files') fs.renameSync(p, path.join(home, `removed-${path.basename(path.dirname(p))}`));
      },
      size: (p) => { change?.(p); return GIB; },
    }, overrides);
    await real.load();
    const transcript = [];
    const result = await pass({ force: true, dry_run: dry, ...(safe || idle ? { t: { safeMode: true } } : {}) }, f.d, (line) => transcript.push(line));
    return { ...f, result, transcript };
  };
  return { home, db, real, make, age, run, failFind: (value = true) => { findFailure = value; } };
}

test('archive files 2091: both archive sources, mixed workspaces and unarchive transitions retain restore data', async (t) => {
  const q = archivedFilesFixture(t), archived = '2026-12-01T00:00:00Z';
  const project = q.make({ workspaceArchive: archived }), standalone = q.make({ sessionArchive: archived });
  const both = q.make({ sessionArchive: archived, workspaceArchive: archived });
  const live = q.make(), mixed = q.make({ workspaceArchive: archived }), activeWorkspace = q.make({ sessionArchive: archived, workspaceArchive: null });
  q.db.prepare('INSERT INTO workspaces VALUES (?, NULL, NULL)').run(mixed.id);
  let r = await q.run({ dry: true });
  assert.equal(r.result.reclaimedBytes, 4 * GIB, 'a session with one workspace still open counts as listed');
  assert.deepEqual(r.log.cache, []);
  assert.ok(r.transcript.some((s) => s.includes(`would remove files/ of archived session ${project.id.slice(0, 8)}`)));
  q.db.prepare('UPDATE workspaces SET archived_at = NULL WHERE session_id = ?').run(project.id);
  q.db.prepare('UPDATE sessions SET archived_at = NULL WHERE id = ?').run(standalone.id);
  r = await q.run({ dry: true });
  assert.equal(r.result.reclaimedBytes, 2 * GIB, 'unarchiving either sole archive source cancels files eligibility');
  q.db.prepare('UPDATE workspaces SET archived_at = ? WHERE session_id = ?').run(archived, project.id);
  q.db.prepare('UPDATE sessions SET archived_at = ? WHERE id = ?').run(archived, standalone.id);
  r = await q.run();
  assert.deepEqual(r.log.cache.sort(), [project.files, standalone.files, both.files, activeWorkspace.files].sort());
  const dead = q.real.deadSessions().map((s) => s.id);
  for (const s of [project, mixed, live]) assert.ok(!dead.includes(s.id), 'a session archived only on its workspace keeps its images');
  for (const s of [project, standalone, both, live, mixed, activeWorkspace]) {
    for (const [name, content] of s.restoreFiles) {
      assert.deepEqual(fs.readFileSync(path.join(s.dir, ...name.split('/'))), content);
    }
    const retained = new DatabaseSync(path.join(s.dir, 'session.db'), { readOnly: true });
    assert.equal(retained.prepare('SELECT content FROM retained_checkpoint').get().content, 'synthetic checkpoint');
    retained.close();
  }
  assert.ok(fs.existsSync(mixed.files));
  assert.ok(fs.existsSync(live.files));
  q.db.exec('UPDATE sessions SET archived_at = NULL; UPDATE workspaces SET archived_at = NULL');
  const restoredRows = await q.real.sessionRows();
  for (const s of [project, standalone, both, mixed, activeWorkspace]) {
    assert.ok(restoredRows.live.has(s.id));
    assert.ok(!restoredRows.filesArchived.has(s.id));
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'checkpoints', 'one.json'))).content, 'synthetic checkpoint');
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'events.jsonl'))).data.sessionId, s.id);
  }
});

test('archive files 2091: safe mode takes files/ of a session archived on its workspace too, and nothing else of it', async (t) => {
  const q = archivedFilesFixture(t), archived = '2026-12-01T00:00:00Z';
  const project = q.make({ workspaceArchive: archived }), standalone = q.make({ sessionArchive: archived });
  const live = q.make({ workspaceArchive: null }), running = q.make({ workspaceArchive: archived, running: 1 });
  const automated = q.make({ workspaceArchive: archived });
  q.db.prepare('INSERT INTO session_automations VALUES (?, NULL)').run(automated.id);
  const bare = q.make({ workspaceArchive: archived });
  for (const n of ['objects', 'refs']) fs.mkdirSync(path.join(bare.files, 'saved', n), { recursive: true });
  fs.writeFileSync(path.join(bare.files, 'saved', 'HEAD'), 'ref: refs/heads/main');
  q.age(bare.dir);
  const linked = q.make({ workspaceArchive: archived }), target = path.join(q.home, 'outside');
  fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'kept.txt'), 'kept');
  fs.symlinkSync(target, path.join(linked.files, 'link'));
  q.age(linked.files); // leaves the link's own new date out of it
  const sized = [];
  const quietFor = (dir, ms) => (dir === linked.dir ? Infinity : q.real.quietFor(dir, ms));
  const only = { oldSessions: () => [], quietFor };
  const dry = await q.run({ dry: true, safe: true, overrides: only });
  assert.equal(dry.result.reclaimedBytes, 3 * GIB);
  assert.ok(dry.transcript.some((s) => s.includes(`would remove files/ of archived session ${project.id.slice(0, 8)}`)));
  const r = await q.run({ safe: true, low: true, change: (p) => sized.push(p), overrides: only });
  assert.deepEqual(r.log.cache.sort(), [project.files, standalone.files, linked.files].sort());
  assert.ok(!sized.includes(live.files) && !sized.includes(running.files), 'what the app lists or runs is never measured');
  assert.deepEqual(r.result.keeps['idle session scratch'], { 'the app still lists it': 1, 'the session is running': 1, 'the session has an automation': 1, 'it holds a bare git repository': 1 });
  for (const [name, content] of project.restoreFiles) assert.deepEqual(fs.readFileSync(path.join(project.dir, ...name.split('/'))), content);
  assert.equal(fs.readFileSync(path.join(target, 'kept.txt'), 'utf8'), 'kept');
  const behind = q.make({ workspaceArchive: archived }), real = path.join(q.home, 'moved-session');
  fs.renameSync(behind.dir, real); fs.symlinkSync(real, behind.dir);
  fs.utimesSync(path.join(real, 'files', 'note.txt'), new Date(), new Date());
  fs.utimesSync(path.join(real, 'files'), new Date(NOW - 10 * DAY), new Date(NOW - 10 * DAY));
  assert.deepEqual((await q.run({ safe: true, overrides: { ...only, quietFor: () => Infinity } })).log.cache, [], 'a linked session folder hides what changed behind it, so it stays');
});

test('archive files 2091: a spent budget stops a files/ stage, and the next pass goes on from there', async () => {
  for (const safeMode of [true, false]) {
    const ids = ['a', 'b', 'c'], at = (id) => ({ id, dir: `/s/${id}`, files: `/s/${id}/files` });
    const { d, log } = fake({ freeGib: 600 });
    const archived = { archived: ids, filesArchived: new Set(ids), live: new Set(), known: new Set(ids), running: new Set(), auto: new Set() };
    const looked = [];
    Object.assign(d, { sessionRows: async () => archived, archivedScratch: at, idleSessionScratch: () => ids.map(at), scratchHeld: (s) => { looked.push(s.id); return s.id === 'a' ? 'it holds a git checkout' : null; }, quietFor: () => Infinity, openFresh: () => false });
    const go = (ms) => pass({ force: true, t: { safeMode, scratchFilesBudget: ms } }, d);
    await go(-1);
    assert.deepEqual([looked, log.cache], [[], []], 'no time, nothing touched');
    const real = Date.now; let clock = real();
    try {
      Date.now = () => clock;
      const held = d.scratchHeld; d.scratchHeld = (s) => { clock += 10; return held(s); };
      await go(5);
      assert.deepEqual(log.cache, [], 'the one that has to stay used the whole turn');
      d.scratchHeld = held;
      looked.length = 0;
      await go(1000);
      assert.equal(looked[0], 'b', 'the next pass starts behind it');
      assert.deepEqual(log.cache, ['/s/b/files', '/s/c/files']);
      log.cache.length = 0;
      d.quietFor = () => { clock += 5000; return Infinity; };
      await go(1000);
      assert.deepEqual(log.cache.length, 1, 'a folder whose own checks outlast the turn still goes');
    } finally { Date.now = real; }
  }
});

test('archive files 2091: both stages keep running, automated, open, recent, locked and embedded unpushed work', async (t) => {
  const q = archivedFilesFixture(t), archived = '2026-12-01T00:00:00Z';
  const openFiles = new Set();
  for (const idle of [false, true]) {
    const running = q.make({ workspaceArchive: archived, running: 1 });
    const automated = q.make({ workspaceArchive: archived }), owner = q.make({ workspaceArchive: archived });
    q.db.prepare('INSERT INTO session_automations VALUES (?, ?)').run(automated.id, owner.id);
    const open = q.make({ workspaceArchive: archived }), recent = q.make({ workspaceArchive: archived });
    openFiles.add(open.files);
    fs.utimesSync(path.join(recent.files, 'note.txt'), new Date(), new Date());
    const locked = q.make({ workspaceArchive: archived });
    fs.writeFileSync(path.join(locked.dir, `inuse.${process.pid}.lock`), '');
    q.age(locked.dir);
    const checkout = q.make({ workspaceArchive: archived });
    const repo = path.join(checkout.files, 'a', 'b', 'c', 'd', 'e', 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd: repo, encoding: 'utf8', timeout: 120000, stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(repo, 'unpublished.txt'), 'synthetic work');
    git('add', 'unpublished.txt'); git('commit', '-qm', 'Synthetic unpublished work');
    assert.match(git('rev-list', '--all', '--not', '--remotes'), /[a-f0-9]{40}/);
    q.age(checkout.dir);
    const linked = q.make({ sessionArchive: archived });
    fs.writeFileSync(path.join(linked.files, '.git'), 'gitdir: synthetic-absent-checkout');
    q.age(linked.dir);
    const r = await q.run({ idle, low: true, overrides: { openFresh: (p) => openFiles.has(p) } });
    assert.deepEqual(r.log.cache, [], `no removal through ${idle ? 'idle' : 'archived'} stage`);
    for (const s of [running, automated, owner, open, recent, locked, checkout, linked]) assert.ok(fs.existsSync(s.files));
  }
});

test('archive files 2091: either unreadable table or safeguard fails closed through every removal path', async (t) => {
  const q = archivedFilesFixture(t);
  const s = q.make({ workspaceArchive: '2026-12-01T00:00:00Z' });
  for (const idle of [false, true]) {
    for (const overrides of [
      { openFresh: () => null },
      { openFresh: () => { throw new Error('unreadable open files'); } },
      { scratchHeld: () => 'checkout state unreadable' },
      { scratchHeld: () => undefined },
      { quietFor: () => NaN },
    ]) {
      const r = await q.run({ idle, low: true, overrides });
      assert.deepEqual(r.log.cache, []);
    }
  }
  q.failFind();
  assert.deepEqual((await q.run({ low: true })).log.cache, [], 'nonzero find exit is not quiet');
  q.failFind(false);
  for (const table of ['sessions', 'workspaces', 'session_automations']) {
    q.db.exec(`ALTER TABLE ${table} RENAME TO saved_${table}`);
    for (const dry of [false, true]) {
      const r = await q.run({ dry, low: true });
      assert.deepEqual(r.log.cache, [], `${table} unreadable retains files, images and whole session`);
      assert.equal(r.result.reclaimedBytes, 0);
    }
    q.db.exec(`ALTER TABLE saved_${table} RENAME TO ${table}`);
  }
  assert.ok(fs.existsSync(s.files));
});

test('archive files 2091: unknown archive dates, running state, open files and checkout reads retain data', async (t) => {
  const q = archivedFilesFixture(t), archive = '2026-12-01T00:00:00Z';
  const malformedWorkspace = q.make({ workspaceArchive: 'not a date' });
  const malformedSession = q.make({ sessionArchive: '', workspaceArchive: archive });
  const unknownRunning = q.make({ workspaceArchive: archive, running: null });
  const unreadable = q.make({ workspaceArchive: archive }), boundary = q.make({ workspaceArchive: archive });
  const orphan = q.make({ workspaceArchive: archive }), unknownLock = q.make({ workspaceArchive: archive });
  q.db.prepare('DELETE FROM sessions WHERE id = ?').run(orphan.id);
  fs.writeFileSync(path.join(unknownLock.dir, 'inuse.unknown.lock'), '');
  q.age(unknownLock.dir);
  fs.utimesSync(path.join(boundary.files, 'note.txt'), new Date(Date.now() - 72 * 3600000 + 60000), new Date(Date.now() - 72 * 3600000 + 60000));
  const read = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (p, ...args) => {
    if (p === unreadable.files && args[0]?.withFileTypes) throw Object.assign(new Error('synthetic unreadable checkout'), { code: 'EACCES' });
    return read(p, ...args);
  });
  assert.deepEqual((await q.run({ low: true })).log.cache, []);
  q.age(orphan.dir, new Date(Date.now() - 20 * DAY));
  for (const safe of [true, false]) assert.deepEqual((await q.run({ low: true, safe })).log.cache, [], 'a workspace whose session row is gone keeps the whole folder too');
  for (const s of [malformedWorkspace, malformedSession, unknownRunning, unreadable, boundary, orphan, unknownLock]) assert.ok(fs.existsSync(s.files));
  q.db.exec('ALTER TABLE workspaces RENAME COLUMN archived_at TO unknown_archive');
  assert.deepEqual((await q.run({ low: true })).log.cache, [], 'an unreadable archive column is not an empty archive table');
  q.db.exec('ALTER TABLE workspaces RENAME COLUMN unknown_archive TO archived_at');
  q.db.exec('ALTER TABLE sessions RENAME COLUMN is_running TO unknown_running');
  assert.deepEqual((await q.run({ low: true })).log.cache, [], 'the running query must be readable');
});

test('archive files 2091: both stages recheck archive, running, automation and checkout after sizing', async (t) => {
  const q = archivedFilesFixture(t), archive = '2026-12-01T00:00:00Z';
  for (const idle of [false, true]) {
    for (const kind of ['unarchive', 'running', 'automation', 'checkout']) {
      const s = q.make({ workspaceArchive: archive });
      const r = await q.run({ idle, change: (p) => {
        if (p !== s.files) return;
        if (kind === 'unarchive') q.db.prepare('UPDATE workspaces SET archived_at = NULL WHERE session_id = ?').run(s.id);
        if (kind === 'running') q.db.prepare('UPDATE sessions SET is_running = 1 WHERE id = ?').run(s.id);
        if (kind === 'automation') q.db.prepare('INSERT INTO session_automations VALUES (?, NULL)').run(s.id);
        if (kind === 'checkout') { fs.writeFileSync(path.join(s.files, '.git'), 'gitdir: synthetic'); q.age(s.dir); }
      } });
      assert.deepEqual(r.log.cache, [], `${kind} changed after enumeration, before ${idle ? 'idle' : 'archived'} removal`);
      assert.ok(fs.existsSync(s.files));
    }
  }
});

test('archive files 2091: both stages retain transitions and uncertainty during the checkout walk', async (t) => {
  const q = archivedFilesFixture(t), archive = '2026-12-01T00:00:00Z', openFiles = new Set();
  for (const idle of [false, true]) {
    for (const kind of ['unarchive', 'running', 'automation', 'open', 'write', 'unreadable']) {
      const s = q.make({ workspaceArchive: archive });
      const r = await q.run({ idle, overrides: {
        openFresh: (p) => openFiles.has(p),
        scratchHeld: (candidate) => {
          const held = q.real.scratchHeld(candidate);
          if (candidate.files !== s.files || held) return held;
          if (kind === 'unarchive') q.db.prepare('UPDATE workspaces SET archived_at = NULL WHERE session_id = ?').run(s.id);
          if (kind === 'running') q.db.prepare('UPDATE sessions SET is_running = 1 WHERE id = ?').run(s.id);
          if (kind === 'automation') q.db.prepare('INSERT INTO session_automations VALUES (?, NULL)').run(s.id);
          if (kind === 'open') openFiles.add(s.files);
          if (kind === 'write') fs.writeFileSync(path.join(s.files, 'note.txt'), 'synthetic new work');
          if (kind === 'unreadable') q.db.exec('ALTER TABLE workspaces RENAME TO saved_workspaces');
          return null;
        },
      } });
      if (kind === 'unreadable') {
        q.db.exec('ALTER TABLE saved_workspaces RENAME TO workspaces');
        q.db.prepare('UPDATE sessions SET is_running = 1 WHERE id = ?').run(s.id);
      }
      assert.deepEqual(r.log.cache, [], `${kind} during the last walk must retain ${idle ? 'idle' : 'archived'} scratch`);
      assert.ok(fs.existsSync(s.files));
    }
  }
});

test('retention: old gh cache entries go and fresh ones stay (the dep lists only old ones)', async () => {
  const { d, log } = fake({ freeGib: 600, ghOld: [{ path: '/h/.cache/gh/0a/old1', size: GIB }, { path: '/h/.cache/gh/ff/old2', size: GIB }] });
  const r = await pass({}, d);
  assert.deepEqual(log.cache, ['/h/.cache/gh/0a/old1', '/h/.cache/gh/ff/old2']);
  assert.equal(r.reclaimedBytes, 2 * GIB);
});

test('old sessions: an unlisted dead session goes after unlistedSessionQuiet (48 h); known/archived waits 14 days; listed, open, protected or recent stay', async () => {
  const s = (id, ageMs, cwd = '/private/tmp') => ({ id, dir: `/s/${id}`, changedAt: NOW - ageMs, cwd });
  const { d, log } = fake({ freeGib: 600, archived: ['arch'], live: ['listed'], openFiles: ['/s/open'], protect: ['/s/prot'] });
  const rows = await d.sessionRows();
  d.sessionRows = async () => ({ ...rows, running: new Set(), auto: new Set(['auto']) });
  d.oldSessions = () => [s('headless', 4 * DAY), s('tmpdir', 4 * DAY, '/var/folders/x/T/eval'), s('arch', 4 * DAY), s('listed', 20 * DAY), s('auto', 20 * DAY, '/tmp'),
    s('code', 4 * DAY, '/Users/x/code/repo'), s('nocwd', 3 * DAY, ''), s('fresh', DAY, '/Users/x/code/repo'), s('open', 4 * DAY), s('prot', 4 * DAY),
    s('ancient', 15 * DAY, '/Users/x/code/repo')];
  const r = await pass({}, d);
  assert.deepEqual(log.cache, ['/s/headless', '/s/tmpdir', '/s/code', '/s/nocwd', '/s/ancient']);
  assert.deepEqual(r.keeps['old session'], { 'the app still lists it': 2, 'changed within 14 days': 1, 'changed within 48 h': 1, 'a process has it open': 1, 'it is protected': 1 });
  log.cache.length = 0;
  d.openSnapshot = () => (p) => p === '/s/tmpdir';
  await pass({ force: true }, d);
  assert.deepEqual(log.cache, ['/s/headless', '/s/code', '/s/nocwd', '/s/open', '/s/ancient'], 'the lsof snapshot decides what is open');
  // Raising unlistedSessionQuiet past 72 h keeps non-temp unlisted sessions longer while temp-cwd headless runs still go at 72 h.
  log.cache.length = 0;
  delete d.openSnapshot;
  await pass({ force: true, t: { unlistedSessionQuiet: 7 * DAY } }, d);
  assert.deepEqual(log.cache, ['/s/headless', '/s/tmpdir', '/s/ancient']);
});

test('diskPruneSettings: defaults, host overrides, and non-positive values keep defaults', () => {
  assert.deepEqual(diskPruneSettings(), { hygiene: diskPruneSettings().hygiene });
  const s = diskPruneSettings({ floor_gib: 310, keep_unsaved: true, safe_mode: true, unlisted_session_quiet_hours: 36, prune_worktree_pools: true, hygiene: { branch_gh_lookups: 12 } });
  assert.equal(s.floor, 310 * GIB);
  assert.equal(s.keepUnsaved, true);
  assert.equal(s.safeMode, true);
  assert.equal(s.unlistedSessionQuiet, 36 * 3600000);
  assert.equal(s.pruneWorktreePools, true);
  assert.equal(s.hygiene.branchGhLookups, 12);
  const bad = diskPruneSettings({ floor_gib: 0, unlisted_session_quiet_hours: -5 });
  assert.equal('floor' in bad, false);
  assert.equal('unlistedSessionQuiet' in bad, false);
});

test('real oldSessions: excludes folders holding a git checkout, AgentBundles/vault, live inuse lock, or entries newer than cutoff', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-unlisted-'));
  try {
    const ss = path.join(root, '.copilot', 'session-state');
    const old = new Date(Date.now() - 3 * DAY);
    const fresh = new Date(Date.now() - 12 * 3600000);
    const mk = (n, files, at = old) => {
      const id = `00000000-0000-0000-0000-00000000002${n}`, dir = path.join(ss, id);
      for (const f of files) { const p = path.join(dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); fs.utimesSync(p, at, at); }
      fs.utimesSync(dir, at, at);
      return id;
    };
    const deadPid = spawnSync('true').pid;
    const reclaimable = mk(1, ['events.jsonl', `inuse.${deadPid}.lock`]);
    const withGit = mk(2, ['files/repo/.git/HEAD']);
    const withBundle = mk(3, ['files/AgentBundles/save.bundle']);
    const withVault = mk(4, ['files/vault/note.md']);
    const withLivePid = mk(5, ['events.jsonl', `inuse.${process.pid}.lock`]);
    const tooYoung = mk(6, ['events.jsonl'], fresh);
    const got = realDiskDeps({ home: root }).oldSessions(Date.now() - DP.unlistedSessionQuiet).map((x) => x.id);
    assert.deepEqual(got, [reclaimable]);
    void [withGit, withBundle, withVault, withLivePid, tooYoung];
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Cargo's tag, which its store of downloaded crates has too; only a target also has `.rustc_info.json`.
const CARGO_TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n';
test('standalone Cargo targets under ~/code: reclaimed with CACHEDIR.TAG and no .git (24 h in safe mode, 2 h otherwise); .git, no tag, open, launchd or recent stay', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-cargo-')));
  try {
    const code = path.join(root, 'code');
    const mk = (name, files, ageMs) => {
      const dir = path.join(code, name);
      for (const f of files) { const p = path.join(dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); if (f === 'CACHEDIR.TAG') fs.writeFileSync(path.join(path.dirname(p), '.rustc_info.json'), '{}'); }
      const t = new Date(Date.now() - ageMs);
      const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); fs.utimesSync(p, t, t); } fs.utimesSync(d, t, t); };
      walk(dir);
      return dir;
    };
    const oldTarget = mk('foo-target', ['CACHEDIR.TAG', 'debug/app'], 30 * 3600000);
    const midTarget = mk('mid-target', ['CACHEDIR.TAG', 'debug/app'], 12 * 3600000);
    const freshTarget = mk('fresh-target', ['CACHEDIR.TAG', 'debug/app'], 3600000);
    const openTarget = mk('open-target', ['CACHEDIR.TAG', 'debug/app'], 30 * 3600000);
    const launchdTarget = mk('launchd-target', ['CACHEDIR.TAG', 'debug/app'], 30 * 3600000);
    const buildingTarget = mk('building-target', ['CACHEDIR.TAG', 'debug/app'], 30 * 3600000);
    const gitTarget = mk('withgit-target', ['CACHEDIR.TAG', '.git/HEAD'], 30 * 3600000);
    const nestedGit = mk('nestedgit-target', ['CACHEDIR.TAG', 'sub/.git'], 30 * 3600000);
    const noTag = mk('notag-target', ['debug/app'], 30 * 3600000);
    const crateDir = mk('crate-target', ['CACHEDIR.TAG', 'Cargo.toml'], 30 * 3600000);

    const discovered = standaloneCargoTargetsIn(code).map((x) => path.basename(x.dir)).sort();
    assert.deepEqual(discovered, ['building-target', 'foo-target', 'fresh-target', 'launchd-target', 'mid-target', 'open-target']);
    void [gitTarget, nestedGit, noTag, crateDir];

    const real = realDiskDeps({ home: root, state: path.join(root, 'st'), extraProtected: [launchdTarget], openFresh: (p) => p === openTarget, laneRoots: [] });
    const removed = [];
    const deps = {
      ...real, usage: () => ({ pct: 50, free: 600 * GIB, size: 1000 * GIB }), tell: async () => {}, readState: () => ({}), writeState: () => {},
      sessionRows: async () => null, load: async () => {}, open: (p) => p === openTarget,
      buildCommands: () => [`/usr/bin/cargo build --target-dir ${buildingTarget}`],
      caches: () => [], scratch: () => [], junk: () => [], clones: () => [], worktrees: () => [], histories: () => [], leakedClones: () => [], spotlightJournals: () => [], ensureLeanHooks: () => {}, ghCacheOld: () => [], agencyLogs: () => [],
      size: () => GIB, remove: (p) => { removed.push(p); fs.rmSync(p, { recursive: true, force: true }); },
    };
    const rSafe = await pass({ t: { safeMode: true } }, deps);
    assert.deepEqual(removed, [oldTarget], 'safe mode requires 24 h quiet and reclaims only old closed unprotected standalone target');
    assert.equal(rSafe.reclaimedBytes, GIB);
    assert.ok(fs.existsSync(midTarget) && fs.existsSync(freshTarget) && fs.existsSync(openTarget) && fs.existsSync(launchdTarget) && fs.existsSync(buildingTarget) && fs.existsSync(gitTarget) && fs.existsSync(noTag));

    // In non-safe mode, the 6 h buildOutputQuiet reclaims midTarget (12 h old) while freshTarget (2 h) stays.
    removed.length = 0;
    await pass({ force: true, t: { safeMode: false } }, deps);
    assert.deepEqual(removed, [midTarget]);
    assert.ok(fs.existsSync(freshTarget));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('standalone Cargo targets go wherever agents keep work, and nothing beside them; other tools\' caches, checkouts and personal folders are left alone', async () => {
  const f = linkedBuilds();
  try {
    const at = (...p) => path.join(f.home, ...p);
    const target = (...p) => { const dir = at(...p); f.put(path.join(dir, 'CACHEDIR.TAG'), CARGO_TAG); f.put(path.join(dir, '.rustc_info.json'), '{}'); f.put(path.join(dir, 'debug', 'app')); f.age(dir); return dir; };
    const idle = [target('home-target'), target('scratch', 'top-target'), target('scratch', 'job', 'target'), target('scratch', 'job', 'target-main'), target('code', 'job', 'target'), target('.local', 'state', 'tool', 'work', 'target')];
    const beside = ['notes.md', 'run.sh', 'results/out.json'].map((n) => { const p = at('scratch', 'job', n); f.put(p); return p; });
    const recent = target('scratch', 'recent', 'target'); f.put(path.join(recent, 'debug', 'new'));
    const open = target('scratch', 'open', 'target'), launchd = target('scratch', 'launchd', 'target'), fromJobs = ['shell', 'quoted', 'dir', 'up/deep', 'cd', 'env'].map((n) => target('scratch', n, 'target'));
    const job = (name, ...args) => f.put(at('Library', 'LaunchAgents', `${name}.plist`), `<plist><dict><key>ProgramArguments</key><array>${args.map((a) => `<string>${a}</string>`).join('')}</array><key>StartInterval</key><integer>3600</integer></dict></plist>`);
    // An argument that starts with /tmp/<name> protects all of that folder, and on Linux this whole home is in one.
    job('home', '/usr/bin/true', '~'); job('direct', '/bin/sh', '-c', `exec ${launchd}/release/daemon`); for (const [name, command] of Object.entries({
      shell: 'cd / &amp;&amp; exec $HOME/scratch/shell/target/release/daemon', quoted: 'exec &quot;$HOME&quot;/scratch/quoted/target/release/daemon', dir: 'cd ~/scratch/dir; ./run.sh',
      up: 'cd ~/scratch/up &amp;&amp; ./deep/target/release/daemon', cd: 'cd ~/scratch/cd/target &amp;&amp; ./release/daemon', env: 'CARGO_TARGET_DIR=$HOME/scratch/env/target cargo run',
    })) job(name, '/bin/sh', '-c', command);
    const crates = at('scratch', 'job', 'cargo-home', 'registry'); f.put(path.join(crates, 'CACHEDIR.TAG'), CARGO_TAG); f.put(path.join(crates, 'src', 'a.rs')); f.age(crates);
    const shared = target('scratch', 'shared-target'); f.put(at('.cargo', 'config.toml'), `[build]\ntarget-dir = "${shared}"\n`);
    const venv = at('scratch', 'job', 'venv'); f.put(path.join(venv, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55'); f.put(path.join(venv, 'pyvenv.cfg')); f.age(venv);
    f.put(at('scratch', 'clone', '.git', 'HEAD'));
    const stay = [recent, open, launchd, ...fromJobs, crates, shared, venv, target('scratch', 'clone', 'target-main'), target('Documents', 'target'), target('scratch', 'AgentBundles', 'target'), ...beside];
    const linked = target('scratch', 'linked-target'), checkout = at('scratch', 'holder'); f.put(path.join(checkout, '.git', 'HEAD')); f.put(path.join(checkout, 'Cargo.toml')); fs.symlinkSync(linked, path.join(checkout, 'target'));
    const real = realDiskDeps({ home: f.home, state: at('st'), laneRoots: [], sharedTmp: at('tmp') });
    const { sweepBuildOutput } = await import('../src/disk-prune.mjs'), kept = new Map();
    const r = sweepBuildOutput({ t: { ...DP, folderOnly: true }, deps: { ...real, buildCommands: () => [], sessionScratch: null }, dry: false, out: () => {}, keep: (_, why, dir) => kept.set(dir, why), isOpen: (d) => d === open });
    assert.deepEqual(r.removed.map((x) => x.dir).sort(), idle.sort());
    for (const p of idle) assert.ok(!fs.existsSync(p), p);
    for (const p of [...stay, linked]) assert.ok(fs.existsSync(p), p);
    assert.match(kept.get(recent), /changed within/); assert.match(kept.get(open), /has it open/); assert.match(kept.get(launchd), /launchd/); for (const d of fromJobs) assert.match(kept.get(d) || '', /launchd/, d);
    assert.equal(kept.get(linked), 'git does not ignore it', 'judged as the build of the checkout that links to it');
    target('scratch', 'again', 'target'); target('home-target'); target('code', 'again-target'); f.put(at('.git', 'HEAD'));
    assert.deepEqual(real.buildOutputs().filter((x) => x.standalone), [], 'with home itself a checkout, each of them is inside one');
  } finally { f.done(); }
});

test('a Rust build in a session\'s files/ goes like any other standalone one, and nothing else in the session does (#2163)', async () => {
  const f = linkedBuilds();
  try {
    const S = path.join(f.home, '.copilot', 'session-state'), at = (...p) => path.join(S, ...p), day = new Date(Date.now() - 25 * 3600000);
    const target = (...p) => { const dir = at(...p); f.put(path.join(dir, 'CACHEDIR.TAG'), CARGO_TAG); f.put(path.join(dir, '.rustc_info.json'), '{}'); f.put(path.join(dir, 'debug', 'app')); f.age(dir, day); return dir; };
    const idle = [target('one', 'files', 'rust-out'), target('two', 'files', 'target'), target('two', 'files', 'cold', 'target')];
    const beside = [['one', 'events.jsonl'], ['one', 'files', 'report.md'], ['two', 'files', 'cold', 'app']].map((p) => { const d = at(...p); f.put(d); f.age(d, day); return d; });
    const recent = target('three', 'files', 'target'); f.put(path.join(recent, 'debug', 'new'));
    const open = target('four', 'files', 'target'), building = target('five', 'files', 'target'), history = target('one', 'checkpoints', 'target');
    const venv = at('one', 'files', 'venv'); f.put(path.join(venv, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55'); f.put(path.join(venv, 'pyvenv.cfg')); f.age(venv, day);
    f.put(at('six', 'files', 'clone', '.git', 'HEAD')); const inClone = target('six', 'files', 'clone', 'target-main');
    const elsewhere = path.join(f.home, 'elsewhere'); f.put(path.join(elsewhere, 'x')); fs.mkdirSync(at('seven')); fs.symlinkSync(elsewhere, at('seven', 'files')); f.put(at('loose-file'));
    f.put(at('locked', 'files', 'x')); fs.chmodSync(at('locked'), 0);
    const real = realDiskDeps({ home: f.home, state: path.join(f.home, 'st'), laneRoots: [], sharedTmp: path.join(f.home, 'tmp') });
    assert.ok(!real.buildOutputs().some((x) => x.dir.startsWith(at('seven'))), 'and a folder that can\'t be read stops nothing');
    const { sweepBuildOutput } = await import('../src/disk-prune.mjs'), kept = new Map();
    const sweep = (t) => sweepBuildOutput({ t: { ...DP, ...t }, deps: { ...real, buildCommands: () => [`rustc --out-dir ${building}/debug`], sessionScratch: null }, dry: false, out: () => {}, keep: (_, why, dir) => kept.set(dir, why), isOpen: (d) => d === open }).removed.map((x) => x.dir).sort();
    assert.deepEqual(sweep({ safeMode: true }), idle.sort());
    for (const p of [...beside, recent, open, building, history, venv, inClone]) assert.ok(fs.existsSync(p), p);
    assert.match(kept.get(recent), /changed within 24 h/); assert.match(kept.get(open), /has it open/); assert.match(kept.get(building), /a build is running in it/);
  } finally { try { fs.chmodSync(path.join(f.home, '.copilot', 'session-state', 'locked'), 0o700); } catch { /* not made yet */ } f.done(); }
});

test('dead-PID .seeding- and .gone- temp dirs under ~/.cache/tandem-engine-target are reclaimed even in safe mode; live-PID, open and normal wt-* stay', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-seed-')));
  try {
    const cache = path.join(root, '.cache', 'tandem-engine-target');
    const deadPid = spawnSync('true').pid;
    const names = [
      `.seeding-${deadPid}-1`,
      `.gone-${deadPid}-2`,
      `wt-abcdef1234.seeding-${deadPid}-3`,
      `wt-abcdef1234.gone-${deadPid}`,
      `.seeding-${deadPid}-open`,
      `.seeding-${process.pid}-live`,
      `wt-abcdef1234.seeding-${process.pid}-live`,
      'wt-abcdef1234',
    ];
    for (const n of names) fs.mkdirSync(path.join(cache, n), { recursive: true });
    const openDir = path.join(cache, `.seeding-${deadPid}-open`);

    const found = tandemCacheTempsIn(cache);
    assert.equal(found.some((x) => path.basename(x.dir) === 'wt-abcdef1234'), false);
    assert.equal(found.find((x) => path.basename(x.dir) === `.seeding-${deadPid}-1`).alive, false);
    assert.equal(found.find((x) => path.basename(x.dir) === `.seeding-${process.pid}-live`).alive, true);

    const real = realDiskDeps({ home: root, state: path.join(root, 'st'), openFresh: (p) => p === openDir, laneRoots: [] });
    const removed = [];
    const deps = {
      ...real, usage: () => ({ pct: 50, free: 600 * GIB, size: 1000 * GIB }), tell: async () => {}, readState: () => ({}), writeState: () => {},
      sessionRows: async () => null, load: async () => {}, open: (p) => p === openDir, buildOutputs: () => [],
      caches: () => [], scratch: () => [], junk: () => [], clones: () => [], worktrees: () => [], histories: () => [], leakedClones: () => [], spotlightJournals: () => [], ensureLeanHooks: () => {}, ghCacheOld: () => [], agencyLogs: () => [],
      size: () => GIB, remove: (p) => { removed.push(path.basename(p)); fs.rmSync(p, { recursive: true, force: true }); },
    };
    const r = await pass({ t: { safeMode: true } }, deps);
    assert.deepEqual(removed.sort(), [`.gone-${deadPid}-2`, `.seeding-${deadPid}-1`, `wt-abcdef1234.gone-${deadPid}`, `wt-abcdef1234.seeding-${deadPid}-3`]);
    assert.equal(r.reclaimedBytes, 4 * GIB);
    assert.ok(fs.existsSync(openDir), 'open dead-PID dir stays');
    assert.ok(fs.existsSync(path.join(cache, `.seeding-${process.pid}-live`)), 'live-PID dir stays');
    assert.ok(fs.existsSync(path.join(cache, `wt-abcdef1234.seeding-${process.pid}-live`)), 'live-PID wt-*.seeding dir stays');
    assert.ok(fs.existsSync(path.join(cache, 'wt-abcdef1234')), 'normal wt-* target stays');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('real ghCacheOld and archivedScratch read a synthetic home', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-ret-'));
  const id = '11111111-2222-3333-4444-555555555555';
  fs.mkdirSync(path.join(home, '.cache/gh/0a'), { recursive: true });
  fs.mkdirSync(path.join(home, '.copilot/session-state', id, 'files'), { recursive: true });
  fs.writeFileSync(path.join(home, '.copilot/session-state', id, 'events.jsonl'), 'x');
  const oldF = path.join(home, '.cache/gh/0a/old'), newF = path.join(home, '.cache/gh/0a/new');
  fs.writeFileSync(oldF, 'o'); fs.writeFileSync(newF, 'n');
  const past = new Date(Date.now() - 3 * DAY); fs.utimesSync(oldF, past, past);
  const deps = realDiskDeps({ home, state: path.join(home, 'st') });
  assert.deepEqual(deps.ghCacheOld(Date.now() - DAY).map((e) => e.path), [oldF]);
  assert.equal(deps.archivedScratch(id).files, path.join(home, '.copilot/session-state', id, 'files'));
  assert.equal(deps.archivedScratch('../etc'), null);
  fs.rmSync(home, { recursive: true, force: true });
});

test('landed worktrees: removed only when clean, quiet, idle, unused and landed; reasons are counted and the total is reported', async () => {
  const { d, log } = fake({
    freeGib: 60,
    landed: {
      '/c/a': { why: 'in origin/main' }, '/c/dirty': { dirty: true }, '/c/recent': {}, '/c/open': { open: true },
      '/c/unlanded': { why: null }, '/c/app': { why: 'in origin/main' }, '/c/launchd': { why: 'in origin/main' },
    },
    used: ['/c/app'], protect: ['/c/launchd'], cloneAge: { '/c/recent': 3600000 },
  });
  const r = await pass({}, d);
  assert.deepEqual(log.landed, ['/c/a']);
  assert.equal(r.reclaimed.landedBytes, 2 * GIB);
  assert.deepEqual(r.keeps['landed worktrees'], {
    'it has uncommitted or untracked changes': 1, 'something in it changed in the last 24 hours': 1, 'a running process has it open': 1,
    'its work has not landed on the default branch': 1, 'an unarchived app session uses it': 1, 'launchd or Housesitter runs from it': 1,
  });
  assert.match(log.told.join('\n'), /1 landed worktree\(s\) \(2\.0 GiB\)/);
});

test('landed worktrees: a dry run removes nothing; Tandem\'s keepers and the app\'s folder are off limits unless opted in', async () => {
  const { d, log } = fake({ freeGib: 60, landed: { '/c/a': { why: 'in origin/main' } } });
  const r = await pass({ dry_run: true }, d);
  assert.deepEqual(log.landed || [], []);
  assert.equal(r.reclaimed.landedBytes, 2 * GIB);
  assert.ok(isOffLimits('/h/code/tandem-wt.noindex/x', '/h/.copilot/copilot-worktrees'));
  assert.ok(isOffLimits('/h/.copilot/copilot-worktrees/r/n', '/h/.copilot/copilot-worktrees'));
  assert.ok(isOffLimits('/h/Library/Application Support/housesitter/releases/shepherd/abc', '/h/.copilot/copilot-worktrees'));
  assert.ok(!isOffLimits('/h/code/CIT-pages-worktrees/x', '/h/.copilot/copilot-worktrees'));
  // Opting into worktree pools allows normal worktrees inside them while still guarding keepers, prewarms, roots, AgentBundles, vaults and releases.
  assert.ok(!isOffLimits('/h/code/tandem-wt.noindex/agent-1', '/h/.copilot/copilot-worktrees', { includePools: true }));
  assert.ok(!isOffLimits('/h/.copilot/copilot-worktrees/r/agent-1', '/h/.copilot/copilot-worktrees', { includePools: true }));
  assert.ok(isOffLimits('/h/code/tandem-wt.noindex/keeper-1', '/h/.copilot/copilot-worktrees', { includePools: true }));
  assert.ok(isOffLimits('/h/.copilot/copilot-worktrees/r/copilot-prewarm-1', '/h/.copilot/copilot-worktrees', { includePools: true }));
  assert.ok(isOffLimits('/h/.copilot/copilot-worktrees', '/h/.copilot/copilot-worktrees', { includePools: true }));
  assert.ok(isOffLimits('/h/code/tandem-wt.noindex', '/h/.copilot/copilot-worktrees', { includePools: true }));
  assert.ok(isOffLimits('/h/AgentBundles/wt', '/h/.copilot/copilot-worktrees', { includePools: true }));
  assert.ok(isOffLimits('/h/Library/Application Support/housesitter/releases/shepherd/abc', '/h/.copilot/copilot-worktrees', { includePools: true }));
});

test('real landed worktrees with pruneWorktreePools: squash-merged PR worktrees in tandem-wt and copilot-worktrees go; dirty, active-app, keeper, prewarm, reusable-pool and open-PR stay', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-pool-')));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', cwd, ...a], { encoding: 'utf8' });
  try {
    const origin = path.join(root, 'origin.git'), main = path.join(root, 'code', 'repo');
    fs.mkdirSync(path.join(root, 'code'));
    git(root, 'init', '-q', '--bare', '-b', 'main', origin); git(root, 'clone', '-q', origin, main);
    fs.writeFileSync(path.join(main, 'shared.txt'), 'v0\n'); git(main, 'add', '.'); git(main, 'commit', '-qm', 'init'); git(main, 'push', '-q', 'origin', 'main');
    git(main, 'remote', 'set-head', 'origin', 'main');
    const mkWt = (dir, br, content) => {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      git(main, 'worktree', 'add', '-q', '-b', br, dir);
      fs.writeFileSync(path.join(dir, 'shared.txt'), content);
      git(dir, 'add', 'shared.txt'); git(dir, 'commit', '-qm', br);
      return dir;
    };
    const wtPool = path.join(root, 'code', 'tandem-wt.noindex');
    const appPool = path.join(root, '.copilot', 'copilot-worktrees', 'repo');
    const tandemMerged = mkWt(path.join(wtPool, 'agent-squash'), 'br-tandem-merged', 'squash-1\n');
    const appMerged = mkWt(path.join(appPool, 'agent-app-squash'), 'br-app-merged', 'squash-2\n');
    const dirtyWt = mkWt(path.join(wtPool, 'agent-dirty'), 'br-dirty', 'squash-3\n');
    const activeWt = mkWt(path.join(appPool, 'agent-active'), 'br-active', 'squash-4\n');
    const openPrWt = mkWt(path.join(wtPool, 'agent-openpr'), 'br-openpr', 'open-pr\n');
    const closedPrWt = mkWt(path.join(wtPool, 'agent-closedpr'), 'br-closedpr', 'closed-pr\n');
    const keeperWt = mkWt(path.join(wtPool, 'keeper-1'), 'br-keeper', 'squash-5\n');
    const prewarmWt = mkWt(path.join(appPool, 'copilot-prewarm-1'), 'br-prewarm', 'squash-6\n');
    const reusableWt = mkWt(path.join(appPool, 'reusable-1'), 'br-reusable', 'squash-7\n');

    // Main later modifies shared.txt, so neither ancestry nor file-diff matches origin/main: only MERGED PR state proves squash-merge.
    fs.writeFileSync(path.join(main, 'shared.txt'), 'later-on-main\n');
    git(main, 'add', 'shared.txt'); git(main, 'commit', '-qm', 'later commit on main'); git(main, 'push', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(dirtyWt, 'wip.txt'), 'dirty');

    const past = new Date(Date.now() - 3 * DAY);
    const age = (dir) => { const walk = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { if (e.name === '.git' && e.isDirectory()) continue; const f = path.join(p, e.name); if (e.isDirectory()) walk(f); fs.utimesSync(f, past, past); } fs.utimesSync(p, past, past); }; walk(dir); };
    for (const w of [tandemMerged, appMerged, dirtyWt, activeWt, openPrWt, closedPrWt, keeperWt, prewarmWt, reusableWt]) age(w);
    ageGitData(main, past);

    const prsByBranch = {
      'br-tandem-merged': [{ number: 101, state: 'MERGED', headRefOid: git(tandemMerged, 'rev-parse', 'HEAD').trim() }],
      'br-app-merged': [{ number: 102, state: 'MERGED', headRefOid: git(appMerged, 'rev-parse', 'HEAD').trim() }],
      'br-dirty': [{ number: 103, state: 'MERGED', headRefOid: git(dirtyWt, 'rev-parse', 'HEAD').trim() }],
      'br-active': [{ number: 104, state: 'MERGED', headRefOid: git(activeWt, 'rev-parse', 'HEAD').trim() }],
      'br-openpr': [{ number: 105, state: 'OPEN', headRefOid: git(openPrWt, 'rev-parse', 'HEAD').trim() }, { number: 100, state: 'MERGED', headRefOid: git(openPrWt, 'rev-parse', 'HEAD').trim() }],
      'br-closedpr': [{ number: 106, state: 'CLOSED', headRefOid: git(closedPrWt, 'rev-parse', 'HEAD').trim() }],
      'br-keeper': [{ number: 107, state: 'MERGED', headRefOid: git(keeperWt, 'rev-parse', 'HEAD').trim() }],
      'br-prewarm': [{ number: 108, state: 'MERGED', headRefOid: git(prewarmWt, 'rev-parse', 'HEAD').trim() }],
      'br-reusable': [{ number: 109, state: 'MERGED', headRefOid: git(reusableWt, 'rev-parse', 'HEAD').trim() }],
    };
    fs.writeFileSync(path.join(root, 'prs.json'), JSON.stringify(prsByBranch));
    const gh = path.join(root, 'gh');
    fs.writeFileSync(gh, `#!/bin/sh\nbranch=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "--head" ]; then branch="$2"; shift 2; else shift; fi; done\nnode -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(JSON.stringify(d[process.argv[2]]||[]));' "${path.join(root, 'prs.json')}" "$branch"\n`, { mode: 0o755 });

    const real = realDiskDeps({ home: root, state: path.join(root, 'st'), ghPath: gh, extraProtected: [main], laneRoots: [] });
    const deps = {
      ...real, usage: () => ({ pct: 90, free: 10 * GIB, size: 926 * GIB }), tell: async () => {}, readState: () => ({}), writeState: () => {},
      sessionRows: async () => null, load: async () => {}, open: () => false,
      appWorktrees: () => new Set([activeWt]),
      inReusablePool: (d) => d === reusableWt,
      caches: () => [], scratch: () => [], junk: () => [], clones: () => [], worktrees: () => [], histories: () => [], leakedClones: () => [], buildOutputs: () => [], tandemCacheTemps: () => [], spotlightJournals: () => [], ensureLeanHooks: () => {}, ghCacheOld: () => [], agencyLogs: () => [], size: () => 0,
    };
    const r = await pass({ force: true, t: { pruneWorktreePools: true } }, deps);
    assert.deepEqual(r.reclaimed.landed.map((x) => x.dir).sort(), [appMerged, tandemMerged].sort());
    assert.ok(!fs.existsSync(tandemMerged) && !fs.existsSync(appMerged));
    for (const keepWt of [dirtyWt, activeWt, openPrWt, closedPrWt, keeperWt, prewarmWt, reusableWt]) assert.ok(fs.existsSync(keepWt), `${keepWt} must stay`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('real landed worktrees: squash-merged goes; unpushed, dirty, recent, tandem-wt and copilot-worktrees stay', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { execFileSync } = await import('node:child_process');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-lw-')));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', cwd, ...a], { encoding: 'utf8' });
  const origin = path.join(root, 'origin.git'), main = path.join(root, 'code', 'repo');
  fs.mkdirSync(path.join(root, 'code'));
  git(root, 'init', '-q', '--bare', '-b', 'main', origin); git(root, 'clone', '-q', origin, main);
  fs.writeFileSync(path.join(main, 'a'), '1'); git(main, 'add', 'a'); git(main, 'commit', '-qm', 'a'); git(main, 'push', '-q', 'origin', 'main');
  git(main, 'remote', 'set-head', 'origin', 'main');
  const wt = (dir, br, file, body) => {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(main, 'worktree', 'add', '-q', '-b', br, dir);
    if (file) { fs.writeFileSync(path.join(dir, file), body); git(dir, 'add', file); git(dir, 'commit', '-qm', br); }
    return dir;
  };
  const wts = path.join(root, 'code', 'repo-worktrees');
  const squash = wt(path.join(wts, 'squash'), 'squash', 'x', 'same');
  const merged = wt(path.join(wts, 'pr'), 'pr', 'p', 'pr-content');
  const unpushed = wt(path.join(wts, 'unpushed'), 'unpushed', 'y', 'mine');
  const dirty = wt(path.join(wts, 'dirty'), 'dirty', 'z', 'zz');
  const recent = wt(path.join(wts, 'recent'), 'recent', 'r', 'rr');
  const tandem = wt(path.join(root, 'code', 'tandem-wt.noindex', 'k'), 'k', 'k', 'kk');
  const app = wt(path.join(root, '.copilot', 'copilot-worktrees', 'repo', 'n'), 'n', 'n', 'nn');
  // The squash merge: main gets the same content in a new commit, so HEAD is not its ancestor.
  fs.writeFileSync(path.join(main, 'x'), 'same'); git(main, 'add', 'x'); git(main, 'commit', '-qm', 'squash merge (#1)'); git(main, 'push', '-q', 'origin', 'main');
  for (const w of [squash, merged, unpushed, dirty, tandem, app, recent]) git(w, 'push', '-q', ...(w === unpushed ? ['--dry-run'] : []), 'origin', `${path.basename(w) === 'pr' ? 'pr' : 'HEAD'}`.replace('HEAD', `HEAD:refs/heads/keep-${path.basename(w)}`));
  fs.writeFileSync(path.join(dirty, 'untracked'), 'u');
  const old = (dir) => { const past = new Date(Date.now() - 3 * DAY); const walk = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { if (e.name === '.git' && e.isDirectory()) continue; const f = path.join(p, e.name); if (e.isDirectory()) walk(f); fs.utimesSync(f, past, past); } fs.utimesSync(p, past, past); }; walk(dir); };
  for (const w of [squash, merged, unpushed, dirty, tandem, app]) old(w);
  ageGitData(main, new Date(Date.now() - 3 * DAY));
  fs.writeFileSync(path.join(wts, 'recent', 'now'), 'n');
  const gh = path.join(root, 'gh'); fs.writeFileSync(gh, '#!/bin/sh\ncat "$(dirname "$0")/pr.json"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'pr.json'), JSON.stringify([{ number: 7, headRefOid: git(merged, 'rev-parse', 'HEAD').trim() }]));
  const real = realDiskDeps({ home: root, state: path.join(root, 'st'), ghPath: gh, extraProtected: [main] });
  const log = [];
  const deps = {
    ...real, usage: () => ({ pct: 90, free: 10 * GIB, size: 926 * GIB }), tell: async () => {}, readState: () => ({}), writeState: () => {},
    sessionRows: async () => null, load: async () => {}, open: () => false, appWorktrees: () => new Set(),
    caches: () => [], scratch: () => [], junk: () => [], clones: () => [], worktrees: () => [], histories: () => [], leakedClones: () => [], buildOutputs: () => [], ensureLeanHooks: () => {},
    ghCacheOld: () => [], size: () => 0,
  };
  const r = await pass({ force: true }, deps, (l) => log.push(l));
  const gone = [squash, merged].filter((w) => !fs.existsSync(w));
  assert.deepEqual(gone.sort(), [merged, squash].sort(), log.join('\n'));
  for (const w of [unpushed, dirty, recent, tandem, app]) assert.ok(fs.existsSync(w), `${w} must stay`);
  assert.ok(!git(main, 'worktree', 'list').includes('squash'));
  assert.ok(fs.existsSync(main), 'the protected primary clone stays, and does not shield its other worktrees');
  assert.deepEqual(r.reclaimed.landed.map((x) => x.why).sort(), ['PR #7 merged', 'every changed path matches origin/main']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('near the floor: a landed, clean worktree idle 2 h is kept when space is plentiful and removed within the margin; dirty, open and unlanded ones stay in both', async () => {
  const fsx = await import('node:fs'), osx = await import('node:os'), pathx = await import('node:path'), { execFileSync } = await import('node:child_process');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', cwd, ...a], { encoding: 'utf8' });
  const run = async (freeGib) => {
    const root = fsx.realpathSync(fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'dp-near-')));
    const origin = pathx.join(root, 'origin.git'), main = pathx.join(root, 'code', 'repo');
    fsx.mkdirSync(pathx.join(root, 'code'));
    git(root, 'init', '-q', '--bare', '-b', 'main', origin); git(root, 'clone', '-q', origin, main);
    fsx.writeFileSync(pathx.join(main, 'a'), '1'); git(main, 'add', 'a'); git(main, 'commit', '-qm', 'a'); git(main, 'push', '-q', 'origin', 'main');
    git(main, 'remote', 'set-head', 'origin', 'main');
    const wts = pathx.join(root, 'code', 'repo-worktrees');
    const mk = (name, landed) => {
      const dir = pathx.join(wts, name);
      fsx.mkdirSync(wts, { recursive: true });
      git(main, 'worktree', 'add', '-q', '-b', name, dir);
      if (!landed) { fsx.writeFileSync(pathx.join(dir, name), name); git(dir, 'add', name); git(dir, 'commit', '-qm', name); }
      return dir;
    };
    const clean = mk('clean', true), dirty = mk('dirty', true), busy = mk('busy', true), unlanded = mk('unlanded', false), fresh = mk('fresh', true);
    fsx.writeFileSync(pathx.join(dirty, 'untracked'), 'u');
    const twoHours = new Date(Date.now() - 2 * 3600000);
    for (const w of [clean, dirty, busy, unlanded]) for (const f of fsx.readdirSync(w, { withFileTypes: true })) fsx.utimesSync(pathx.join(w, f.name), twoHours, twoHours);
    for (const w of [clean, dirty, busy, unlanded]) fsx.utimesSync(w, twoHours, twoHours);
    ageGitData(main, twoHours);
    const real = realDiskDeps({ home: root, state: pathx.join(root, 'st'), ghPath: '/usr/bin/false', extraProtected: [main], laneRoots: [] });
    const deps = {
      ...real, usage: () => ({ pct: 80, free: freeGib * GIB, size: 926 * GIB }), tell: async () => {}, readState: () => ({}), writeState: () => {},
      sessionRows: async () => null, load: async () => {}, open: (x) => x === busy, appWorktrees: () => new Set(),
      caches: () => [], scratch: () => [], junk: () => [], clones: () => [], worktrees: () => [], histories: () => [], leakedClones: () => [], buildOutputs: () => [], ensureLeanHooks: () => {},
      ghCacheOld: () => [], size: () => GIB,
    };
    const r = await pass({}, deps);
    const left = [clean, dirty, busy, unlanded, fresh].filter((w) => fsx.existsSync(w)).map((w) => pathx.basename(w)).sort();
    const listed = git(main, 'worktree', 'list');
    fsx.rmSync(root, { recursive: true, force: true });
    return { r, left, listed };
  };
  // 926 GiB volume: floor 185.2 GiB, margin 46.3 GiB, so the near zone ends at 231.5 GiB.
  const plenty = await run(300);
  assert.equal(plenty.r.action, 'ok');
  assert.deepEqual(plenty.left, ['busy', 'clean', 'dirty', 'fresh', 'unlanded'], 'plentiful space: nothing is released after 2 h');
  const near = await run(187);
  assert.equal(near.r.action, 'ok');
  assert.deepEqual(near.left, ['busy', 'dirty', 'fresh', 'unlanded'], 'near the floor: only the clean landed one goes');
  assert.ok(!near.listed.includes('/clean'), 'git forgot it');
  assert.equal(near.r.reclaimedBytes, GIB);
});

test('near the floor: the 1 h gate applies only within the margin, still needs an hour of quiet, and stops once free space is back above floor + margin', async () => {
  const { d, log } = fake({ freeGib: 520, landed: { '/c/two-hours': {}, '/c/recent': {} }, cloneAge: { '/c/two-hours': 2 * 3600000, '/c/recent': 600000 } });
  const r = await pass({}, d);
  assert.deepEqual(log.landed, ['/c/two-hours']);
  assert.deepEqual(r.keeps['landed worktrees'], { 'something in it changed in the last 1 hour': 1 });
  const plenty = fake({ freeGib: 560, landed: { '/c/two-hours': {} }, cloneAge: { '/c/two-hours': 2 * 3600000 } });
  await pass({}, plenty.d);
  assert.deepEqual(plenty.log.landed || [], []);
});

test('the pass row says what went and why the rest stayed, near the floor too', async () => {
  const { d } = fake({ freeGib: 520, landed: { '/c/old': {}, '/c/dirty': { dirty: true }, '/c/recent': {} }, cloneAge: { '/c/old': 2 * 3600000, '/c/dirty': 2 * 3600000, '/c/recent': 600000 } });
  const rows = []; d.passLog = (row) => rows.push(row);
  await pass({}, d);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].landed, [{ dir: '/c/old', bytes: 2 * GIB }]);
  assert.equal(rows[0].reclaimedBytes, 2 * GIB);
  assert.deepEqual(rows[0].keeps['landed worktrees'], { 'it has uncommitted or untracked changes': 1, 'something in it changed in the last 1 hour': 1 });
  assert.equal(rows[0].free, 520 * GIB);
  assert.ok('landed worktrees (near floor)' in rows[0].phases);
  for (const k of ['quiet', 'dirty', 'landed', 'size', 'remove']) assert.ok(`landed ${k}` in rows[0].phases, k);
});

test('scheduling: a pass between hourly ones only checks free space; the retention walk runs once an hour', async () => {
  const hist = [{ id: 'arch-1', file: '/s/arch-1/events.jsonl', size: 100 * 1048576, mtime: NOW - 9 * DAY }];
  const { d, log } = fake({ freeGib: 600, hist, archived: ['arch-1'], scratchOf: { 'arch-1': { id: 'arch-1', dir: '/s/arch-1', files: '/s/arch-1/files' } } });
  const calls = { rows: 0, compress: 0, gh: 0, quiet: 0 };
  const { sessionRows, compress, ghCacheOld, quietFor } = d;
  d.sessionRows = async () => { calls.rows++; return sessionRows(); };
  d.compress = async (...a) => { calls.compress++; return compress(...a); };
  d.ghCacheOld = (...a) => { calls.gh++; return ghCacheOld(...a); };
  d.quietFor = (...a) => { calls.quiet++; return quietFor(...a); };
  let now = NOW; d.now = () => now;
  let r = await pass({}, d);
  assert.equal(r.action, 'ok');
  assert.deepEqual(calls, { rows: 2, compress: 1, gh: 1, quiet: 1 }, 'the first pass does the retention, and reads the rows again before a removal');
  assert.equal(log.state.retentionAt, NOW);
  now = NOW + 10 * 60000;
  r = await pass({}, d);
  assert.equal(r.action, 'ok');
  assert.deepEqual(calls, { rows: 2, compress: 1, gh: 1, quiet: 1 }, 'ten minutes later it walks nothing');
  assert.deepEqual(Object.keys(r.phases), [], 'and has no slow phase');
  now = NOW + 61 * 60000;
  await pass({}, d);
  assert.deepEqual(calls, { rows: 4, compress: 2, gh: 2, quiet: 2 }, 'an hour on it does the retention again');
  assert.ok(log.state.retentionAt === NOW + 61 * 60000);
  await pass({ force: true }, d);
  assert.equal(calls.rows, 6, 'a forced pass always does it');
});

test('scheduling: under the floor the reclaiming stages run before the retention, and a pass records its phases', async () => {
  const order = [];
  const { d } = fake({ freeGib: 60, caches: ['/home/.npm/_cacache'], archived: ['arch-1'], hist: [{ id: 'arch-1', file: '/s/arch-1/events.jsonl', size: 100 * 1048576, mtime: NOW - 9 * DAY }] });
  const { remove, compress } = d;
  d.remove = (p) => { order.push(`remove ${p}`); return remove(p); };
  d.compress = async (...a) => { order.push('compress'); return compress(...a); };
  const rows = [];
  d.passLog = (row) => rows.push(row);
  const r = await pass({}, d);
  assert.ok(order.indexOf('remove /home/.npm/_cacache') < order.indexOf('compress'), 'the floor action is not held up by the slow retention');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].retention, true);
  assert.ok(r.ms >= 0 && 'compress histories' in r.phases && 'caches' in r.phases);
});

test('session index: an unchanged folder is not walked again; a changed one is', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-idx-'));
  try {
    const dir = path.join(root, 'sess'); fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'events.jsonl'), 'x');
    let walks = 0; const du = () => { walks++; return 1000; };
    const find = () => { walks++; return true; };
    const first = sessionIndex();
    assert.equal(first.size('s', dir, du), 1000);
    assert.equal(first.quiet('s', dir, 1000, find), true);
    assert.equal(first.heavy('s', dir, ['files', 'images'], du), 1000);
    assert.equal(walks, 3);
    const again = sessionIndex({ data: JSON.parse(JSON.stringify(first.data())) });
    assert.equal(again.size('s', dir, du), 1000);
    assert.equal(again.quiet('s', dir, 500, find), true, 'quiet for longer is quiet for less');
    assert.equal(again.heavy('s', dir, ['files', 'images'], du), 1000);
    assert.equal(walks, 3, 'nothing was re-read');
    assert.equal(again.stats.misses, 0);
    fs.writeFileSync(path.join(dir, 'events.jsonl'), 'xyz');
    assert.equal(again.size('s', dir, du), 1000);
    assert.equal(walks, 4, 'a changed folder is walked again');
    assert.equal(again.quiet('s', dir, 500, () => { walks++; return false; }), false, 'a busy folder is asked each time');
    again.prune(new Set());
    assert.deepEqual(again.data(), {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('free space falling more than 3 GiB since the last pass measures where the bytes are at once, and the row names what grew', async () => {
  const prev = { at: NOW - 7 * 3600000, roots: { code: 100 * GIB, swap: 1 * GIB } };
  const bd = { top: [{ name: 'swap', size: 9 * GIB, grew: 8 * GIB }, { name: 'code', size: 100.5 * GIB, grew: 0.5 * GIB }, { name: 'caches', size: 5 * GIB, grew: -2 * GIB }] };
  const f = fake({ freeGib: 690, breakdown: bd }); let calls = 0; const inner = f.d.breakdown; f.d.breakdown = (p) => { calls++; assert.equal(p, prev); return inner(); };
  f.log.state = { lastFree: 700 * GIB, breakdown: prev, retentionAt: NOW };
  const rows = []; f.d.passLog = (r) => rows.push(r);
  await pass({}, f.d);
  assert.equal(calls, 1, 'measured at once, not in a day');
  assert.equal(rows[0].breakdown.why, 'free space fell');
  assert.equal(rows[0].breakdown.drop, 10 * GIB);
  assert.deepEqual(rows[0].breakdown.grew.map((x) => x.name), ['swap', 'caches'], 'only roots that moved by more than 1 GiB');
  assert.ok('breakdown (free space fell)' in rows[0].phases);
  assert.equal(f.log.state.lastFree, 690 * GIB);
  // a small fall, or a fall measured less than 6 hours ago, stays cheap
  const g = fake({ freeGib: 698, breakdown: bd }); g.d.breakdown = () => { throw new Error('should not measure'); };
  g.log.state = { lastFree: 700 * GIB, breakdown: prev, retentionAt: NOW }; g.d.passLog = (r) => rows.push(r);
  await pass({}, g.d);
  const h = fake({ freeGib: 690, breakdown: bd }); h.d.breakdown = () => { throw new Error('too soon'); };
  h.log.state = { lastFree: 700 * GIB, breakdown: { ...prev, at: NOW - 5 * 3600000 }, retentionAt: NOW };
  await pass({}, h.d);
  assert.equal(rows[1].breakdown, undefined);
});

test('a cache folder the breakdown could not size is named in the row and kept for the next breakdown', async () => {
  const prev = { at: NOW - 7 * 3600000, roots: {} };
  const f = fake({ freeGib: 690, breakdown: { top: [], stalled: ['Caches/x'] } });
  f.log.state = { lastFree: 700 * GIB, breakdown: prev, retentionAt: NOW };
  const rows = []; f.d.passLog = (r) => rows.push(r);
  await pass({}, f.d);
  assert.deepEqual(rows[0].breakdown.stalled, ['Caches/x']);
  assert.deepEqual(f.log.state.breakdown.stalled, ['Caches/x'], 'the next breakdown gives it a short timeout');
});

test('a slow decline fires the breakdown once free space is 3 GiB below the last breakdown; a rise resets nothing; spacing holds', async () => {
  const MIN = 60000, bd = { top: [{ name: 'code', size: 100 * GIB, grew: 2 * GIB }] };
  const f = fake({ freeGib: 700, breakdown: bd }); let calls = 0; const inner = f.d.breakdown; f.d.breakdown = (p) => { calls++; return inner(p); };
  f.log.state = { lastFree: 700 * GIB, breakdown: { at: NOW - 7 * 3600000, free: 700 * GIB, roots: {} }, retentionAt: NOW };
  const rows = []; f.d.passLog = (r) => rows.push(r); f.d.dataUsed = () => 759 * GIB;
  const run = async (freeGib) => { f.d.usage = () => ({ pct: 50, free: freeGib * GIB, size: 1000 * GIB }); await pass({}, f.d); };
  for (const g of [699.4, 698.8, 698.2, 697.6]) { await run(g); assert.equal(calls, 0, `${g} GiB is within 3 GiB of the last breakdown`); }
  await run(699); await run(697.2); // a rise in between resets nothing
  assert.equal(calls, 0, '2.8 GiB below');
  await run(696.9);
  assert.equal(calls, 1, 'the pass that crosses 3 GiB below the last breakdown fires');
  const row = rows.at(-1);
  assert.equal(row.breakdown.fallSince.free, 700 * GIB);
  assert.equal(row.dataUsed, 759 * GIB);
  assert.equal(f.log.state.breakdown.free, 696.9 * GIB, 'the baseline moves to this breakdown');
  await run(693); assert.equal(calls, 1, 'a new 3 GiB fall counts from the new baseline');
  // within 6 hours of the last breakdown the spacing holds
  const g = fake({ freeGib: 690, breakdown: bd }); g.d.breakdown = () => { throw new Error('too soon'); };
  g.log.state = { lastFree: 695 * GIB, breakdown: { at: NOW - 10 * MIN, free: 700 * GIB, roots: {} }, retentionAt: NOW };
  await pass({}, g.d);
});

test('a fall while the Data volume did not grow is swap: no breakdown, and the row says why', async () => {
  const bd = { top: [] };
  const f = fake({ freeGib: 680, breakdown: bd }); f.d.breakdown = () => { throw new Error('swap is not files'); };
  f.log.state = { lastFree: 700 * GIB, breakdown: { at: NOW - 7 * 3600000, free: 700 * GIB, dataUsed: 600 * GIB, roots: {} }, retentionAt: NOW };
  const rows = []; f.d.passLog = (r) => rows.push(r); f.d.dataUsed = () => 602 * GIB;
  await pass({}, f.d);
  assert.equal(rows[0].breakdown, undefined);
  assert.deepEqual(rows[0].breakdownSkipped, { drop: 20 * GIB, dataGrew: 2 * GIB });
  // the same fall with files behind it measures, and the new baseline keeps the Data volume's used space
  let calls = 0; f.d.breakdown = () => { calls++; return bd; }; f.d.dataUsed = () => 620 * GIB;
  await pass({}, f.d);
  assert.equal(calls, 1);
  assert.equal(f.log.state.breakdown.dataUsed, 620 * GIB);
});

test('a fall after a recovery fires from the peak since the last breakdown; a rise alone never fires', async () => {
  const bd = { top: [{ name: 'code', size: 100 * GIB, grew: 2 * GIB }] };
  const f = fake({ freeGib: 156, breakdown: bd }); let calls = 0; const inner = f.d.breakdown; f.d.breakdown = (p) => { calls++; return inner(p); };
  f.log.state = { lastFree: 156 * GIB, breakdown: { at: NOW - 7 * 3600000, free: 156 * GIB, roots: {} }, retentionAt: NOW };
  const rows = []; f.d.passLog = (r) => rows.push(r);
  const run = async (freeGib) => { f.d.usage = () => ({ pct: 50, free: freeGib * GIB, size: 1000 * GIB }); await pass({}, f.d); };
  await run(187); assert.equal(calls, 0, 'a rise alone never fires');
  assert.equal(f.log.state.peakFree.free, 187 * GIB);
  await run(190); await run(188); assert.equal(calls, 0);
  assert.equal(f.log.state.peakFree.free, 190 * GIB, 'the peak keeps the highest');
  await run(163);
  assert.equal(calls, 1, 'a fall from the recovery fires although 163 is above 156 - 3');
  assert.equal(rows.at(-1).breakdown.fallSince.free, 190 * GIB);
  assert.equal(f.log.state.peakFree.free, 163 * GIB, 'a breakdown restarts the peak');
});

test('a git that never answers keeps its worktree ("git did not answer"), the pass finishes, and every git runs without fsmonitor', async () => {
  const fsx = await import('node:fs'), osx = await import('node:os'), pathx = await import('node:path'), { execFileSync } = await import('node:child_process');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const root = fsx.realpathSync(fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'dp-hang-')));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', cwd, ...a], { encoding: 'utf8' });
  const origin = pathx.join(root, 'origin.git'), main = pathx.join(root, 'code', 'repo');
  fsx.mkdirSync(pathx.join(root, 'code'));
  git(root, 'init', '-q', '--bare', '-b', 'main', origin); git(root, 'clone', '-q', origin, main);
  fsx.writeFileSync(pathx.join(main, 'a'), '1'); git(main, 'add', 'a'); git(main, 'commit', '-qm', 'a'); git(main, 'push', '-q', 'origin', 'main');
  git(main, 'remote', 'set-head', 'origin', 'main');
  const wts = pathx.join(root, 'code', 'repo-worktrees');
  fsx.mkdirSync(wts);
  const hang = pathx.join(wts, 'hang'), fine = pathx.join(wts, 'fine');
  for (const w of [hang, fine]) git(main, 'worktree', 'add', '-q', '-b', pathx.basename(w), w);
  const past = new Date(Date.now() - 3 * DAY);
  for (const w of [hang, fine]) { for (const f of fsx.readdirSync(w, { withFileTypes: true })) fsx.utimesSync(pathx.join(w, f.name), past, past); fsx.utimesSync(w, past, past); }
  ageGitData(main, past);
  // A git that hangs on the one worktree, like one blocked on a dead fsmonitor daemon; every call is logged.
  const calls = pathx.join(root, 'calls.log'), wrapper = pathx.join(root, 'git');
  fsx.writeFileSync(wrapper, `#!/bin/sh\necho "$*" >> '${calls}'\ncase "$*" in *"/hang "*|*"/hang") exec sleep 30;; esac\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  const rows = [];
  const real = realDiskDeps({ home: root, state: pathx.join(root, 'st'), gitPath: wrapper, gitMs: { read: 500 }, extraProtected: [main] });
  const deps = {
    ...real, usage: () => ({ pct: 90, free: 10 * GIB, size: 926 * GIB }), tell: async () => {}, readState: () => ({}), writeState: () => {}, passLog: (r) => rows.push(r),
    sessionRows: async () => null, open: () => false, appWorktrees: () => new Set(),
    caches: () => [], scratch: () => [], junk: () => [], clones: () => [], worktrees: () => [], histories: () => [], leakedClones: () => [], buildOutputs: () => [], ensureLeanHooks: () => {},
    ghCacheOld: () => [], size: () => 0,
  };
  const t0 = Date.now();
  const r = await pass({ force: true }, deps, () => {});
  const took = Date.now() - t0;
  assert.ok(took < 15000, `the pass must not wait for the hung git (${took} ms)`);
  assert.ok(fsx.existsSync(hang), 'the worktree whose git did not answer is kept');
  assert.ok(!fsx.existsSync(fine), 'the other worktree is still judged and removed');
  assert.equal(r.keeps['landed worktrees']['git did not answer'], 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].gitTimeouts.length, 1);
  assert.match(rows[0].gitTimeouts[0].cmd, /git -C .*\/hang status --porcelain/);
  const lines = fsx.readFileSync(calls, 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.length > 3);
  for (const l of lines) assert.ok(l.startsWith('-c core.fsmonitor=false '), `fsmonitor must be off: ${l}`);
  fsx.rmSync(root, { recursive: true, force: true });
});

test('a pass that would run for ever ends at its deadline, and its row says where', async () => {
  const landed = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`/c/w${i}`, {}]));
  const { d } = fake({ freeGib: 60, landed });
  const rows = [];
  d.passLog = (r) => rows.push(r);
  d.removeLanded = (x) => { const end = Date.now() + 25; while (Date.now() < end); return true; };
  const log = [];
  const r = await pass({ force: true, t: { passDeadline: 150 } }, d, (l) => log.push(l));
  assert.ok(r.reclaimed.landed.length > 0 && r.reclaimed.landed.length < 40, `some finished, not all: ${r.reclaimed.landed.length}`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].deadline.after, 'lane build output');
  assert.equal(rows[0].landed.length, r.reclaimed.landed.length, 'what it finished is recorded');
  assert.ok(log.some((l) => /pass deadline/.test(l)));
});

// A lane pool on real temp folders: three runs, each with a nested checkout and an `engine/target` of Rust build output.
async function lanePool() {
  const { spawnSync } = await import('node:child_process');
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-lane-'));
  const work = path.join(home, '.lane', 'work');
  const put = (rel, body = 'x') => { const p = path.join(work, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p; };
  const deadPid = spawnSync('true').pid;
  for (const [run, pid] of [['stopped', deadPid], ['live', process.pid], ['nopid', null]]) {
    put(`${run}/engine/target/debug/big.rlib`); put(`${run}/engine/src/main.rs`, 'fn main(){}'); put(`${run}/.git/HEAD`);
    put(`${run}/test/.tmp-lane-1-worktree/engine/target/debug/big.rlib`); put(`${run}/test/.tmp-lane-1-worktree/engine/src/lib.rs`);
    if (pid) { fs.mkdirSync(path.join(home, '.lane', 'runs', run), { recursive: true }); fs.writeFileSync(path.join(home, '.lane', 'runs', run, 'copilot.pid'), `${pid}\n`); }
  }
  put('stopped/other/target/keep.txt'); // named like one, no CACHEDIR.TAG, not beside engine
  put('stopped/tool/target/CACHEDIR.TAG'); put('stopped/tool/target/out.bin');
  return { home, work, real: realDiskDeps({ home, laneRoots: [work] }) };
}
const withLane = (f, real, root) => {
  f.d.laneBuildOutputs = real.laneBuildOutputs;
  f.d.remove = (p) => { fs.rmSync(p, { recursive: true, force: true }); f.log.cache.push(p); };
  return root;
};

test('the shared Rust build folder is trimmed in every pass, resting and safe mode included, and a failure stops nothing', async () => {
  const asked = [], shared = (o) => { asked.push(o); return { dir: '/pool', removed: 3, bytes: 5 * GIB, kept: 2, busy: 1 }; };
  for (const [over, opts] of [[{ freeGib: 900 }, {}], [{ freeGib: 60 }, { t: { safeMode: true } }], [{ freeGib: 60 }, { dry_run: true }]]) {
    const { d } = fake(over), said = [];
    const r = await pass(opts, { ...d, trimSharedBuilds: shared }, (m) => said.push(m));
    assert.ok(said.some((m) => /3 build\(s\) nobody used lately from the shared Rust build folder \/pool: 5\.0 GiB/.test(m)), said.join('\n'));
    assert.equal(r.keeps['shared builds']['in use, or whether it is could not be checked'], 2);
  }
  assert.deepEqual(asked.map((o) => [o.quiet, o.publishedQuiet, o.dry]), [[2 * 3600000, 168 * 3600000, false], [2 * 3600000, 168 * 3600000, false], [2 * 3600000, 168 * 3600000, true]]);
  const { d } = fake({ freeGib: 900 }), said = [];
  const r = await pass({}, { ...d, trimSharedBuilds: () => { throw new Error('EIO'); } }, (m) => said.push(m));
  assert.equal(r.action, 'ok'); assert.ok(said.some((m) => /could not trim the shared Rust build folder: EIO/.test(m)));
});

test('lane build output: a stopped run\'s nested engine/target goes near the floor, and is kept when space is plentiful', async () => {
  const { home, work, real } = await lanePool();
  const near = fake({ freeGib: 510 }); withLane(near, real);
  const r = await pass({ t: { margin: 100 * GIB } }, near.d);
  const rel = near.log.cache.map((p) => path.relative(work, p)).sort();
  assert.deepEqual(rel, ['nopid/engine/target', 'nopid/test/.tmp-lane-1-worktree/engine/target', 'stopped/engine/target', 'stopped/test/.tmp-lane-1-worktree/engine/target', 'stopped/tool/target']);
  assert.deepEqual(r.reclaimed.laneBuild.map((x) => path.relative(work, x.dir)).sort(), rel);
  assert.equal(r.reclaimed.laneBytes, 5 * 2 * GIB);
  assert.ok(!fs.existsSync(path.join(work, 'stopped/engine/target')));
  const plenty = fake({ freeGib: 900 }); withLane(plenty, real);
  const calm = await pass({}, plenty.d);
  assert.equal(calm.action, 'ok'); assert.deepEqual(plenty.log.cache, []);
  fs.rmSync(home, { recursive: true, force: true });
});

test('lane build output: a live run (copilot.pid alive) keeps its target; source, .git and a non-build "target" survive', async () => {
  const { home, work, real } = await lanePool();
  const f = fake({ freeGib: 400 }); withLane(f, real);
  const r = await pass({}, f.d);
  assert.ok(r.reclaimed.laneBuild.length > 0);
  assert.ok(fs.existsSync(path.join(work, 'live/engine/target/debug/big.rlib')), 'a live run keeps its build output');
  assert.ok(fs.existsSync(path.join(work, 'live/test/.tmp-lane-1-worktree/engine/target/debug/big.rlib')));
  for (const run of ['stopped', 'live', 'nopid']) {
    assert.ok(fs.existsSync(path.join(work, run, 'engine/src/main.rs')), 'source stays');
    assert.ok(fs.existsSync(path.join(work, run, '.git/HEAD')), '.git stays');
  }
  assert.ok(fs.existsSync(path.join(work, 'stopped/other/target/keep.txt')), 'a target with no CACHEDIR.TAG outside engine/ is kept');
  assert.equal(r.keeps['lane build output']['its run is live (copilot.pid)'], 2);
  fs.rmSync(home, { recursive: true, force: true });
});

test('lane build output: a run a process has open is kept, and a dry run removes nothing', async () => {
  const { home, work, real } = await lanePool();
  const f = fake({ freeGib: 400, openFiles: [path.join(work, 'stopped')] }); withLane(f, real);
  await pass({}, f.d);
  assert.ok(fs.existsSync(path.join(work, 'stopped/engine/target')));
  assert.ok(!fs.existsSync(path.join(work, 'nopid/engine/target')));
  const g = fake({ freeGib: 400 }); withLane(g, real);
  const r = await pass({ dry_run: true }, g.d);
  assert.ok(r.reclaimed.laneBuild.length > 0); assert.deepEqual(g.log.cache, []);
  fs.rmSync(home, { recursive: true, force: true });
});

test('breakdown volumes: the other mounted volumes of the Data container are named, Data and VM are not', async () => {
  const { siblingVolumes } = await import('../src/disk-prune.mjs');
  const apfs = { Containers: [
    { Volumes: [{ DeviceIdentifier: 'disk3s1', Name: 'Macintosh HD', Roles: ['System'], CapacityInUse: 15e9 }, { DeviceIdentifier: 'disk3s5', Name: 'Data', Roles: ['Data'], CapacityInUse: 500e9 },
      { DeviceIdentifier: 'disk3s3', Name: 'VM', Roles: ['VM'], CapacityInUse: 2e9 }, { DeviceIdentifier: 'disk3s7', Name: 'LaneWork', Roles: [], CapacityInUse: 187.8e9 }, { DeviceIdentifier: 'disk3s8', Name: 'Unmounted', Roles: [], CapacityInUse: 1e9 }] },
    { Volumes: [{ DeviceIdentifier: 'disk5s1', Name: 'Other', Roles: [], CapacityInUse: 9e9 }] }] };
  const got = siblingVolumes(apfs, new Set(['disk3s1', 'disk3s5', 'disk3s3', 'disk3s7', 'disk5s1']));
  assert.deepEqual(got, [{ name: 'Macintosh HD', used: 15e9 }, { name: 'LaneWork', used: 187.8e9 }]);
});

test('keepIgnored counts ignored data (.env) as unsaved work, but not rebuildable output', async () => {
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-ign-'));
  const sh = (...a) => execFileSync('/usr/bin/git', a, { cwd: root, stdio: 'pipe' });
  sh('init', '-q'); fs.writeFileSync(path.join(root, '.gitignore'), '.env\nnode_modules/\n'); sh('add', '.'); sh('-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'x');
  fs.mkdirSync(path.join(root, 'node_modules')); fs.writeFileSync(path.join(root, 'node_modules', 'a'), '1');
  assert.equal(realDiskDeps({ home: root, keepIgnored: true }).dirty(root), false);
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
  assert.equal(realDiskDeps({ home: root, keepIgnored: true }).dirty(root), true);
  assert.equal(realDiskDeps({ home: root }).dirty(root), false);
  fs.rmSync(root, { recursive: true, force: true });
});

function installOutputs() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-install-'));
  const repo = path.join(home, 'repo'), wt = path.join(home, 'worktree'), manifest = '.housesitter-generated.sha256';
  const git = (cwd, ...args) => execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  git(home, 'init', '-q', '-b', 'trunk', repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'docs/*.md\nregistry.json\ntest/generated/\nnode_modules/\n.env\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ scripts: { postinstall: 'touch ran-postinstall' } }));
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'install');
  git(repo, 'worktree', 'add', '-q', '-b', 'topic', wt);
  const outputs = { 'docs/quick start.md': 'generated\n', 'registry.json': '{}\n', 'test/generated/nested/data': Buffer.from([0, 255, 1]) };
  const write = (name, data) => {
    const file = path.join(wt, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  for (const [name, data] of Object.entries(outputs)) write(name, data);
  write('node_modules/pkg/index.js', 'dependency');
  const sums = Object.entries(outputs).map(([name, data]) => `${createHash('sha256').update(data).digest('hex')}  ${name}\n`).join('');
  const declare = (text) => {
    fs.writeFileSync(path.join(repo, manifest), text);
    git(repo, 'add', manifest); git(repo, 'commit', '-qm', 'declare outputs');
    git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  };
  declare(sums);
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  return { home, wt, repo, git, manifest, sums, declare, write, deps: realDiskDeps({ home, keepIgnored: true }) };
}

test('keepIgnored accepts exact install outputs from the default branch, including a collapsed ignored folder', () => {
  const { wt, repo, git, write, deps } = installOutputs();
  const checkout = { dir: wt, sha: git(wt, 'rev-parse', 'HEAD'), branch: 'topic', prs: [] };
  const keep = () => whyKeepTip(deps.hygieneDeps().tip(repo, checkout));
  assert.equal(keep(), null);
  assert.deepEqual(deps.git(wt), { dirty: false, unpushed: false, unknown: false });
  write('test/generated/nested/data', Buffer.from([0, 254, 1]));
  assert.match(keep(), /unsaved ignored/, 'even a one-byte edit inside the folder is unsaved');
  assert.equal(deps.git(wt).dirty, true);
  write('test/generated/nested/data', Buffer.from([0, 255, 1]));
  write('test/generated/nested/notes', 'generated\n');
  assert.equal(deps.dirty(wt), true, 'a checksum for another path does not cover a sibling');
  assert.equal(fs.existsSync(path.join(wt, 'ran-postinstall')), false);
});

function olderInstall() {
  const f = installOutputs();
  const { wt, git, declare, sums } = f;
  git(wt, 'merge', '-q', '--ff-only', 'trunk');
  const hash = (s) => createHash('sha256').update(s).digest('hex');
  const newer = sums.replace(hash('{}\n'), hash('[]\n')).replace(hash('generated\n'), hash('updated\n'));
  declare(newer);
  return { ...f, newer, hash };
}

test('keepIgnored verifies old output against the published branch point as a single set', () => {
  const { wt, repo, git, write, deps, manifest, newer } = olderInstall();
  const keep = () => whyKeepTip(deps.hygieneDeps().tip(repo, { dir: wt, sha: git(wt, 'rev-parse', 'HEAD'), branch: 'topic', prs: [] }));
  assert.equal(keep(), null, 'unchanged files are still reproducible after the default branch advances');
  fs.unlinkSync(path.join(wt, 'docs/quick start.md'));
  assert.equal(deps.git(wt).dirty, false, 'a subset of published outputs is sufficient');
  write('docs/quick start.md', 'generated\n');
  write('registry.json', '[]\n');
  assert.match(keep(), /unsaved ignored/, 'do not mix old and new checksums');
  write('registry.json', '{}\n');
  git(wt, 'commit', '-qm', 'topic work', '--allow-empty');
  assert.equal(deps.dirty(wt), false, 'a topic can use its published fork point');
  write('docs/quick start.md', 'updated\n');
  write('registry.json', '[]\n');
  write(manifest, newer);
  git(wt, 'commit', '-qam', 'topic declarations cannot authorize edits');
  assert.equal(deps.dirty(wt), true);
  write('docs/quick start.md', 'generated\n');
  write('registry.json', '{}\n');
  write('test/generated/notes', 'draft');
  assert.equal(deps.dirty(wt), true);
});

test('keepIgnored never uses a merged side branch as default-branch history', () => {
  const { repo, wt, git, write, manifest, sums, deps, hash } = olderInstall();
  const edited = sums.replace(hash('{}\n'), hash('edit'));
  write('registry.json', 'edit');
  write(manifest, edited);
  git(wt, 'commit', '-qam', 'side declaration');
  git(repo, 'merge', '-q', '--no-ff', '-s', 'ours', 'topic', '-m', 'merge without adopting the declaration');
  git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  assert.equal(deps.dirty(wt), true);
  const tip = git(repo, 'rev-parse', 'HEAD'), side = git(wt, 'rev-parse', 'HEAD');
  git(repo, 'replace', '--graft', tip, side);
  assert.equal(deps.dirty(wt), true, 'local replacement commits cannot rewrite the default branch');
  fs.writeFileSync(path.join(repo, '.git/info/grafts'), `${tip} ${side}\n`);
  assert.equal(deps.dirty(wt), true, 'local grafts cannot promote a side declaration');
});

test('keepIgnored does not use historical checksums after the default branch withdraws the declaration', () => {
  const { wt, repo, git, manifest, deps, declare } = olderInstall();
  assert.equal(deps.dirty(wt), false);
  declare('invalid\n');
  assert.equal(deps.dirty(wt), true);
  git(repo, 'rm', '-q', manifest);
  git(repo, 'commit', '-qm', 'withdraw declaration');
  git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  assert.equal(deps.dirty(wt), true);
});

test('keepIgnored refuses ambiguous common ancestors and incomplete default history', () => {
  const { wt, repo, git, deps } = olderInstall();
  const old = git(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, '.git/shallow'), `${old}\n`);
  assert.equal(deps.dirty(wt), true);
  fs.unlinkSync(path.join(repo, '.git/shallow'));
  git(wt, 'commit', '--allow-empty', '-qm', 'topic change');
  const topic = git(wt, 'rev-parse', 'HEAD'), trunk = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'merge', '-q', '--no-ff', '-s', 'ours', topic, '-m', 'merge topic');
  git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  git(wt, 'merge', '-q', '--no-ff', '-s', 'ours', trunk, '-m', 'merge default independently');
  assert.equal(git(repo, 'merge-base', '--all', 'topic', 'trunk').split('\n').length, 2);
  assert.equal(deps.dirty(wt), true);
});

function attestedInstall() {
  const f = installOutputs();
  const { home, repo, wt, git, manifest, sums } = f;
  const origin = 'https://github.com/ourostack/ouro-ui.git';
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'rm', '-q', manifest);
  fs.mkdirSync(path.join(repo, '.github/workflows'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.github/workflows/install-outputs.yml'), 'name: Install outputs\n');
  git(repo, 'add', '.github/workflows/install-outputs.yml');
  git(repo, 'commit', '-qm', 'publish install outputs separately');
  const tip = git(repo, 'rev-parse', 'HEAD'), base = git(wt, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/origin/main', tip);
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const ref = 'refs/remotes/origin/install-outputs';
  git(repo, 'switch', '-q', '--orphan', 'install-outputs');
  const publish = () => {
    git(repo, 'add', '--', base.slice(0, 2), tip.slice(0, 2));
    git(repo, 'commit', '-qm', 'store lists and bundles');
    git(repo, 'update-ref', ref, 'HEAD');
  };
  const file = (sha, ext) => path.join(repo, sha.slice(0, 2), `${sha}.${ext}`);
  const hash = text => createHash('sha256').update(text).digest('hex');
  const newer = sums.replace(hash('{}\n'), hash('[]\n')).replace(hash('generated\n'), hash('updated\n'));
  const subjects = [];
  for (const [sha, text] of [[base, sums], [tip, newer]]) {
    fs.mkdirSync(path.dirname(file(sha, 'sha256')), { recursive: true });
    fs.writeFileSync(file(sha, 'sha256'), text);
    fs.writeFileSync(file(sha, 'sigstore.json'), 'fixture bundle\n');
    subjects.push({ name: `${sha}.sha256`, digest: { sha256: hash(text) } });
  }
  publish();

  // Only the external verifier is simulated. Its verified statement is independent of the Git blobs.
  const ghPath = path.join(home, 'gh'), result = path.join(home, 'verified.json');
  const verified = subject => fs.writeFileSync(result, JSON.stringify([{ verificationResult: { statement: { subject } } }]));
  verified(subjects);
  fs.writeFileSync(ghPath, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const option = flag => args[args.indexOf(flag) + 1];
if (args[0] !== 'attestation' || args[1] !== 'verify' || option('--repo') !== 'ourostack/ouro-ui' ||
    option('--signer-workflow') !== 'ourostack/ouro-ui/.github/workflows/install-outputs.yml@refs/heads/main' ||
    option('--source-ref') !== 'refs/heads/main' || !args.includes('--deny-self-hosted-runners') ||
    option('--format') !== 'json' || !fs.readFileSync(args[2]).length) process.exit(1);
process.stdout.write(fs.readFileSync(${JSON.stringify(result)}));
if (fs.readFileSync(option('--bundle'), 'utf8') !== 'fixture bundle\\n') process.exitCode = 1;
`, { mode: 0o755 });
  return { ...f, ghPath, result, origin, base, tip, ref, subjects, verified, file, publish, deps: realDiskDeps({ home, ghPath, keepIgnored: true }) };
}

test('keepIgnored checks one attested Ouro UI list at the selected first-parent revision, never a mix or an earlier match', () => {
  const { wt, git, deps, write, tip } = attestedInstall();
  assert.equal(deps.git(wt).dirty, false, 'the old install matches its own signed list');
  write('registry.json', '[]\n');
  assert.equal(deps.dirty(wt), true, 'mixed old and new outputs');
  write('registry.json', '{}\n');
  git(wt, 'merge', '--ff-only', '-q', tip);
  assert.equal(deps.dirty(wt), true, 'a different historical list cannot authorize the current files');
  write('docs/quick start.md', 'updated\n');
  write('registry.json', '[]\n');
  assert.equal(deps.dirty(wt), false, 'current install');
  write('registry.json', '[1]\n');
  assert.equal(deps.dirty(wt), true, 'edited output');
  write('registry.json', '[]\n');
  write('test/generated/nested/note', 'draft');
  assert.equal(deps.dirty(wt), true, 'added ignored file');
});

test('keepIgnored requires a successful verifier and a unique verified subject binding both the name and the whole list', () => {
  const { wt, deps, base, subjects, verified, result, file, publish, sums } = attestedInstall();
  assert.equal(deps.dirty(wt), false);
  const [old, current] = subjects;
  verified([{ ...old, digest: current.digest }, { ...current, digest: old.digest }]);
  assert.equal(deps.dirty(wt), true, 'name and digest come from different subjects');
  verified([old, { ...old, digest: current.digest }]);
  assert.equal(deps.dirty(wt), true, 'conflicting subjects for one commit');
  fs.writeFileSync(result, 'not JSON');
  assert.equal(deps.dirty(wt), true);
  verified(subjects);
  fs.writeFileSync(file(base, 'sha256'), sums.trimEnd());
  publish();
  assert.equal(deps.dirty(wt), true, 'even a change to the final newline invalidates the digest');
  fs.writeFileSync(file(base, 'sha256'), sums);
  fs.writeFileSync(file(base, 'sigstore.json'), 'unverified');
  publish();
  assert.equal(deps.dirty(wt), true, 'a failed verifier printed plausible JSON');
});

test('keepIgnored binds attested outputs to the repository, main, and the same direct publication ref throughout verification', (t) => {
  const { repo, wt, git, deps, origin, ref, tip, home, ghPath } = attestedInstall();
  assert.equal(deps.dirty(wt), false);
  assert.equal(deps.git(wt, { allowInstall: false }).dirty, true);
  git(repo, 'remote', 'set-url', 'origin', `${origin}.fork`);
  assert.equal(deps.dirty(wt), true);
  git(repo, 'config', `url.${origin}.insteadOf`, `${origin}.fork`);
  assert.equal(deps.dirty(wt), true, 'a rewritten URL cannot opt a fork in');
  git(repo, 'config', '--unset', `url.${origin}.insteadOf`);
  git(repo, 'remote', 'set-url', 'origin', 'git@github.com:ourostack/ouro-ui.git');
  git(repo, 'update-ref', 'refs/remotes/origin/other', tip);
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/other');
  assert.equal(deps.dirty(wt), true);
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  assert.equal(deps.dirty(wt), false);
  git(repo, 'update-ref', 'refs/remotes/origin/main', git(wt, 'rev-parse', 'HEAD'));
  assert.equal(deps.dirty(wt), true, 'main no longer declares the publishing workflow');
  git(repo, 'update-ref', 'refs/remotes/origin/main', tip);
  assert.equal(realDiskDeps({ home, ghPath: `${ghPath}-missing`, keepIgnored: true }).dirty(wt), true);
  const shallow = path.join(repo, '.git/shallow');
  fs.writeFileSync(shallow, `${git(wt, 'rev-parse', 'HEAD')}\n`);
  assert.equal(deps.dirty(wt), true, 'a bundle cannot replace missing first-parent history');
  fs.unlinkSync(shallow);
  const during = duringChecksum(t);
  assert.equal(during(() => git(repo, 'update-ref', ref, tip), () => deps.dirty(wt)), true);
  assert.equal(deps.dirty(wt), true, 'missing pair');
  git(repo, 'symbolic-ref', ref, 'refs/heads/install-outputs');
  assert.equal(deps.dirty(wt), true, 'a symbolic pointer to a local branch is not a publication');
});

test('keepIgnored checks global fetch URL rewrites before and after verification without loading host filters for status', (t) => {
  const { home, wt, git, origin, deps } = attestedInstall();
  const global = path.join(home, '.gitconfig');
  const rewrite = () => git(wt, 'config', '--file', global, 'url.https://github.com/example/fork.git.insteadOf', origin);
  git(wt, 'config', '--file', global, 'filter.install.process', './install');
  assert.equal(deps.dirty(wt), false, 'status still ignores global command filters');
  const during = duringChecksum(t);
  assert.equal(during(rewrite, () => deps.dirty(wt)), true, 'the effective origin changed during verification');
  assert.equal(deps.dirty(wt), true, 'the canonical URL now resolves to a fork');
});

test('keepIgnored checks conditional global rewrites in the checkout that fetched the shared refs', (t) => {
  const { home, repo, wt, git, origin, ghPath } = attestedInstall();
  const gitPath = path.join(home, 'git');
  fs.writeFileSync(gitPath, `#!/bin/sh
case " $* " in *" fetch "*)
  /usr/bin/git -C "$4" remote get-url origin > "$HOME/fetched-url" || exit 1
  test ! -e "$HOME/fail-fetch"
  exit $? ;;
esac
exec /usr/bin/git "$@"
`, { mode: 0o755 });
  const before = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = before; });
  const d = realDiskDeps({ home, ghPath, gitPath, keepIgnored: true });
  const rules = path.join(home, 'fetch-rules');
  git(repo, 'config', '--file', rules, 'url.https://github.com/example/fork.git.insteadOf', origin);
  git(repo, 'config', '--file', path.join(home, '.gitconfig'), 'includeIf.onbranch:install-outputs.path', rules);
  assert.equal(d.dirty(wt), false, 'the linked checkout alone sees the canonical origin');
  d.hygieneDeps().fetch(repo);
  assert.equal(fs.readFileSync(path.join(home, 'fetched-url'), 'utf8').trim(), 'https://github.com/example/fork.git');
  assert.equal(d.dirty(wt), true, 'the fetch ran on a branch that resolves origin differently');
  git(repo, 'switch', '-q', 'trunk');
  assert.equal(git(repo, 'remote', 'get-url', 'origin'), origin);
  d.hygieneDeps().fetch(wt);
  assert.equal(d.dirty(wt), true, 'switching branches cannot change where the shared refs came from');

  const next = realDiskDeps({ home, ghPath, gitPath, keepIgnored: true });
  next.hygieneDeps().fetch(repo);
  assert.equal(next.dirty(wt), false, 'a new pass fetched from the canonical origin');
  git(repo, 'switch', '-q', 'install-outputs');
  assert.equal(next.dirty(wt), true, 'the fetch checkout must still resolve to the original URL');
  git(repo, 'switch', '-q', 'trunk');
  fs.writeFileSync(path.join(home, 'fail-fetch'), '');
  const failed = realDiskDeps({ home, ghPath, gitPath, keepIgnored: true });
  failed.hygieneDeps().fetch(repo);
  assert.equal(failed.dirty(wt), true, 'a failed fetch does not establish the source of the refs');
});

test('keepIgnored refuses a checkout that can run a clean filter during status', () => {
  const { home, wt, git, write, deps } = installOutputs();
  fs.writeFileSync(path.join(home, 'ignore'), '.DS_Store\n');
  git(wt, 'config', '--file', path.join(home, '.gitconfig'), 'core.excludesFile', '~/ignore');
  write('.DS_Store', 'marker');
  assert.equal(deps.dirty(wt), false, 'the host ignore list still applies to ordinary build and OS markers');
  git(wt, 'config', 'filter.install.clean', './install');
  assert.equal(deps.dirty(wt), true, 'a configured filter could execute code from the checkout');
});

// Intercept the destructive commands outside the checkout. Report whether Git could see a host
// filter there, without ever invoking a filter or removing a worktree.
function simulatedRemoval(home, ghPath) {
  const gitPath = path.join(home, 'git'), calls = path.join(home, 'attempts');
  fs.writeFileSync(gitPath, `#!/bin/sh
case " $* " in
  *" worktree remove "*)
    if HOME='${home}' /usr/bin/git config --global --get filter.install.process >/dev/null; then echo exposed; else echo isolated; fi >> '${calls}'
    exit 1 ;;
  *" worktree prune "*) exit 1 ;;
esac
exec /usr/bin/git "$@"
`, { mode: 0o755 });
  const d = realDiskDeps({ home, gitPath, ghPath, keepIgnored: true });
  return { d, attempts: () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [] };
}

test('keepIgnored rechecks the signed pair before removal, even if the install files have not changed', () => {
  const { home, ghPath, wt, base, file, publish } = attestedInstall();
  const { d, attempts } = simulatedRemoval(home, ghPath);
  assert.equal(d.dirty(wt), false);
  fs.unlinkSync(file(base, 'sigstore.json'));
  publish();
  d.removeLanded(wt);
  assert.deepEqual(attempts(), []);
});

test('keepIgnored rechecks files and the default declaration at the last step of every worktree removal', async () => {
  const { home, repo, wt, write, declare } = installOutputs();
  const { d, attempts } = simulatedRemoval(home);
  assert.equal(d.dirty(wt), false);
  write('registry.json', 'late edit');
  d.hygieneDeps().remove(repo, wt);
  write('registry.json', '{}\n');
  assert.equal(d.dirty(wt), false);
  declare('no longer declared\n');
  d.removeLanded(wt);
  assert.deepEqual(attempts(), []);

  const f = installOutputs(), unused = simulatedRemoval(f.home);
  const session = fake({ wts: { [f.wt]: { ageMs: 2 * DAY } }, used: [f.wt], done: [f.wt] });
  const result = await pass({ t: { keepUnsaved: true } }, {
    ...session.d, git: unused.d.git, removeWorktree: unused.d.removeWorktree,
    archiveSessions: async () => { f.write('test/generated/late', 'unsaved'); return { ok: true }; },
  });
  assert.deepEqual(unused.attempts(), []);
  assert.deepEqual(result.reclaimed.worktrees, []);
});

test('keepIgnored isolates the final Git check from host filters', () => {
  const { home, repo, wt, git } = installOutputs();
  const { d, attempts } = simulatedRemoval(home);
  git(wt, 'config', '--file', path.join(home, '.gitconfig'), 'filter.install.process', './install');
  assert.equal(d.dirty(wt), false);
  d.hygieneDeps().remove(repo, wt);
  d.removeLanded(wt);
  d.removeWorktree(wt);
  assert.deepEqual(attempts(), ['isolated', 'isolated', 'isolated']);
});

test('keepIgnored rejects a default ref pointing directly to a tree instead of a commit', () => {
  const { repo, wt, git, deps } = installOutputs();
  git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD^{tree}');
  assert.equal(deps.dirty(wt), true);
});

test('keepIgnored leaves gitlinks alone before status could run a submodule filter', () => {
  const { wt, git, deps } = installOutputs();
  git(wt, 'update-index', '--add', '--cacheinfo', `160000,${git(wt, 'rev-parse', 'HEAD')},library`);
  git(wt, 'commit', '-qm', 'gitlink');
  fs.mkdirSync(path.join(wt, 'library'));
  assert.equal(deps.dirty(wt), true);
});

// Change the checkout as the last generated file is read, without depending on wall-clock timing.
function duringChecksum(t) {
  const read = fs.readSync;
  let change;
  t.mock.method(fs, 'readSync', (fd, bytes, ...args) => {
    const n = read(fd, bytes, ...args);
    if (change && bytes.equals(Buffer.from([0, 255, 1]))) {
      const run = change;
      change = null;
      run();
    }
    return n;
  });
  return (mutate, check) => {
    change = mutate;
    const result = check();
    assert.equal(change, null, 'the change happened during verification');
    return result;
  };
}

test('keepIgnored catches new ignored paths and edits that arrive during the final checksum pass', (t) => {
  const { home, wt, write } = installOutputs();
  const { d, attempts } = simulatedRemoval(home);
  assert.equal(d.dirty(wt), false);
  const during = duringChecksum(t);
  for (const name of ['.env', 'test/generated/nested/draft', 'registry.json']) {
    during(() => write(name, 'unsaved'), () => d.removeLanded(wt));
    assert.deepEqual(attempts(), [], name);
    if (name !== 'registry.json') fs.unlinkSync(path.join(wt, name));
  }
});

test('keepIgnored rejects a different branch or a new detached commit even when the files still match', (t) => {
  const { home, repo, wt, git } = installOutputs();
  const { d, attempts } = simulatedRemoval(home);
  const listed = { head: git(wt, 'rev-parse', 'HEAD'), branch: 'topic' };
  assert.equal(d.dirty(wt), false);
  git(wt, 'switch', '-q', '--detach');
  d.removeLanded(wt);
  assert.deepEqual(attempts(), [], 'the branch changed after the landing check');
  assert.equal(d.dirty(wt), false);
  d.hygieneDeps().remove(repo, wt, listed);
  assert.deepEqual(attempts(), [], 'the branch changed after the worktree listing');
  const during = duringChecksum(t);
  during(() => git(wt, 'commit', '--allow-empty', '-qm', 'new unpublished work'), () => d.removeWorktree(wt));
  assert.deepEqual(attempts(), [], 'the detached tip advanced during the final file check');
});

test('keepIgnored rechecks filter configuration before a second status during verification', (t) => {
  const { wt, git, deps } = installOutputs();
  const during = duringChecksum(t);
  assert.equal(during(() => git(wt, 'config', 'filter.install.process', './install'), () => deps.dirty(wt)), true);
});

test('keepIgnored never takes declarations from the candidate, a guessed default or an invalid manifest', () => {
  const { wt, repo, git, manifest, sums, declare, write, deps } = installOutputs();
  write(manifest, sums);
  git(wt, 'add', manifest); git(wt, 'commit', '-qm', 'candidate declaration');
  git(wt, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(wt, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
  assert.equal(deps.dirty(wt), true, 'no default is known');
  git(wt, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/topic');
  assert.equal(deps.dirty(wt), true, 'a local branch is not proof');
  git(wt, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  git(repo, 'update-ref', 'refs/remotes/origin/trunk', 'trunk~1');
  assert.equal(deps.dirty(wt), true, 'the producer has not published a declaration, even though the candidate has one');
  for (const bad of [sums + 'invalid\n', sums + sums, sums.replace('registry.json', '../registry.json')]) {
    declare(bad);
    assert.equal(deps.dirty(wt), true);
  }
  declare(sums);
  fs.writeFileSync(path.join(repo, manifest), 'uncommitted');
  assert.equal(deps.dirty(wt), false, 'only the committed default counts');
  write('registry.json', '[]\n');
  write(manifest, sums.replace(createHash('sha256').update('{}\n').digest('hex'), createHash('sha256').update('[]\n').digest('hex')));
  git(wt, 'commit', '-qam', 'claim an edit is generated');
  assert.equal(deps.dirty(wt), true);
});

test('keepIgnored still keeps links, unrelated ignored data, untracked files and tracked edits', () => {
  const { wt, write, deps } = installOutputs();
  assert.equal(deps.dirty(wt), false);
  const file = path.join(wt, 'registry.json');
  fs.renameSync(file, path.join(wt, 'node_modules', 'copy'));
  fs.symlinkSync('node_modules/copy', file);
  assert.equal(deps.dirty(wt), true, 'a link to identical bytes is not the generated file');
  fs.unlinkSync(file);
  fs.renameSync(path.join(wt, 'node_modules', 'copy'), file);
  for (const name of ['.env', 'notes', 'package.json']) {
    write(name, 'keep');
    assert.equal(deps.dirty(wt), true, name);
    fs.unlinkSync(path.join(wt, name));
  }
});

test('safeMode leaves session files, scratch, loose work, worktrees, clones, lane output and hooks alone; a failed lsof means open', async () => {
  const landed = { '/w/r/ok': {}, '/h/AgentBundles/x': {}, '/h/vault/y': {}, '/w/r/vault/z': {} };
  const { d, log } = fake({
    wts: { '/w/r/clean': { ageMs: 2 * DAY } }, landed, archived: ['a1'], scratchOf: { a1: { dir: '/s/a1', files: '/s/a1/files' } }, quiet: { '/s/a1': 9 * DAY },
    scratchList: ['/tmp/x'], dead: [{ id: 'dead', dir: '/s/dead', heavy: ['/s/dead/files'] }], clonesList: ['/c/clone'], idleFiles: [{ id: 'i', dir: '/s/i', files: '/s/i/files' }],
    regen: { '/s/i/files': ['/s/i/files/node_modules'] }, thin: [{ dir: '/w/t', session: 's' }], idle: ['s'],
    agency: [{ path: '/l/a/x.log', size: GIB }, { path: '/l/a/open.log', size: GIB }], openFiles: ['/l/a/open.log'],
  });
  d.agencyLogs = () => [{ path: '/l/a/x.log', size: GIB }, { path: '/l/a/open.log', size: GIB }];
  d.gzipLogs = (files) => new Map(files.map((f) => (f === '/l/a/open.log' ? [f, { error: 'a process has it open' }] : (log.gz.push(f), [f, { saved: GIB }]))));
  d.junk = () => ['/code/junk'];
  d.openFresh = (x) => x === '/l/a/open.log';
  d.laneBuildOutputs = () => [{ dir: '/lane/engine/target', runDir: '/lane', alive: false }];
  d.ensureLeanHooks = () => { throw new Error('hooks must not be written'); };
  await pass({ force: true, t: { safeMode: true } }, d);
  assert.deepEqual(log.removed, []);
  assert.equal(log.landed, undefined, 'landed worktrees are off in safe mode');
  assert.ok(!log.cache.includes('/lane/engine/target'));
  assert.deepEqual(log.rescued, []);
  assert.deepEqual(log.cache, []);
  assert.deepEqual(log.gz.filter((x) => x.startsWith('/')), ['/l/a/x.log'], 'a closed log is gzipped; an open one is not');
  assert.equal(log.thinned, undefined);
});

test('the Agency log stage takes the biggest logs first and ends at its own budget', async () => {
  const { d, log } = fake({});
  d.agencyLogs = () => [{ path: '/l/small.log', size: 1 }, { path: '/l/big.log', size: GIB }, { path: '/l/mid.log', size: 5 }];
  const batches = [], gzipLogs = (files) => { batches.push(files); return new Map(files.map((f) => [f, { saved: 1 }])); };
  d.gzipLogs = gzipLogs;
  await pass({ force: true, t: { safeMode: true, agencyLogBatch: 2 } }, d);
  assert.deepEqual(batches, [['/l/big.log', '/l/mid.log'], ['/l/small.log']]);
  batches.length = 0;
  const g = fake({}); g.d.agencyLogs = d.agencyLogs; g.d.gzipLogs = gzipLogs;
  await pass({ force: true, t: { safeMode: true, agencyLogBudget: -1 } }, g.d);
  assert.deepEqual(batches, [], 'a spent budget leaves the rest for the next pass');
});

// Quiet logs in a made-up home, biggest first, and the paths each lsof was asked about.
function quietLogs(count, { openAmong = realOpenAmong, ...more } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-logs-')), dir = path.join(home, '.local/agency/logs/session_1'), asked = [];
  fs.mkdirSync(dir, { recursive: true });
  const old = new Date(NOW - 3 * DAY);
  const files = Array.from({ length: count }, (_, i) => {
    const f = path.join(dir, `${String(i).padStart(3, '0')}.log`);
    fs.writeFileSync(f, `line ${i}\n`.repeat(2000)); fs.utimesSync(f, old, old);
    return f;
  });
  const deps = realDiskDeps({ home, openFresh: () => { throw new Error('one lsof per log'); }, openAmong: (list) => { asked.push(list); return openAmong(list, asked.length); }, ...more });
  return { dir, files, asked, deps, names: () => fs.readdirSync(dir).sort(), done: () => fs.rmSync(home, { recursive: true }) };
}

test('Agency logs: a pass over many quiet logs runs lsof a handful of times, and a log opened while its batch is compressed is kept', { skip: !path.isAbsolute(LSOF) && 'needs lsof' }, async () => {
  let fd = null, reads = 0;
  const q = quietLogs(120);
  const gzipLogs = (files, o) => q.deps.gzipLogs(files, { ...o, stop: () => { if (++reads === 60) fd = fs.openSync(q.files[7], 'r'); return o.stop(); } });
  try {
    const { d } = fake({});
    Object.assign(d, { agencyLogs: q.deps.agencyLogs, gzipLogs, tidyLogs: q.deps.tidyLogs });
    await pass({ force: true, t: { safeMode: true } }, d);
    assert.ok(q.asked.length <= 4, `${q.asked.length} runs of lsof for 120 logs`);
    assert.deepEqual(q.names(), q.files.map((f, i) => path.basename(f) + (i === 7 ? '' : '.gz')), 'only the opened log is as it was, with no copy beside it');
  } finally { if (fd !== null) fs.closeSync(fd); q.done(); }
});

test('Agency logs: a log that is open at the start is not compressed, and realOpenAmong knows it by another name', { skip: !path.isAbsolute(LSOF) && 'needs lsof' }, () => {
  const q = quietLogs(3), other = path.join(path.dirname(q.dir), 'other-name');
  fs.linkSync(q.files[1], other);
  const fd = fs.openSync(other, 'r');
  try {
    const r = q.deps.gzipLogs(q.files);
    assert.match(r.get(q.files[1]).error, /open/);
    assert.deepEqual(q.names(), ['000.log.gz', '001.log', '002.log.gz']);
    assert.equal(realOpenAmong([q.files[1], path.join(q.dir, 'gone.log')]), null, 'a list lsof could not read whole gives no answer');
  } finally { fs.closeSync(fd); q.done(); }
});

test('Agency logs: when lsof gives no answer before the swap, every log of the batch stays and no copy is left', () => {
  const q = quietLogs(3, { openAmong: (list, n) => (n === 1 ? () => false : null) });
  const r = q.deps.gzipLogs(q.files);
  assert.ok(q.files.every((f) => r.get(f).waiting && r.get(f).unanswered));
  assert.deepEqual(q.names(), ['000.log', '001.log', '002.log']);
  q.done();
});

test('Agency logs: what was compressed when time ran out is swapped in, and the rest waits', () => {
  const q = quietLogs(3, { openAmong: () => () => false });
  let asked = 0;
  const r = q.deps.gzipLogs(q.files, { stop: () => ++asked > 2 });
  assert.deepEqual(q.files.map((f) => Boolean(r.get(f).waiting)), [false, false, true]);
  assert.deepEqual(q.names(), ['000.log.gz', '001.log.gz', '002.log']);
  q.done();
});

test('Agency logs: a dry run asks lsof once and changes nothing', () => {
  const q = quietLogs(3, { openAmong: () => (f) => f.endsWith('001.log') });
  const r = q.deps.gzipLogs(q.files, { dry: true });
  assert.deepEqual(q.files.map((f) => Boolean(r.get(f).error)), [false, true, false]);
  assert.equal(q.asked.length, 1);
  assert.deepEqual(q.names(), ['000.log', '001.log', '002.log']);
  q.done();
});

test('Agency logs: a log opened just before its swap keeps what is written to it afterwards', { skip: !path.isAbsolute(LSOF) && 'needs lsof' }, () => {
  const q = quietLogs(4), rename = fs.renameSync;
  let fd = null;
  fs.renameSync = (from, to) => { if (from === q.files[2]) fd = fs.openSync(from, 'a'); return rename(from, to); };
  syncBuiltinESMExports();
  try {
    assert.match(q.deps.gzipLogs(q.files).get(q.files[2]).error, /open/);
    fs.writeSync(fd, 'late line\n');
    assert.match(fs.readFileSync(q.files[2], 'utf8'), /late line/);
    assert.deepEqual(q.names(), ['000.log.gz', '001.log.gz', '002.log', '003.log.gz']);
  } finally { fs.renameSync = rename; syncBuiltinESMExports(); if (fd !== null) fs.closeSync(fd); q.done(); }
});

test('Agency logs: a log rewritten during the swap by someone who has left again, or replaced by a new one, loses nothing', () => {
  const q = quietLogs(2, { openAmong: (list, n) => {
    if (n === 2) { fs.appendFileSync(list[0], 'late line\n'); fs.appendFileSync(list[1], 'late line\n'); fs.writeFileSync(q.files[1], 'new log\n'); }
    return () => false;
  } });
  q.deps.gzipLogs(q.files);
  assert.match(fs.readFileSync(q.files[0], 'utf8'), /line 0\n[^]*late line/);
  assert.equal(fs.readFileSync(q.files[1], 'utf8'), 'new log\n');
  assert.equal(q.names().length, 3);
  assert.match(fs.readFileSync(path.join(q.dir, q.names()[1]), 'utf8'), /line 1\n[^]*late line/);
  q.done();
});

for (const [when, n] of [['read', 1], ['swapped', 2]]) test(`Agency logs: one deleted as lsof starts, before the batch is ${when}, affects only itself`, { skip: !path.isAbsolute(LSOF) && 'needs lsof' }, () => {
  const q = quietLogs(5, { openAmong: (list, asked) => { if (asked === n) fs.unlinkSync(list[1]); return realOpenAmong(list); } });
  const fd = fs.openSync(q.files[3], 'r');
  try {
    const r = q.deps.gzipLogs(q.files);
    assert.ok(![...r.values()].some((x) => x.waiting));
    for (const i of [0, 2, 4]) assert.ok(r.get(q.files[i]).saved > 0 && fs.existsSync(`${q.files[i]}.gz`));
    assert.ok(fs.existsSync(q.files[3]) && !fs.existsSync(`${q.files[3]}.gz`));
    assert.equal(q.asked.length, 3);
  } finally { fs.closeSync(fd); q.done(); }
});

test('Agency logs: on a nearly full disk the copies never take the last of it, and every log that fits is still compressed', () => {
  const MIB = 1048576, sizeOf = (f) => fs.statSync(path.join(q.dir, f)).size;
  let disk = 0, least = Infinity;
  const q = quietLogs(6, { openAmong: () => () => false, freeBytes: () => { const free = disk - q.names().reduce((n, f) => n + sizeOf(f), 0); least = Math.min(least, free); return free; } });
  const old = new Date(NOW - 3 * DAY);
  for (const [i, f] of q.files.entries()) { fs.writeFileSync(f, randomBytes(i === 5 ? 6 * MIB : MIB)); fs.utimesSync(f, old, old); }
  disk = 11 * MIB + 5 * MIB; // 5 MiB free, for five copies of 1 MiB that must not all wait there together, and one of 6 MiB
  const r = q.deps.gzipLogs(q.files);
  assert.match(r.get(q.files[5]).error, /no room/);
  assert.deepEqual(q.names(), [0, 1, 2, 3, 4].map((i) => `00${i}.log.gz`).concat('005.log'));
  assert.ok(least >= MIB / 2, `${least} bytes were left at the worst moment`);
  assert.ok(q.asked.length < 6);
  q.done();
});

test('Agency logs: a pass killed at any step, twice, leaves nothing the next one does not put right', () => {
  const text = (dir) => fs.readdirSync(dir).map((f) => zlib.gunzipSync(fs.readFileSync(path.join(dir, f))).toString());
  // The logs of `home`, tidied and compressed by a process that is killed as it starts its nth change to a file.
  const passKilledAt = (home, n) => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { realDiskDeps } from ${JSON.stringify(new URL('../src/disk-prune.mjs', import.meta.url).href)};
    let left = ${n};
    for (const op of ['writeFileSync', 'utimesSync', 'renameSync', 'linkSync', 'unlinkSync']) { const real = fs[op]; fs[op] = (...a) => { if (!--left) process.kill(process.pid, 'SIGKILL'); return real(...a); }; }
    const d = realDiskDeps({ home: ${JSON.stringify(home)}, openAmong: () => () => false });
    d.tidyLogs(Date.now() - 3600000); d.gzipLogs(d.agencyLogs(Date.now()).map((f) => f.path));
  `], { encoding: 'utf8' });
  let steps = 0;
  for (let first = 1, killed = true; killed; first++) for (const second of [1, 2, 3, 4, 5]) {
    const q = quietLogs(1), home = path.resolve(q.dir, '../../../..'), was = fs.readFileSync(q.files[0], 'utf8');
    const r = passKilledAt(home, first);
    killed = r.signal === 'SIGKILL';
    if (killed) { steps = first; passKilledAt(home, second); } else assert.equal(r.status, 0, r.stderr);
    passKilledAt(home, 0);
    assert.deepEqual(q.names(), ['000.log.gz'], `killed at ${first}, then at ${second}`);
    assert.deepEqual(text(q.dir), [was]);
    q.done();
    if (!killed) break;
  }
  assert.ok(steps >= 6, `${steps} steps`);
});

test('Agency logs: a log left aside goes back while it is still written to, and a .gz with other text stays', () => {
  const q = quietLogs(2), [a, b] = q.files, dead = spawnSync(process.execPath, ['-e', '']).pid;
  const mine = `${b}.${Date.now()}-${process.pid}.aside`;
  fs.renameSync(a, `${a}.${Date.now()}-${dead}.aside`); fs.renameSync(b, mine);
  fs.writeFileSync(`${a}.gz`, zlib.gzipSync('a newer log'));
  fs.appendFileSync(`${q.dir}/${q.names()[0]}`, 'late line\n');
  q.deps.tidyLogs(Date.now() - 3600000);
  assert.ok(fs.existsSync(mine), 'a running pass keeps its own');
  assert.equal(zlib.gunzipSync(fs.readFileSync(`${a}.gz`)).toString(), 'a newer log');
  const back = q.names().filter((f) => /^000\..*\.log$/.test(f));
  assert.equal(back.length, 1);
  assert.match(fs.readFileSync(path.join(q.dir, back[0]), 'utf8'), /line 0\n[^]*late line/);
  q.deps.tidyLogs(Date.now() + 1000);
  assert.ok(fs.existsSync(b) && !fs.existsSync(mine), 'after an hour its number no longer protects it');
  q.done();
});

test('Agency logs, on real files: only closed *.log one level down are gzipped, byte for byte, mode and mtime kept, and nothing else is touched', () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-logs-'));
  const sd = path.join(h, '.local/agency/logs/session_1'); fs.mkdirSync(sd, { recursive: true });
  const old = new Date(NOW - 3 * DAY), f = path.join(sd, 'a.log');
  fs.writeFileSync(f, 'line\n'.repeat(5000), { mode: 0o640 }); fs.utimesSync(f, old, old);
  fs.writeFileSync(path.join(sd, 'new.log'), 'x'); fs.writeFileSync(path.join(sd, 'keep.txt'), 'y'); fs.utimesSync(path.join(sd, 'keep.txt'), old, old);
  const d = realDiskDeps({ home: h, openAmong: () => () => false });
  const found = d.agencyLogs(NOW - DAY);
  assert.deepEqual(found.map((x) => x.path), [f]);
  d.gzipLogs([f]);
  assert.equal(fs.existsSync(f), false);
  assert.equal(fs.statSync(`${f}.gz`).mtimeMs, old.getTime());
  assert.equal(fs.statSync(`${f}.gz`).mode & 0o777, 0o640);
  assert.ok(fs.existsSync(path.join(sd, 'keep.txt')) && fs.existsSync(path.join(sd, 'new.log')));
  fs.rmSync(h, { recursive: true });
});

test('Agency logs: a .gz that is already there is never overwritten', () => {
  const q = quietLogs(1, { openAmong: () => () => false }), gz = `${q.files[0]}.gz`;
  fs.writeFileSync(gz, 'other');
  assert.match(q.deps.gzipLogs(q.files).get(q.files[0]).error, /already exists/);
  assert.equal(fs.readFileSync(gz, 'utf8'), 'other');
  assert.deepEqual(q.names(), ['000.log', '000.log.gz']);
  assert.equal(q.asked.length, 0, 'and lsof is not asked about it');
  q.done();
});

test('safeMode leaves gh cache alone; realOpenFresh fails closed; an Agency log is kept when it changed while its batch was compressed', async () => {
  const { d, log } = fake({ ghOld: [{ path: '/h/.cache/gh/00/x', size: GIB }] });
  await pass({ force: true, t: { safeMode: true } }, d);
  assert.ok(!log.cache.includes('/h/.cache/gh/00/x'));
  assert.equal(realOpenFresh('/definitely/not/there'), false, 'a gone path is not open');
  const q = quietLogs(2, { openAmong: () => () => false });
  let reads = 0;
  const r = q.deps.gzipLogs(q.files, { stop: () => { if (++reads === 2) fs.appendFileSync(q.files[0], 'late write\n'); return false; } });
  assert.match(r.get(q.files[0]).error, /changed while compressing/);
  assert.deepEqual(q.names(), ['000.log', '001.log.gz'], 'log kept, no gz, no temp left');
  assert.match(fs.readFileSync(q.files[0], 'utf8'), /line 0\n[^]*late write/);
  q.done();
});

test('realOpenFresh counts a path it cannot stat (permission denied) as open', { skip: process.getuid?.() === 0 }, () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-perm-'));
  fs.writeFileSync(path.join(h, 'a.log'), 'x'); fs.chmodSync(h, 0o000);
  try { assert.equal(realOpenFresh(path.join(h, 'a.log')), true); } finally { fs.chmodSync(h, 0o755); fs.rmSync(h, { recursive: true }); }
});

test('lane scratch: an ignored .engine-binary of a stopped run goes, one holding a checkout or not ignored stays, and a pushed clean checkout is removed whole', async () => {
  const { spawnSync } = await import('node:child_process');
  const { laneBuildOutputsIn, realDiskDeps } = await import('../src/disk-prune.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-lanescratch-'));
  const g = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  const origin = path.join(home, 'origin.git'); fs.mkdirSync(origin); g(origin, 'init', '-q', '--bare', '-b', 'main');
  const clone = path.join(home, 'clone'); spawnSync('git', ['clone', '-q', origin, clone]);
  fs.writeFileSync(path.join(clone, '.gitignore'), '.engine-binary/\n'); fs.writeFileSync(path.join(clone, 'a.txt'), 'a');
  g(clone, 'add', '.'); g(clone, 'commit', '-qm', 'init'); g(clone, 'push', '-q', 'origin', 'HEAD:main');
  const work = path.join(home, '.lane', 'work'); fs.mkdirSync(work, { recursive: true });
  const wt = path.join(work, 'stopped'); g(clone, 'worktree', 'add', '-q', '-b', 'lane/x', wt); g(wt, 'push', '-q', 'origin', 'lane/x');
  fs.mkdirSync(path.join(wt, '.engine-binary', 'v1'), { recursive: true }); fs.writeFileSync(path.join(wt, '.engine-binary', 'v1', 'bin'), 'x');
  fs.mkdirSync(path.join(wt, '.tmp-notes')); fs.writeFileSync(path.join(wt, '.tmp-notes', 'n.txt'), 'untracked work');
  fs.mkdirSync(path.join(wt, '.tmp-nested', 'inner'), { recursive: true }); fs.writeFileSync(path.join(wt, '.tmp-nested', 'inner', '.git'), 'gitdir: x');
  const found = laneBuildOutputsIn(wt).map((p) => path.relative(wt, p)).sort();
  assert.deepEqual(found, ['.engine-binary', '.tmp-notes']);
  const real = realDiskDeps({ home, laneRoots: [work], keepIgnored: true });
  assert.equal(real.ignored(path.join(wt, '.engine-binary')), true);
  assert.equal(real.ignored(path.join(wt, '.tmp-notes')), false);
  assert.match(real.pushedWhy(wt), /pushed to origin\/lane\/x/);
  assert.deepEqual(real.laneCheckouts().map((x) => [path.relative(work, x.dir), x.alive]), [['stopped', false]]);
  fs.rmSync(path.join(wt, '.tmp-notes'), { recursive: true });
  fs.rmSync(path.join(wt, '.tmp-nested'), { recursive: true });
  assert.equal(real.dirty(wt), true, 'ignored scratch that is not rebuildable output counts as unsaved until the build-output stage has removed it');
  fs.rmSync(path.join(wt, '.engine-binary'), { recursive: true });
  assert.equal(real.dirty(wt), false);
  g(wt, 'commit', '-q', '--allow-empty', '-m', 'local only');
  assert.equal(real.pushedWhy(wt), null);
});

test('idle session scratch: files/ with no checkout goes after 72 h, one with a checkout, a live lock or recent change stays', async () => {
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-idle-'));
  const ss = path.join(home, '.copilot', 'session-state'), old = new Date(Date.now() - 5 * 86400000);
  const mk = (n, files) => {
    const id = `00000000-0000-0000-0000-00000000000${n}`, dir = path.join(ss, id);
    for (const f of files) { const p = path.join(dir, 'files', f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); }
    return { id, dir };
  };
  const plain = mk(1, ['a.txt']), clone = mk(2, ['repo/.git/HEAD']), live = mk(3, ['a.txt']), fresh = mk(4, ['a.txt']);
  fs.writeFileSync(path.join(live.dir, `inuse.${process.pid}.lock`), '');
  for (const s of [plain, clone, live]) fs.utimesSync(s.dir, old, old);
  const got = realDiskDeps({ home }).idleSessionScratch(Date.now() - 72 * 3600000).map((x) => x.id);
  assert.deepEqual(got, [plain.id]);
  void fresh;
});

test('old sessions: a folder whose entries are untouched for 14 days goes, even when the folder itself was swept; a checkout, a live lock, a newer file or a new entry stays', async () => {
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-old-'));
  const ss = path.join(home, '.copilot', 'session-state'), old = new Date(Date.now() - 20 * 86400000);
  const mk = (n, files) => {
    const id = `00000000-0000-0000-0000-00000000001${n}`, dir = path.join(ss, id);
    for (const f of files) { const p = path.join(dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); fs.utimesSync(p, old, old); }
    return { id, dir };
  };
  const plain = mk(1, ['events.jsonl.gz']), clone = mk(2, ['files/repo/.git/HEAD']), live = mk(3, ['events.jsonl']), busy = mk(4, ['events.jsonl']), fresh = mk(5, ['events.jsonl']);
  fs.writeFileSync(path.join(live.dir, `inuse.${process.pid}.lock`), '');
  fs.utimesSync(path.join(busy.dir, 'events.jsonl'), new Date(), new Date());
  fs.mkdirSync(path.join(fresh.dir, 'files'));
  for (const s of [clone, live, busy]) fs.utimesSync(s.dir, old, old);
  fs.writeFileSync(path.join(plain.dir, 'workspace.yaml'), 'id: x\ncwd: /private/tmp/hp-1\nclient_name: github/cli\n');
  fs.utimesSync(path.join(plain.dir, 'workspace.yaml'), old, old);
  // plain's folder itself changed just now (a sweep added and removed an entry); only its entries count.
  const got = realDiskDeps({ home }).oldSessions(Date.now() - 14 * 86400000);
  assert.deepEqual(got.map((x) => [x.id, x.cwd, Math.round(x.changedAt)]), [[plain.id, '/private/tmp/hp-1', old.getTime()]]);
  assert.deepEqual(got.map((x) => [x.id, x.cwd, Math.round(x.changedAt)]), [[plain.id, '/private/tmp/hp-1', old.getTime()]]);
});

test('symlinked roots: a path spelled through a symlink is protected and open the same as its real path', async () => {
  const { realDiskDeps } = await import('../src/disk-prune.mjs');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-link-')));
  const real = path.join(home, 'code', 'copilot-worktrees.noindex', 'wt1'), link = path.join(home, 'code', 'copilot-worktrees');
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(path.join(home, 'code', 'copilot-worktrees.noindex'), link);
  const deps = realDiskDeps({ home, extraProtected: [real] });
  assert.ok(deps.protectedBy(path.join(link, 'wt1')));
  assert.ok(deps.protectedDirect(path.join(link, 'wt1')));
  const { realOpenFresh } = await import('../src/disk-prune.mjs');
  const fd = fs.openSync(path.join(real, 'f'), 'w');
  try { assert.ok(realOpenFresh(path.join(link, 'wt1'))); } finally { fs.closeSync(fd); }
});

test('under the floor, a cache a live process holds a file open in, or works in, survives the sweep, and the log names the pid', { skip: !path.isAbsolute(LSOF) && 'needs lsof' }, async () => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-held-')));
  const [held, cwd, idle] = CACHES.filter((c) => !c.includes('playwright')).map((c) => path.join(home, c));
  for (const d of [held, cwd, idle]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'f'), 'x'); for (const x of [path.join(d, 'f'), d]) fs.utimesSync(x, 1, 1); }
  const live = (script, dir) => new Promise((res) => { const c = spawn(process.execPath, ['-e', `${script}; console.log('up'); setInterval(() => {}, 1e6)`], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }); c.stdout.once('data', () => res(c)); });
  const kids = [await live(`require('fs').openSync(${JSON.stringify(path.join(held, 'f'))}, 'r')`, '/'), await live('0', cwd)], rows = [];
  try {
    const d = { ...realDiskDeps({ home, state: path.join(home, 'st') }), usage: () => ({ free: 60 * GIB, size: 460 * GIB }), buildOutputs: () => [], buildCommands: () => [], sessionScratch: () => [], sweepLog: (r) => rows.push(r) };
    await buildSweep({ if_due: true }, d);
    assert.deepEqual([held, cwd, idle].map((x) => fs.existsSync(path.join(x, 'f'))), [true, true, false]);
    assert.deepEqual(rows[0].open, [{ dir: held, pids: [kids[0].pid] }, { dir: cwd, pids: [kids[1].pid] }]);
  } finally { for (const k of kids) k.kill(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('scratch stays when a live Claude process has no working folder, even if the folder only goes missing at removal', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-cwd-')), dir = path.join(home, 'tmp', '-p', 'ended');
  const logs = path.join(home, '.claude', 'projects', '-p');
  for (const d of [dir, logs, path.join(home, '.claude', 'sessions')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(logs, 'ended.jsonl'), '{}');
  const sessionProbe = {
    ps: () => ({ status: 0, stdout: '  42 /opt/claude/versions/1\n' }),
    lsof: () => ({ status: 0, stdout: 'p42\nfcwd\nn/elsewhere\n' }),
    alive: (pid) => pid === 42,
  };
  const d = realDiskDeps({ home, sessionProbe });
  d.quietSince = () => true;
  assert.equal(d.sessionKeep(dir, DAY), null);
  sessionProbe.lsof = () => ({ status: 0, stdout: 'p42\nfcwd\n' });
  assert.throws(() => d.removeSession(dir), /working folder.*pid 42/);
  assert.ok(fs.existsSync(dir));
  assert.match(d.sessionKeep(dir, DAY), /working folder.*pid 42/);
  sessionProbe.lsof = () => ({ status: 1, stdout: 'p42\nfcwd\nn/elsewhere\n' });
  assert.match(d.sessionKeep(dir, DAY), /working folder.*pid 42/, 'a failed lsof can leave partial output');
  sessionProbe.alive = () => false;
  assert.equal(d.sessionKeep(dir, DAY), null, 'a process that exited after ps no longer holds the folder');
  sessionProbe.ps = () => ({ status: 1, stdout: '  11 node\n' });
  assert.match(d.sessionKeep(dir, DAY), /could not be listed/);
  sessionProbe.ps = () => ({ status: 0, stdout: '' });
  assert.match(d.sessionKeep(dir, DAY), /could not be listed/);
});

test('under the floor, only quiet scratch of an ended session with its git work saved goes, and a linked worktree goes through git', async () => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-ses-'))), tmp = path.join(home, 'tmp'), reg = path.join(home, '.claude', 'sessions'), ids = {};
  const g = (d, ...a) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' }).toString();
  const age = (p) => { if (fs.lstatSync(p).isDirectory()) for (const n of fs.readdirSync(p)) age(path.join(p, n)); fs.lutimesSync(p, 1, 1); };
  const mk = (name, project = '-p') => {
    const id = ids[name] = `00000000-0000-0000-0000-${String(Object.keys(ids).length).padStart(12, '0')}`, dir = path.join(tmp, project, id), log = path.join(home, '.claude', 'projects', project);
    fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(log, { recursive: true }); fs.writeFileSync(path.join(dir, 'f'), 'x'); fs.writeFileSync(path.join(log, `${id}.jsonl`), '{}');
    return dir;
  };
  const log = (name) => path.join(home, '.claude', 'projects', '-p', ids[name]);
  try {
    fs.mkdirSync(reg, { recursive: true });
    const origin = path.join(home, 'origin.git'), main = path.join(home, 'main');
    execFileSync('git', ['init', '-q', '--bare', origin]); execFileSync('git', ['init', '-q', main]); fs.writeFileSync(path.join(main, 'a'), 'a');
    g(main, 'add', '.'); g(main, 'commit', '-qm', 'a'); g(main, 'remote', 'add', 'origin', origin); g(main, 'push', '-q', 'origin', 'HEAD:refs/heads/x'); g(main, 'fetch', '-q');
    const dirs = Object.fromEntries(['ended', 'linked', 'locked', 'unsaved', 'bare', 'parent', 'running', 'talking', 'agent', 'nolog', 'fresh'].map((n) => [n, mk(n)]));
    dirs.unlisted = mk('unlisted', '-work-project');
    for (const n of ['linked', 'locked', 'unsaved']) g(main, 'worktree', 'add', '-q', '--detach', path.join(dirs[n], 'node_modules', 'wt'));
    g(main, 'worktree', 'lock', path.join(dirs.locked, 'node_modules', 'wt'));
    fs.writeFileSync(path.join(dirs.unsaved, 'node_modules', 'wt', 'new'), 'n');
    execFileSync('git', ['clone', '-q', '--bare', origin, path.join(dirs.bare, 'b.git')], { stdio: 'pipe' });
    execFileSync('git', ['clone', '-q', '-b', 'x', origin, path.join(dirs.parent, 'c')], { stdio: 'pipe' }); g(path.join(dirs.parent, 'c'), 'worktree', 'add', '-q', '--detach', path.join(home, 'outside'));
    fs.mkdirSync(path.join(log('agent'), 'subagents'), { recursive: true });
    age(tmp); age(path.join(home, '.claude', 'projects'));
    fs.writeFileSync(path.join(log('agent'), 'subagents', 'a.jsonl'), '{}'); fs.writeFileSync(`${log('talking')}.jsonl`, '{}'); fs.rmSync(`${log('nolog')}.jsonl`); fs.writeFileSync(path.join(dirs.fresh, 'f'), 'y');
    fs.writeFileSync(path.join(reg, 'me.json'), JSON.stringify({ pid: 101, sessionId: ids.running }));
    const sessionProbe = {
      ps: () => ({ status: 0, stdout: '  101 node\n  102 /bin/claude\n' }),
      lsof: (pid) => { assert.equal(pid, 102); return { status: 0, stdout: 'p102\nfcwd\nn/work/project\n' }; },
      alive: assert.fail,
    };
    const rows = [], d = { ...realDiskDeps({ home, state: path.join(home, 'st'), claudeTmp: tmp, sessionProbe, openFresh: () => false }), usage: () => ({ free: 60 * GIB, size: 460 * GIB }), buildOutputs: () => [], buildCommands: () => [], caches: () => [], sweepLog: (r) => rows.push(r) };
    const left = () => Object.keys(dirs).filter((n) => fs.existsSync(dirs[n])), all = left();
    await buildSweep({ dry_run: true }, d);
    await buildSweep({ if_due: true }, { ...d, usage: () => ({ free: 130 * GIB, size: 460 * GIB }) });
    fs.writeFileSync(path.join(reg, 'bad.json'), '{'); await buildSweep({ if_due: true }, d); fs.rmSync(path.join(reg, 'bad.json'));
    assert.deepEqual(left(), all, 'a dry run, a run above the floor and an unreadable session list remove nothing');
    await buildSweep({ if_due: true }, d);
    assert.deepEqual(left(), all.filter((n) => !['ended', 'linked'].includes(n)));
    assert.doesNotMatch(g(main, 'worktree', 'list'), new RegExp(ids.linked), 'git no longer lists the worktree');
    const why = Object.fromEntries(rows.at(-1).scratch_kept.map((x) => [Object.keys(dirs).find((n) => dirs[n] === x.dir), x.why]));
    assert.deepEqual(why, { locked: 'git would not remove a worktree in it', unsaved: 'a git checkout in it has uncommitted or untracked changes', bare: 'a git checkout in it could not be read', parent: 'a git repository in it has a worktree elsewhere', running: 'its session is running (pid 101)', nolog: 'its transcript could not be found', unlisted: 'an unlisted Claude session is running in its project (pid 102)' });
    assert.equal(rows.at(-1).kept['session scratch: its transcript changed within 6 h'], 2);
    assert.equal(rows.at(-1).kept['session scratch: it changed within 6 h'], 1);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('hang guard: a pass stuck past hangAfter records a hung row naming its phase and ends; one that finishes clears it', async () => {
  const { hangGuard } = await import('../src/disk-prune.mjs');
  let fire, cleared = false, code = null, t = 0;
  const rows = [], progress = {};
  const stop = hangGuard({ ms: 1000, progress, passLog: (r) => rows.push(r), exit: (c) => { code = c; }, setTimer: (fn) => { fire = fn; return 1; }, clearTimer: () => { cleared = true; }, now: () => t });
  progress.phase = 'session rows'; progress.phases = { caches: 5 };
  t = 2000; fire();
  assert.equal(code, 3);
  assert.deepEqual(rows, [{ at: new Date(0).toISOString(), action: 'hung', ms: 2000, phase: 'session rows', phases: { caches: 5 } }]);
  stop(); assert.ok(cleared);
  // pass() reports the phase it is in through opts.progress
  const p = {};
  await pass({ progress: p }, fake().d);
  assert.ok(p.phase);
  assert.equal(typeof p.phases, 'object');
});

function breakdownFixture(t, folders, du, state = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-state-'))) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-bd-'));
  for (const folder of folders) fs.mkdirSync(path.join(home, folder), { recursive: true });
  const exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', (p) => p === '/usr/sbin/taskpolicy' || exists(p));
  t.mock.method(childProcess, 'spawnSync', (cmd, args, opts) => {
    if (!args.includes('/usr/bin/du')) return { status: 1, stdout: '' }; // No host volume or swap readings.
    return du(path.basename(args.at(-1)), opts.timeout, [cmd, ...args.slice(0, -1)]);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return (prev, budget) => realDiskDeps({ home, state }).breakdown(prev, budget);
}

test('the daily breakdown can measure a previously stalled cache when macOS holds back background reads', (t) => {
  const breakdown = breakdownFixture(t, ['Library/Caches/five', 'Library/Caches/nine'], (name, timeout, command) => {
    if (command.includes('/usr/sbin/taskpolicy')) return { status: null, signal: 'SIGKILL', stdout: '' };
    assert.deepEqual(command, ['/usr/bin/nice', '-n', '10', '/usr/bin/du', '-sk']);
    assert.equal(timeout, name === 'five' ? 60000 : 600000);
    return { status: 0, stdout: `${name === 'five' ? 5120 : 9216}\t${name}\n` };
  });
  const b = breakdown({ stalled: ['Caches/five'] }, DP.breakdownBudget);
  assert.equal(b.roots.caches, 14 * 1048576);
  assert.equal(b.stalled, undefined);
  assert.equal(b.measurementReasons, undefined);
});

test('the daily row names missing cache sizes, keeps measured siblings and compares only complete totals', async (t) => {
  let failed = true;
  const breakdown = breakdownFixture(t, ['Library/Caches/five', 'Library/Caches/nine', 'Library/Caches/empty'], (name, timeout) => {
    if (name === 'five' && failed) return { status: 1, stdout: '' };
    if (name === 'five') assert.equal(timeout, 60000);
    return { status: 0, stdout: `${{ five: 5120, nine: 9216, empty: 0 }[name]}\t${name}\n` };
  });
  const f = fake({ freeGib: 690 }), rows = [];
  f.log.state = { breakdown: { at: NOW - DAY, roots: { caches: 14 * 1048576 } } };
  f.d.breakdown = breakdown;
  f.d.passLog = (row) => rows.push(row);
  await pass({ t: { growRow: 1 } }, f.d);
  assert.equal(rows[0].breakdown.why, 'daily');
  assert.deepEqual(rows[0].breakdown.stalled, ['Caches/five']);
  assert.deepEqual(rows[0].breakdown.measurementReasons, [{ name: 'Caches/five', reason: 'unreadable' }]);
  assert.deepEqual(rows[0].breakdown.grew, []);
  const partial = f.log.state.breakdown;
  assert.equal(partial.roots.caches, 9 * 1048576);
  failed = false;
  const next = breakdown(partial, DP.breakdownBudget);
  assert.equal(next.roots.caches, 14 * 1048576);
  assert.equal(next.stalled, undefined);
  assert.equal(next.top.find((x) => x.name === 'caches').grew, 0);
});

test('a cache walk that times out within the remaining budget cannot report an empty cache', (t) => {
  const breakdown = breakdownFixture(t, ['Library/Caches/slow'], (name, timeout) => {
    assert.ok(timeout > 0 && timeout <= 5000);
    return { status: null, signal: 'SIGKILL', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), stdout: `0\t${name}\n` };
  });
  const b = breakdown(undefined, 5000);
  assert.deepEqual(b.stalled, ['Caches/slow']);
  assert.deepEqual(b.unmeasured, ['caches']);
  assert.deepEqual(b.measurementReasons, [
    { name: 'Caches/slow', reason: 'timed_out' },
    { name: 'caches', reason: 'timed_out' },
  ]);
  assert.equal('caches' in b.roots, false);
});

test('a cache the walk never reached keeps its full allowance next time', (t) => {
  const breakdown = breakdownFixture(t, ['Library/Caches/late'], (name, timeout) => {
    assert.equal(timeout, 600000);
    return { status: 0, stdout: `1024\t${name}\n` };
  });
  const skipped = breakdown(undefined, 0);
  assert.equal(skipped.stalled, undefined);
  assert.deepEqual(skipped.unmeasured, ['Caches/late', 'caches']);
  assert.deepEqual(skipped.measurementReasons, [
    { name: 'Caches/late', reason: 'skipped' },
    { name: 'caches', reason: 'skipped' },
  ]);
  assert.equal(breakdown(skipped, DP.breakdownBudget).roots.caches, 1048576);
});

test('a breakdown preserves each reason when a cache or session total has multiple failures', (t) => {
  const folders = ['Library/Caches/a', 'Library/Caches/b', '.copilot/session-state/a', '.copilot/session-state/b'];
  const breakdown = breakdownFixture(t, folders, (name) => {
    if (name === 'a') return { status: 1, stdout: '' };
    return { status: null, signal: 'SIGKILL', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), stdout: '' };
  });
  const b = breakdown();
  for (const name of ['sessions', 'caches']) {
    assert.deepEqual(b.measurementReasons.filter((entry) => entry.name === name).map((entry) => entry.reason).sort(), ['timed_out', 'unreadable']);
  }
  assert.deepEqual(b.stalled, ['Caches/a', 'Caches/b']);
  assert.deepEqual(b.unmeasured, ['sessions', 'caches']);
});

test('a du killed for an unknown reason or unable to start is not reported as a timeout or unreadable folder', (t) => {
  const breakdown = breakdownFixture(t, ['Library/Caches/a', 'Library/Caches/b'], (name) => name === 'a'
    ? { status: null, signal: 'SIGKILL', stdout: '' }
    : { status: null, error: Object.assign(new Error('cannot start'), { code: 'ENOENT' }), stdout: null });
  const b = breakdown();
  assert.deepEqual(b.measurementReasons, [
    { name: 'Caches/a', reason: 'unknown' },
    { name: 'Caches/b', reason: 'unknown' },
    { name: 'caches', reason: 'unknown' },
  ]);
  assert.deepEqual(b.stalled, ['Caches/a', 'Caches/b']);
  assert.deepEqual(b.unmeasured, ['caches']);
});

test('a real breakdown distinguishes a locked cache, a skipped walk and a fully read cache', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-locked-'));
  const caches = path.join(home, 'Library', 'Caches'), locked = path.join(caches, 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.mkdirSync(path.join(caches, 'readable'));
  fs.writeFileSync(path.join(locked, 'file'), 'x');
  fs.writeFileSync(path.join(caches, 'readable', 'file'), 'x');
  fs.chmodSync(locked, 0);
  try {
    const breakdown = realDiskDeps({ home, state: path.join(home, '.state') }).breakdown;
    const skipped = breakdown(undefined, 0);
    assert.deepEqual(skipped.measurementReasons.filter((entry) => entry.name.startsWith('Caches/')).map((entry) => entry.reason), ['skipped', 'skipped']);
    const measured = breakdown(undefined, DP.breakdownBudget);
    assert.deepEqual(measured.measurementReasons.filter((entry) => entry.name.startsWith('Caches/')), [{ name: 'Caches/locked', reason: 'unreadable' }]);
    assert.ok(measured.unmeasured.includes('Caches/locked'));
    assert.ok(measured.roots.caches > 0);
  } finally {
    fs.chmodSync(locked, 0o700);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a subprocess actually cut off by the walk deadline is attributed to timeout', { skip: !fs.existsSync('/bin/sleep') }, (t) => {
  const run = childProcess.spawnSync;
  const breakdown = breakdownFixture(t, ['Library/Caches/slow'], (_name, timeout) =>
    run('/bin/sleep', ['10'], { encoding: 'utf8', timeout, killSignal: 'SIGKILL' }));
  const b = breakdown(undefined, 3000);
  assert.deepEqual(b.stalled, ['Caches/slow']);
  assert.deepEqual(b.measurementReasons, [
    { name: 'Caches/slow', reason: 'timed_out' },
    { name: 'caches', reason: 'timed_out' },
  ]);
});

test('a locked cache with a partial du total cannot shrink a folder, become a growth baseline or stick in the session index', (t) => {
  const folders = ['code', 'Library/Caches/locked', '.copilot/session-state/abc'];
  let partial = true;
  const breakdown = breakdownFixture(t, folders, (name) => ({
    status: partial ? 1 : 0, stdout: `${partial ? 1024 : 5120}\t${name}\n`,
  }));
  const b = breakdown({ roots: { code: 5 * 1048576, caches: 5 * 1048576, sessions: 5 * 1048576 }, sessionSizes: { abc: 5 * 1048576 } });
  assert.deepEqual(b.unmeasured, ['sessions', 'code', 'Caches/locked']);
  assert.ok(b.measurementReasons.some((entry) => entry.name === 'Caches/locked' && entry.reason === 'unreadable'));
  assert.equal(b.stalled, undefined);
  assert.equal(b.roots.caches, 1048576);
  assert.ok(b.top.every((x) => x.grew === 0));
  partial = false;
  const next = breakdown(b);
  assert.equal(next.sessionSizes.abc, 5 * 1048576);
  assert.equal(next.measurementReasons, undefined);
  assert.ok(next.top.every((x) => x.grew === 0));
});

test('the breakdown rebuilds a null session index from the folders on disk', (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-state-'));
  fs.writeFileSync(path.join(state, 'session-index.json'), 'null');
  const breakdown = breakdownFixture(t, ['.copilot/session-state/abc'], () => ({ status: 0, stdout: '5120\tabc\n' }), state);
  assert.equal(breakdown().roots.sessions, 5 * 1048576);
});

test('the breakdown retries an unanswered session instead of saving zero in its index', (t) => {
  let failed = true;
  const breakdown = breakdownFixture(t, ['code', '.copilot/session-state/abc'], (name) => {
    if (failed) return { status: 1, stdout: name === 'abc' ? '' : '  \n' };
    return { status: 0, stdout: `5120\t${name}\n` };
  });
  const first = breakdown();
  assert.deepEqual(first.unmeasured, ['sessions', 'code']);
  assert.equal('code' in first.roots, false);
  assert.equal('abc' in first.sessionSizes, false);
  failed = false;
  const second = breakdown(first);
  assert.equal(second.roots.sessions, 5 * 1048576);
  assert.equal(second.sessionSizes.abc, 5 * 1048576);
  assert.equal(second.top.find((x) => x.name === 'session abc').grew, 0);
});

test('a session missing from a full shortlist has no baseline when larger sessions go unread', (t) => {
  const prior = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`big${i}`, 3 * GIB]));
  const breakdown = breakdownFixture(t, ['.copilot/session-state/big0', '.copilot/session-state/small'], (id) =>
    id === 'big0' ? { status: 1, stdout: '' } : { status: 0, stdout: `2097152\t${id}\n` });
  const growth = (sessionSizes) => breakdown({ sessionSizes }).top.find((x) => x.name === 'session small').grew;
  assert.equal(growth(prior), 0);
  assert.equal(growth({ small: GIB }), GIB);
  assert.equal(growth({}), 2 * GIB);
});

test('breakdown budget: roots the walk did not reach are named unmeasured, not counted as empty', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-bd-')));
  fs.mkdirSync(path.join(home, 'code', 'x'), { recursive: true });
  fs.writeFileSync(path.join(home, 'code', 'x', 'f'), 'x'.repeat(8192));
  const deps = realDiskDeps({ home, state: path.join(home, 'state') });
  const spent = deps.breakdown(undefined, 0);
  assert.ok(spent.unmeasured.includes('code'));
  assert.equal('code' in spent.roots, false);
  const full = deps.breakdown(undefined);
  assert.ok(full.roots.code > 0);
  assert.equal(full.unmeasured, undefined);
});

test('keepIgnored ignores OS and build markers (.metadata_never_index, *.tsbuildinfo, .nyc_output, .vitest) while keeping unsaved files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-ign-markers-'));
  const sh = (...a) => execFileSync('/usr/bin/git', a, { cwd: root, stdio: 'pipe' });
  try {
    sh('init', '-q');
    fs.writeFileSync(path.join(root, '.gitignore'), '.metadata_never_index\n*.tsbuildinfo\n.nyc_output/\n.vitest/\n.env\nnotes.txt\n');
    sh('add', '.');
    sh('-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'init');
    fs.writeFileSync(path.join(root, '.metadata_never_index'), '');
    fs.mkdirSync(path.join(root, 'site', 'web'), { recursive: true });
    fs.writeFileSync(path.join(root, 'site', 'web', 'tsconfig.app.tsbuildinfo'), '{}');
    fs.mkdirSync(path.join(root, '.nyc_output')); fs.writeFileSync(path.join(root, '.nyc_output', 'x.json'), '{}');
    fs.mkdirSync(path.join(root, '.vitest')); fs.writeFileSync(path.join(root, '.vitest', 'cache'), '1');
    const deps = realDiskDeps({ home: root, keepIgnored: true });
    assert.equal(deps.dirty(root), false, 'rebuildable OS/build markers do not count as unsaved work');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'keep me');
    assert.equal(deps.dirty(root), true, 'other ignored files still count as unsaved work');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('realOpenSnapshot({ ignoreHardLinks: true }): ignores shared hard-linked binaries while keeping unique open files', { skip: !fs.existsSync('/usr/sbin/lsof') && 'needs /usr/sbin/lsof' }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-hl-')));
  const app = path.join(root, 'app'), cloneHl = path.join(root, 'clone-hl'), cloneUnique = path.join(root, 'clone-unique');
  fs.mkdirSync(app); fs.mkdirSync(cloneHl); fs.mkdirSync(cloneUnique);
  const origBin = path.join(app, 'browser');
  const linkBin = path.join(cloneHl, 'browser');
  const uniqFile = path.join(cloneUnique, 'framework');
  fs.writeFileSync(linkBin, 'bin');
  fs.linkSync(linkBin, origBin);
  fs.writeFileSync(uniqFile, 'fw');
  const child = spawn(process.execPath, ['-e', 'const fs=require("fs"); const fds=[fs.openSync(process.argv[1],"r"), fs.openSync(process.argv[2],"r")]; console.log("READY"); setTimeout(()=>{ for (const fd of fds) fs.closeSync(fd); }, 30000);', linkBin, uniqFile], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('child timeout')), 5000);
      child.stdout.once('data', () => { clearTimeout(t); res(); });
    });
    const strict = realOpenSnapshot();
    const clones = realOpenSnapshot({ ignoreHardLinks: true });
    assert.equal(strict(cloneHl) || strict(app), true, 'strict snapshot sees the open hard-linked inode under one of its links');
    assert.equal(clones(cloneHl), false, 'ignoreHardLinks skips nlink > 1 shared binary');
    assert.equal(clones(app), false, 'ignoreHardLinks skips every nlink > 1 link of that shared binary');
    assert.equal(clones(cloneUnique), true, 'ignoreHardLinks still keeps clone with nlink == 1 open file');
  } finally { child.kill(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('browser clones with cloneOpenSnapshot: uses batched snapshot refreshed when stale instead of per-folder openFresh', async () => {
  const leaked = ['/X/e.code_sign_clone/code_sign_clone.a', '/X/e.code_sign_clone/code_sign_clone.open', '/X/e.code_sign_clone/code_sign_clone.b', '/X/e.code_sign_clone/code_sign_clone.c', '/X/e.code_sign_clone/code_sign_clone.new'];
  const f = fake({ freeGib: 900, leaked, cloneAge: { [leaked[4]]: 600000 } });
  f.d.openFresh = () => { throw new Error('must not call per-folder openFresh when cloneOpenSnapshot is present'); };
  let snaps = 0, clock = 0;
  const realNow = Date.now;
  f.d.size = () => { clock += 6000; return GIB; };
  f.d.cloneOpenSnapshot = () => { snaps++; return (x) => x === leaked[1]; };
  Date.now = () => realNow() + clock;
  try {
    const r = await pass({ t: { safeMode: true } }, f.d);
    assert.deepEqual(f.log.cache, [leaked[0], leaked[2], leaked[3]]);
    assert.deepEqual(r.keeps['browser clones'], { 'a browser has it open': 1, 'changed within 1 h': 1 });
    assert.equal(snaps, 2, 'snapshot refreshed once past openSnapshotFresh');
  } finally { Date.now = realNow; }
});

test('safe mode with pruneUserTemp: reclaims quiet (24 h), closed, saved $TMPDIR scratch while keeping system, protected, recent and unsaved entries; respects scratchBudget', async () => {
  assert.equal(diskPruneSettings({ prune_user_temp: true }).pruneUserTemp, true);
  assert.equal(diskPruneSettings({}).pruneUserTemp, undefined);
  assert.ok(USER_TEMP_SKIP.test('TemporaryItems') && USER_TEMP_SKIP.test('MediaCache') && USER_TEMP_SKIP.test('node-compile-cache') && USER_TEMP_SKIP.test('com.microsoft.CompanyPortalMac.ssoextension') && USER_TEMP_SKIP.test('com.github.githubapp') && USER_TEMP_SKIP.test('org.webkit.WebKit') && !USER_TEMP_SKIP.test('brand-Bfx0aO') && !USER_TEMP_SKIP.test('com.microsoft.edgemac.R64vwQ'));
  const T = (n) => `/private/var/folders/x/y/T/${n}`;
  const scratchList = ['/private/tmp/old', T('brand-old'), T('brand-12h'), T('TemporaryItems'), T('MediaCache'), T('node-compile-cache'), T('AgentBundles'), T('open-dir'), T('unsaved-git')];
  const f = fake({ scratchList, cloneAge: { '/private/tmp/old': 7 * 3600000, [T('brand-old')]: 26 * 3600000, [T('brand-12h')]: 12 * 3600000 } });
  f.d.scratchSaved = (x) => (x === T('unsaved-git') ? 'a git checkout in it has commits that are not on a remote' : true);
  f.d.openSnapshot = () => (x) => x === T('open-dir');
  const r = await pass({ force: true, t: { safeMode: true, pruneUserTemp: true } }, f.d);
  assert.deepEqual(f.log.cache, ['/private/tmp/old', T('brand-old')]);
  assert.deepEqual(r.keeps.scratch, { 'changed within 24 h': 1, 'a git checkout in it has commits that are not on a remote': 1, 'a process has it open': 1 });

  // scratchBudget bounds the stage cleanly.
  const b = fake({ scratchList: [T('brand-1'), T('brand-2')], cloneAge: { [T('brand-1')]: 30 * 3600000, [T('brand-2')]: 30 * 3600000 } });
  b.d.scratchSaved = () => true;
  b.d.openSnapshot = () => () => false;
  await pass({ force: true, t: { safeMode: true, pruneUserTemp: true, scratchBudget: -1 } }, b.d);
  assert.deepEqual(b.log.cache, [], 'spent scratchBudget stops before removing');

  // scratchSaved handles regular files directly (e.g. copilot-tool-output-*.txt).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-file-ss-'));
  try {
    const plainFile = path.join(root, 'copilot-tool-output.txt');
    fs.writeFileSync(plainFile, 'hello');
    assert.equal(realDiskDeps({ home: root }).scratchSaved(plainFile), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test('build output is found in every worktree git lists for repositories under the repo roots, plain `git worktree add` ones outside the roots included; source and tracked folders are not', async () => {
  const { spawnSync } = await import('node:child_process');
  const { buildOutputsIn, reposUnder, realDiskDeps } = await import('../src/disk-prune.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-sweep-'));
  const g = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  const put = (f, body = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
  const repo = path.join(home, 'Projects', 'app'); fs.mkdirSync(repo, { recursive: true }); g(repo, 'init', '-q', '-b', 'main');
  put(path.join(repo, '.gitignore'), 'target/\n.build/\nnode_modules/\nDerivedData/\n'); put(path.join(repo, 'engine', 'Cargo.toml')); put(path.join(repo, 'Package.swift'));
  g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'init');
  const plain = path.join(home, 'elsewhere', 'p0-fix'); g(repo, 'worktree', 'add', '-q', '-b', 'p0-fix', plain);
  const orca = path.join(home, 'orca', 'workspaces', 'app', 'recovery-turn'); g(repo, 'worktree', 'add', '-q', '-b', 'recovery-turn', orca);
  for (const w of [repo, plain, orca]) {
    put(path.join(w, 'engine', 'target', 'CACHEDIR.TAG')); put(path.join(w, '.build', 'debug', 'x.o'));
    put(path.join(w, 'node_modules', '.cache', 'c')); put(path.join(w, 'node_modules', 'left', 'index.js')); put(path.join(w, 'ios', 'DerivedData', 'd'));
  }
  put(path.join(plain, 'src', 'target', 'keep.rs')); // a folder named target with no CACHEDIR.TAG is source
  const want = (w) => ['.build', 'engine/target', 'ios/DerivedData', 'node_modules/.cache'].map((p) => path.join(w, p));
  assert.deepEqual(buildOutputsIn(plain).sort(), want(plain));
  assert.deepEqual(reposUnder([path.join(home, 'Projects'), path.join(home, 'orca', 'workspaces')]).sort(), [orca, repo].sort());
  const d = realDiskDeps({ home, repoRoots: [path.join(home, 'Projects'), path.join(home, 'orca', 'workspaces')], laneRoots: [] });
  const real = (p) => fs.realpathSync(p);
  const found = d.buildOutputs().filter((x) => real(x.dir).startsWith(real(home)));
  assert.deepEqual(found.map((x) => real(x.dir)).sort(), [repo, plain, orca].flatMap(want).map(real).sort());
  for (const x of found) assert.equal(real(x.dir).startsWith(real(x.checkout) + '/'), true, `${x.dir} names its own worktree`);
  assert.equal(d.ignored(path.join(plain, 'node_modules', '.cache')), true);
  fs.rmSync(home, { recursive: true, force: true });
});

function colimaSweep(t, env = {}) {
  const home = '/fixture/.colima', lima = `${home}/_lima`, disks = `${lima}/_disks`, entries = new Map(), rows = [], lines = [], probes = [], writes = [];
  const volume = '/fixture-volume', agents = '/fixture/Library/LaunchAgents';
  const real = realDiskDeps({ home: '/fixture', volume, env, colimaJobDirs: [agents], readColimaPlist: () => null, extraProtected: [`${disks}/colima-held`, `${disks}/colima-held-file/datadisk`] });
  const put = (p, type = 'dir', extra = {}) => entries.set(p, {
    isDirectory: () => type === 'dir', isFile: () => type === 'file', isSymbolicLink: () => type === 'link',
    dev: 1n, ino: BigInt(entries.size + 1), ctimeNs: 1n, nlink: 1n, size: 64n * BigInt(GIB), blocks: 6291456n, ...extra,
  });
  for (const p of [volume, home, lima, disks, '/fixture/Library', agents]) put(p);
  const disk = (name, extra) => {
    const dir = `${disks}/colima-${name}`;
    put(dir); put(`${dir}/datadisk`, 'file', extra);
    return dir;
  };
  t.mock.method(fs, 'lstatSync', (p, opts) => {
    const st = entries.get(p);
    if (st instanceof Error) throw st;
    if (st) return { ...st }; // lstat returns a snapshot, not a live view of a changing file.
    if (opts?.throwIfNoEntry === false) return undefined;
    throw Object.assign(new Error(p), { code: 'ENOENT' });
  });
  t.mock.method(fs, 'readdirSync', (p) => {
    if (!entries.get(p)?.isDirectory()) throw new Error(p);
    return [...entries.keys()].filter((f) => path.dirname(f) === p).map((f) => path.basename(f));
  });
  const d = {
    ...real, now: () => NOW, usage: () => ({ free: 90 * GIB, size: 500 * GIB }),
    readSweep: () => ({}), writeSweep: (s) => writes.push(s), sweepLog: (r) => rows.push(r),
    caches: () => [], buildOutputs: () => [], tandemCacheTemps: () => [], sessionScratch: () => [], remove: assert.fail, size: assert.fail,
    openFresh: (p) => { probes.push(p); return false; },
  };
  return { home, lima, volume, agents, entries, put, disk, d, rows, lines, probes, writes };
}

function disposableColima(t) {
  const fixture = colimaSweep(t), { d, disk, entries } = fixture;
  const permissions = new Map(), instances = [], effects = [];
  const mark = (profile) => {
    const dir = disk(profile, { birthtimeNs: 1n });
    const { dev, ino, birthtimeNs } = entries.get(`${dir}/datadisk`);
    permissions.set(profile, { profile, disposable: true, dev, ino, birthtimeNs });
    return dir;
  };
  d.colima.simulation = { permissions, inventory: { complete: true, instances }, record: (name) => effects.push(name) };
  return { ...fixture, mark, permissions, instances, effects };
}

test('build-sweep simulates only an explicitly disposable Colima disk, and never counts it as freed', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { d, disk, mark, instances, effects, probes, rows, lines } = disposableColima(t);
  const unmarked = disk('throwaway-test', { birthtimeNs: 1n }), marked = mark('sample');
  instances.push({ name: 'colima-other', disks: ['colima-spare'] });
  await buildSweep({ dry_run: true }, d);
  assert.deepEqual([effects, rows], [[], []]);
  assert.deepEqual(probes, [unmarked, marked].map((dir) => `${dir}/datadisk`));
  probes.length = 0;
  const run = await buildSweep({}, d, (s) => lines.push(s));
  assert.deepEqual(effects, ['colima-sample']);
  assert.deepEqual(probes, [unmarked, marked, marked].map((dir) => `${dir}/datadisk`));
  assert.deepEqual(run.colima, { retained_disks: 2, allocated_bytes: 6 * GIB, incomplete: false });
  assert.equal(run.freed, 0);
  assert.deepEqual(run.removed, []);
  assert.doesNotMatch(JSON.stringify([rows, lines]), /throwaway-test|sample|fixture/);
});

test('build-sweep keeps Colima disks with stale permission, a profile, a link or a reference from another instance', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { d, mark, permissions, instances, put, home, lima, effects, entries } = disposableColima(t);
  mark('restored'); put(`${home}/restored`);
  mark('stopped'); put(`${lima}/colima-stopped`);
  put(`${mark('linked')}/in_use_by`, 'link');
  mark('shared'); instances.push({ name: 'colima-other', disks: ['colima-shared'] });
  mark('unconfirmed'); permissions.get('unconfirmed').disposable = 'true';
  mark('wrong'); permissions.set('wrong', { ...permissions.get('wrong'), profile: 'another' });
  const reused = mark('reused');
  entries.get(`${reused}/datadisk`).birthtimeNs++;
  const unknown = mark('unknown');
  delete entries.get(`${unknown}/datadisk`).ino;
  delete permissions.get('unknown').ino;
  await buildSweep({}, d);
  assert.deepEqual(effects, []);
});

test('build-sweep rechecks Colima ownership, all instances, open handles and disk identity before the simulated effect', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { d, mark, permissions, instances, put, home, lima, entries, effects } = disposableColima(t);
  const changes = {
    revoked: () => { permissions.delete('revoked'); },
    restored: () => { put(`${home}/restored`); },
    stopped: () => { put(`${lima}/colima-stopped`); },
    linked: (dir) => { put(`${dir}/in_use_by`, 'link'); },
    referenced: () => { instances.push({ name: 'colima-other', disks: ['colima-referenced'] }); },
    replaced: (dir) => { put(`${dir}/datadisk`, 'file', { ino: 999n }); },
    changed: (dir) => { entries.get(`${dir}/datadisk`).ctimeNs++; },
    opened: () => [42],
    unknown: () => true,
    withdrawn: () => { delete d.colima.simulation; },
  };
  const pending = new Map(Object.entries(changes).map(([profile, change]) => [mark(profile), change]));
  const seen = new Set();
  d.openFresh = (file) => {
    const dir = path.dirname(file);
    if (!seen.has(dir)) { seen.add(dir); return false; }
    const change = pending.get(dir);
    pending.delete(dir);
    return change(dir) ?? false;
  };
  await buildSweep({}, d);
  assert.equal(pending.size, 0);
  assert.deepEqual(effects, []);
});

test('build-sweep checks handles after the last Colima protection probe', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { d, mark, effects } = disposableColima(t);
  mark('sample');
  let checks = 0;
  const { protection } = d.colima;
  d.colima.protection = (...args) => { checks++; return protection(...args); };
  d.openFresh = () => checks > 1 ? [42] : false;
  await buildSweep({}, d);
  assert.equal(checks, 2);
  assert.deepEqual(effects, []);
});

test('build-sweep keeps disposable Colima data on an incomplete instance inventory or uncertain protection', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { d, mark, effects, agents, put } = disposableColima(t);
  mark('sample');
  const { simulation } = d.colima, { inventory } = simulation;
  for (const state of [null, { complete: false }, { instances: null }, { instances: [{ name: 'other' }] }]) {
    simulation.inventory = state && { ...inventory, ...state };
    await buildSweep({}, d);
  }
  simulation.inventory = inventory;
  put(`${agents}/other.plist`, 'file');
  await buildSweep({}, d);
  assert.deepEqual(effects, []);
});

test('build-sweep reports allocated Colima data without counting it as freed, even when the sweep removes nothing', async (t) => {
  const { buildSweep, buildSweepSummary } = await import('../src/disk-prune.mjs');
  const { disk, d, rows, lines, probes, writes } = colimaSweep(t);
  const dir = disk('private-test');
  const preview = await buildSweep({ dry_run: true }, d, (line) => lines.push(line));
  assert.deepEqual(preview.colima, { retained_disks: 1, allocated_bytes: 3 * GIB, incomplete: false });
  assert.equal(preview.freed, 0);
  assert.deepEqual(preview.removed, []);
  assert.deepEqual([rows, writes], [[], []]);
  assert.match(lines[0], /kept.*Colima.*3\.0 GiB allocated/i);
  assert.match(lines[0], /test records/);
  assert.match(lines[0], /visible.*open handle/i);
  assert.match(lines[0], /shared/i);
  assert.doesNotMatch(buildSweepSummary(preview), /would remove|start cold/);
  assert.match(buildSweepSummary(preview), /no agent on this Mac would see a change/i);
  const run = await buildSweep({ if_due: true }, d);
  const { action, ...row } = run;
  assert.equal(action, 'swept');
  assert.deepEqual(preview, { ...row, action: 'preview' });
  assert.deepEqual(rows, [row]);
  assert.deepEqual(writes.map((w) => w.at).filter(Boolean), [NOW]); assert.equal(writes.at(-1).at, NOW);
  assert.deepEqual(probes, [`${dir}/datadisk`, `${dir}/datadisk`]);
  assert.doesNotMatch(JSON.stringify([rows, lines]), /private-test|fixture/);
});

test('build-sweep skips stopped, linked, protected and open Colima disks and leaves uncertain allocations out', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { home, lima, entries, put, disk, d, rows, lines, probes } = colimaSweep(t);
  disk('stopped'); put(`${lima}/colima-stopped`);
  disk('alias'); put(`${lima}/colima-alias`, 'link');
  disk('profile'); put(`${home}/profile`);
  put(`${disk('linked')}/in_use_by`, 'link', { target: `${lima}/colima-stopped` });
  put(`${disk('dangling')}/in_use_by`, 'link', { target: `${lima}/missing` });
  disk('default'); disk('test-vault');
  disk('held'); disk('held-file');
  const open = disk('open'), missing = disk('unknown'), changed = disk('changed'), retained = disk('private-test');
  d.openFresh = (p) => {
    probes.push(p);
    if (p === `${open}/datadisk`) return [12345];
    if (p === `${missing}/datadisk`) return true;
    if (p === `${changed}/datadisk`) put(p, 'file', { ino: 999n });
    return false;
  };
  const run = async () => buildSweep({ if_due: true }, d, (s) => lines.push(s));
  const r = await run();
  assert.deepEqual(r.colima, { retained_disks: 1, allocated_bytes: 3 * GIB, incomplete: true });
  assert.deepEqual(probes, [open, missing, changed, retained].map((dir) => `${dir}/datadisk`));
  assert.match(lines.join(' '), /incomplete/i);
  assert.doesNotMatch(JSON.stringify([rows, lines]), /private-test|12345|fixture/);
  probes.length = 0;
  put(`${retained}/datadisk`, 'link');
  put(changed, 'link');
  put(`${open}/unexpected`, 'file');
  disk('hard', { nlink: 2n });
  entries.set(`${missing}/in_use_by`, Object.assign(new Error('private-test'), { code: 'EACCES', syscall: 'lstat' }));
  const other = disk('other');
  assert.deepEqual((await run()).colima, { retained_disks: 1, allocated_bytes: 3 * GIB, incomplete: true });
  assert.deepEqual(probes.splice(0), [`${other}/datadisk`]);
  put(`${lima}/colima-other`);
  assert.deepEqual((await run()).colima, { retained_disks: 0, allocated_bytes: 0, incomplete: true });
  put(lima, 'link');
  assert.equal((await run()).colima.incomplete, true);
  assert.deepEqual(probes, []);
  assert.doesNotMatch(JSON.stringify([rows, lines]), /private-test|12345|fixture/);
});

test('build-sweep records retained space with its own installed job and no cleanup candidates', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { agents, put, disk, d, probes, rows, writes } = colimaSweep(t);
  put(`${agents}/bot.ouro.housesitter.build-sweep.plist`, 'file');
  put(`${agents}/other.plist`, 'file');
  disk('held'); disk('held-file');
  const dir = disk('private-test'), access = [];
  for (const method of ['openSync', 'readFileSync', 'realpathSync', 'writeFileSync', 'appendFileSync', 'rmSync', 'unlinkSync', 'renameSync']) {
    t.mock.method(fs, method, () => { access.push(method); assert.fail(method); });
  }
  await buildSweep({ if_due: true }, d);
  assert.deepEqual(access, []);
  assert.deepEqual(rows[0].colima, { retained_disks: 1, allocated_bytes: 3 * GIB, incomplete: true });
  assert.deepEqual(probes, [`${dir}/datadisk`]);
  assert.equal(rows[0].freed, 0);
  assert.deepEqual(rows[0].removed, []);
  assert.deepEqual(writes.map((w) => w.at).filter(Boolean), [NOW]); assert.equal(writes.at(-1).at, NOW);
  assert.doesNotMatch(JSON.stringify(rows), /private-test|plist|fixture/);
});

test('build-sweep counts retained Colima data without following a linked job or treating it as complete', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { agents, put, mark, d, probes, effects } = disposableColima(t);
  const dir = mark('private-test');
  put(`${agents}/private.plist`, 'link');
  const reads = [];
  for (const method of ['readFileSync', 'realpathSync']) t.mock.method(fs, method, (p) => { reads.push(p); assert.fail(method); });
  for (const dry_run of [true, false]) {
    const r = await buildSweep({ dry_run }, d);
    assert.deepEqual(reads, []);
    assert.deepEqual(effects, []);
    assert.deepEqual(probes.splice(0), [`${dir}/datadisk`]);
    assert.deepEqual(r.colima, { retained_disks: 1, allocated_bytes: 3 * GIB, incomplete: true });
  }
});

test('build-sweep keeps previous cleanup and its log when a Colima probe is denied without a syscall', async (t) => {
  const { buildSweep, buildSweepSummary } = await import('../src/disk-prune.mjs');
  const { home, entries, disk, d, rows, writes, lines } = colimaSweep(t);
  disk('private-test');
  const cache = '/fixture/cache', removed = [];
  Object.assign(d, { caches: () => [cache], buildCommands: () => [], protectedDirect: () => null, quietSince: () => true, size: () => GIB, remove: (p) => removed.push(p) });
  d.openFresh = (p) => {
    if (p === cache) return false;
    throw Object.assign(new Error('private-test'), { code: 'ERR_ACCESS_DENIED' });
  };
  const r = await buildSweep({ if_due: true }, d, (s) => lines.push(s));
  assert.deepEqual(removed, [cache]);
  assert.deepEqual(writes.map((w) => w.at).filter(Boolean), [NOW]); assert.equal(writes.at(-1).at, NOW);
  assert.equal(rows[0].freed, GIB);
  assert.deepEqual(rows[0].colima, { retained_disks: 0, allocated_bytes: 0, incomplete: true });
  assert.doesNotMatch(JSON.stringify([r, lines, rows]), /private-test/);
  d.openFresh = () => false;
  const preview = await buildSweep({ dry_run: true }, d);
  assert.equal(preview.colima.retained_disks, 1);
  assert.deepEqual(preview.removed, [{ dir: cache, bytes: GIB }]);
  assert.match(buildSweepSummary(preview), /this preview.*only.*would remove/i);
  assert.match(buildSweepSummary(preview), /agents on this Mac may see slower builds/i);
  assert.doesNotMatch(buildSweepSummary(preview), /a real run removes/i);
  assert.match(buildSweepSummary(preview), /Colima data stays/i);
  d.openFresh = () => { throw new TypeError('programming error'); };
  await assert.rejects(buildSweep({ dry_run: true }, { ...d, caches: () => [] }), /programming error/);
  entries.set(home, Object.assign(new Error('private-test'), { code: 'ERR_ACCESS_DENIED' }));
  const blocked = await buildSweep({ dry_run: true }, { ...d, caches: () => [] });
  assert.equal(blocked.colima.incomplete, true);
  assert.doesNotMatch(JSON.stringify(blocked), /private-test/);
});

test('build-sweep does not attribute Colima allocations on another volume to the constrained one', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { volume, put, disk, d, probes } = colimaSweep(t);
  disk('private-test'); put(volume, 'dir', { dev: 2n });
  assert.deepEqual((await buildSweep({ dry_run: true }, d)).colima, { retained_disks: 0, allocated_bytes: 0, incomplete: true });
  assert.deepEqual(probes, []);
});

for (const key of ['COLIMA_HOME', 'LIMA_HOME', 'XDG_CONFIG_HOME']) test(`build-sweep leaves a custom ${key} layout unmeasured`, async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { home, entries, disk, d, probes } = colimaSweep(t, { [key]: '/elsewhere' });
  disk('private-test');
  if (key === 'XDG_CONFIG_HOME') {
    assert.equal((await buildSweep({ dry_run: true }, d)).colima.retained_disks, 1, 'Colima prefers an existing default folder to XDG');
    probes.length = 0;
    entries.delete(home);
  }
  assert.deepEqual((await buildSweep({ dry_run: true }, d)).colima, { retained_disks: 0, allocated_bytes: 0, incomplete: true });
  assert.deepEqual(probes, []);
});

test('build-sweep stops probing when a Colima parent changes and rejects a new attachment during the open check', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { lima, put, disk, d, probes } = colimaSweep(t);
  const first = disk('first'), second = disk('second');
  disk('third');
  d.openFresh = (p) => {
    probes.push(p);
    if (p === `${first}/datadisk`) put(`${first}/in_use_by`, 'link');
    if (p === `${second}/datadisk`) put(lima, 'link');
    return false;
  };
  const r = await buildSweep({ dry_run: true }, d);
  assert.deepEqual(r.colima, { retained_disks: 0, allocated_bytes: 0, incomplete: true });
  assert.deepEqual(probes, [`${first}/datadisk`, `${second}/datadisk`]);
});

test('build-sweep only checks Colima below the floor, before the margin and within the same time budget', async (t) => {
  const { buildSweep } = await import('../src/disk-prune.mjs');
  const { disk, d, probes } = colimaSweep(t);
  disk('private-test');
  let now = NOW;
  t.mock.method(Date, 'now', () => now);
  const run = (extra, overrides) => buildSweep({ if_due: true, t: { buildOutputBudget: 100, ...extra } }, { ...d, ...overrides });
  assert.equal((await run({ safeMode: true })).colima, undefined);
  assert.equal((await run({}, { usage: () => ({ free: 101 * GIB, size: 500 * GIB }) })).colima, undefined);
  let calls = 0;
  assert.equal((await run({}, { usage: () => ({ free: (calls++ ? 125 : 90) * GIB, size: 500 * GIB }) })).colima, undefined);
  const late = await run({}, { buildOutputs: () => { now += 100; return []; } });
  assert.equal(late.colima.incomplete, true);
  assert.deepEqual(probes, []);
  const timedOut = await run({}, { openFresh: (p, { until }) => { assert.equal(until, now + 100); now = until; return false; } });
  assert.deepEqual(timedOut.colima, { retained_disks: 0, allocated_bytes: 0, incomplete: true });
});

// Checkouts whose engine/target links to <cache>/wt-<name>. The newest finished build is `newest`, unless a test says otherwise.
function linkedBuilds() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-linked-'))), cache = path.join(home, '.cache', 'app-target');
  const old = new Date(Date.now() - 5 * 3600000), g = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' });
  const put = (f, body = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
  const age = (p, at = old) => { if (fs.lstatSync(p).isDirectory()) for (const n of fs.readdirSync(p)) age(path.join(p, n), at); fs.lutimesSync(p, at, at); }; // `recursive` would follow the links
  const main = path.join(home, 'Projects', 'app');
  put(path.join(main, 'engine', 'Cargo.toml')); put(path.join(main, 'engine', '.gitignore'), 'target\n');
  g(main, 'init', '-q', '-b', 'main'); g(main, 'add', '.'); g(main, 'commit', '-qm', 'init');
  const checkout = (name) => { const dir = path.join(home, 'elsewhere', name); g(main, 'worktree', 'add', '-q', '-b', name, dir); return dir; };
  const build = (name, { owner, tag = true, ready = true, at } = {}) => {
    const dir = path.join(cache, `wt-${name}`);
    put(path.join(dir, 'debug', 'app')); if (tag) put(path.join(dir, 'CACHEDIR.TAG')); if (ready) put(path.join(dir, '.tandem-ready'), ''); if (owner) put(path.join(dir, '.tandem-checkout'), `${owner}\n`);
    age(dir, at); return dir;
  };
  const link = (dir, to) => { fs.symlinkSync(to, path.join(dir, 'engine', 'target')); age(dir); };
  const linked = (name, o) => { const dir = checkout(name), to = build(name, { owner: dir, ...o }); link(dir, to); return { checkout: dir, dir: to }; };
  const newest = () => linked('newest', { at: new Date(Date.now() - 4 * 3600000) });
  const sweep = async ({ free = 10, commands = [], open = () => false, protect = [], idle = null, ...opts } = {}) => {
    const { buildSweep } = await import('../src/disk-prune.mjs');
    const real = realDiskDeps({ home, state: path.join(home, 'st'), openFresh: open, extraProtected: protect, repoRoots: [path.join(home, 'Projects')], laneRoots: [], sharedTmp: path.join(home, 'tmp') });
    const r = await buildSweep({ now: true, ...opts }, { ...real, usage: () => ({ free: free * GIB, size: 100 * GIB }), caches: () => [], sessionScratch: () => [], buildCommands: () => commands, size: () => GIB, idle, simulators: null, sessionImages: null, colima: null, readSweep: () => null, writeSweep: () => {}, sweepLog: () => {} });
    return { removed: r.removed.map((x) => path.basename(x.dir)).sort(), kept: r.kept };
  };
  return { home, cache, main, g, put, age, checkout, build, link, linked, newest, sweep, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test('a Rust build a checkout links to outside itself goes when idle and leaves an empty folder; in use, shared, not build output or newest finished ones stay', async () => {
  const f = linkedBuilds();
  try {
    const idle = f.linked('idle'), open = f.linked('open'), building = f.linked('building'), fresh = f.linked('fresh'), shared = f.linked('shared'), notBuild = f.linked('notes', { tag: false }), launchd = f.linked('launchd'), newest = f.newest();
    f.put(path.join(fresh.dir, 'debug', 'app'));
    f.link(f.checkout('sharer'), shared.dir);
    const other = f.checkout('other'); f.link(other, f.build('theirs', { owner: idle.checkout }));
    const crate = f.linked('crate'); f.put(path.join(crate.dir, 'Cargo.toml')); f.age(crate.dir);
    const repo = f.linked('repo'); f.put(path.join(repo.dir, 'src', '.git', 'HEAD')); f.age(repo.dir);
    const o = { commands: [`/usr/bin/rustc --out-dir ${building.checkout}/engine/target/debug/deps`], open: (p) => p === open.dir && [42], protect: [launchd.checkout] };
    const want = { 'launchd or Housesitter runs from it': 1, 'a process has it open': 1, 'a build is running in its checkout': 1, 'it changed within 0.5 h': 1, 'more than one link points to it': 1, 'it belongs to another checkout': 1, 'it is the newest finished build, which new checkouts copy': 1 };
    assert.deepEqual(await f.sweep({ ...o, dry_run: true }), { removed: ['wt-idle'], kept: want });
    assert.ok(fs.existsSync(path.join(idle.dir, 'debug', 'app')), 'a preview removes nothing');
    assert.deepEqual(await f.sweep(o), { removed: ['wt-idle'], kept: want });
    assert.deepEqual(fs.readdirSync(path.join(idle.checkout, 'engine', 'target')).sort(), ['.tandem-checkout', 'CACHEDIR.TAG'], 'the link still leads to a folder, for the next build');
    assert.equal(fs.readFileSync(path.join(idle.dir, '.tandem-checkout'), 'utf8'), `${idle.checkout}\n`);
    for (const x of [open, building, fresh, shared, notBuild, launchd, newest, crate, repo]) assert.ok(fs.existsSync(path.join(x.dir, 'debug', 'app')), `${x.dir} stays whole`);
    assert.deepEqual(fs.readdirSync(f.cache).filter((n) => n.includes('.gone-')), []);
    assert.deepEqual((await f.sweep(o)).removed, [], 'the empty folder is not taken again');
    f.put(path.join(idle.dir, 'notes.md')); f.age(idle.dir);
    assert.deepEqual((await f.sweep(o)).removed, [], "nor somebody's own files put there since");
    const rebuild = () => { f.put(path.join(idle.dir, '.rustc_info.json')); f.put(path.join(idle.dir, 'debug', 'app')); f.age(idle.dir); }; // cargo writes no tag into a folder that is there
    fs.rmSync(path.join(idle.dir, 'notes.md')); rebuild();
    assert.deepEqual((await f.sweep(o)).removed, ['wt-idle'], 'the next build goes too');
    rebuild(); fs.rmSync(idle.checkout, { recursive: true });
    fs.rmSync(path.join(other, 'engine', 'target')); // it names the same checkout as its owner
    fs.rmSync(path.join(f.cache, 'wt-theirs'), { recursive: true });
    assert.deepEqual((await f.sweep(o)).removed, ['wt-idle'], 'and so does one whose checkout has gone since');
  } finally { f.done(); }
});

test('git is asked about the link, not the folder it leads to; above the floor the checkout and the folder must both be quiet and closed', async () => {
  const f = linkedBuilds();
  try {
    f.newest();
    const idle = f.linked('idle'), busy = f.linked('busy'), fresh = f.linked('fresh'), open = f.linked('open'), unignored = f.linked('unignored');
    f.put(path.join(busy.checkout, 'notes.txt')); f.put(path.join(fresh.dir, 'debug', 'app'));
    f.put(path.join(unignored.checkout, 'engine', '.gitignore'), 'target/\n'); f.age(unignored.checkout);
    // Git writes each worktree's own files when it is made; age them, or every checkout counts as just used.
    f.age(path.join(f.main, '.git', 'worktrees'));
    const reflogs = fs.readdirSync(path.join(f.main, '.git', 'worktrees'), { recursive: true }).filter((n) => n.endsWith('logs/HEAD')).map((n) => path.join(f.main, '.git', 'worktrees', n));
    for (const l of reflogs) { fs.writeFileSync(l, fs.readFileSync(l, 'utf8').replace(/> \d+ /g, `> ${Math.floor(Date.now() / 1000) - 5 * 3600} `)); const at = new Date(Date.now() - 5 * 3600000); fs.utimesSync(l, at, at); }
    const r = await f.sweep({ free: 90, open: (p) => p === open.dir && [42] });
    assert.deepEqual(r.removed, ['wt-idle']);
    assert.deepEqual(r.kept, { 'its checkout changed within 2 h': 2, 'a process has its checkout open': 1, 'git does not ignore it': 1, 'it is the newest finished build, which new checkouts copy': 1 });
    void idle;
  } finally { f.done(); }
});

test('deleting ignored folders from an idle checkout leaves its build to go; a new or missing file Git knows of, or anything it cannot judge, keeps it', async () => {
  const f = linkedBuilds();
  try {
    f.put(path.join(f.main, '.gitignore'), 'node_modules\ncache\n'); f.put(path.join(f.main, 'docs', 'only.md')); f.put(path.join(f.main, 'engine', 'src', 'lib.rs'));
    f.g(f.main, 'add', '.'); f.g(f.main, 'commit', '-qm', 'more');
    const at = (h) => new Date(Date.now() - h * 3600000);
    const names = ['idle', 'untracked', 'edited', 'deleted', 'folder', 'moved', 'swapped', 'emptydir', 'ignoredin', 'nested', 'broken'];
    const all = Object.fromEntries(names.map((n) => [n, f.linked(n)])), newest = f.newest();
    const inn = (n, ...p) => path.join(all[n].checkout, ...p), quietly = (dir, act) => { act(); fs.utimesSync(dir, at(5), at(5)); };
    for (const n of names) f.put(inn(n, 'node_modules', 'dep', 'package.json'));
    f.put(inn('untracked', 'docs', 'mine.md')); fs.rmSync(inn('untracked', 'engine', 'src', 'lib.rs')); // both long ago, in other folders
    f.put(inn('ignoredin', 'cache', 'a')); f.put(inn('nested', 'cache', 'repo', '.git', 'HEAD')); f.put(inn('nested', 'cache', 'repo', 'b'));
    for (const x of [...Object.values(all), newest]) f.age(x.checkout);
    const logs = path.join(f.main, '.git', 'worktrees'); // the checkouts were made long ago too
    for (const n of fs.readdirSync(logs)) { const log = path.join(logs, n, 'logs', 'HEAD'); fs.writeFileSync(log, fs.readFileSync(log, 'utf8').replace(/> \d+ /g, `> ${Math.floor(at(5) / 1000)} `)); }
    f.age(logs);

    for (const n of ['idle', 'untracked']) fs.rmSync(inn(n, 'node_modules'), { recursive: true });
    f.put(inn('edited', 'engine', 'Cargo.toml'), 'changed');
    fs.rmSync(inn('deleted', 'engine', 'src', 'lib.rs')); // without Cargo.toml it would not be taken for a build at all
    fs.rmSync(inn('folder', 'docs'), { recursive: true });
    f.put(inn('moved', 'in.txt')); fs.utimesSync(inn('moved', 'in.txt'), at(5), at(5));
    fs.writeFileSync(inn('swapped', 'next'), 'other'); fs.utimesSync(inn('swapped', 'next'), at(5), at(5)); fs.renameSync(inn('swapped', 'next'), inn('swapped', 'engine', 'src', 'lib.rs'));
    quietly(inn('emptydir'), () => fs.mkdirSync(inn('emptydir', 'new')));
    fs.rmSync(inn('ignoredin', 'cache', 'a'));
    fs.rmSync(inn('nested', 'cache', 'repo', 'b'));
    quietly(inn('broken'), () => fs.writeFileSync(inn('broken', '.git'), 'gitdir: /nowhere\n')); fs.utimesSync(inn('broken', '.git'), at(5), at(5));
    fs.rmSync(inn('broken', 'node_modules'), { recursive: true });

    assert.deepEqual(await f.sweep({ free: 90 }), { removed: ['wt-idle', 'wt-untracked'], kept: { 'its checkout changed within 2 h': 9, 'it is the newest finished build, which new checkouts copy': 1 } });
    for (const n of names.slice(2)) assert.ok(fs.existsSync(path.join(all[n].dir, 'debug', 'app')), `${n} keeps its build`);
  } finally { f.done(); }
});

test('beside linked builds, one whose recorded checkout is gone goes; no record, a checkout that is there, an unmounted volume and the newest finished stay', async () => {
  const f = linkedBuilds();
  try {
    f.linked('a'); f.build('gone', { owner: path.join(f.home, 'elsewhere', 'gone') });
    f.build('norecord'); f.build('present', { owner: f.checkout('present') }); f.build('unmounted', { owner: '/Volumes/dp-not-mounted/app' });
    const dead = spawnSync('true').pid;
    for (const pid of [dead, process.pid]) f.build(`cut.housesitter.gone-${pid}`, { owner: path.join(f.home, 'elsewhere', 'gone') });
    const last = f.build('last', { owner: path.join(f.home, 'elsewhere', 'last'), at: new Date(Date.now() - 4 * 3600000) });
    assert.deepEqual((await f.sweep()).removed, ['wt-a', `wt-cut.housesitter.gone-${dead}`, 'wt-gone']);
    assert.deepEqual(fs.readdirSync(path.join(f.cache, 'wt-gone')).sort(), ['.tandem-checkout', 'CACHEDIR.TAG'], 'a checkout that only moved can still build through its link');
    assert.deepEqual(fs.readdirSync(f.cache).sort(), ['wt-a', 'wt-gone', `wt-cut.housesitter.gone-${process.pid}`, path.basename(last), 'wt-norecord', 'wt-present', 'wt-unmounted'].sort());
  } finally { f.done(); }
});

test('a linked build stays while a command names the link, and one directly under ~/code waits 24 h in safe mode', async () => {
  const f = linkedBuilds();
  try {
    const { sweepBuildOutput } = await import('../src/disk-prune.mjs');
    const polled = f.linked('polled'), loose = f.checkout('loose'), dir = path.join(f.home, 'code', 'loose-target');
    f.put(path.join(dir, 'CACHEDIR.TAG'), CARGO_TAG); f.put(path.join(dir, '.rustc_info.json'), '{}'); f.age(dir); f.link(loose, dir);
    f.newest();
    const real = realDiskDeps({ home: f.home, state: path.join(f.home, 'st'), repoRoots: [path.join(f.home, 'Projects')], laneRoots: [], sharedTmp: path.join(f.home, 'tmp') });
    const taken = (safeMode) => sweepBuildOutput({ t: { ...DP, safeMode, folderOnly: true }, deps: { ...real, buildCommands: () => [], sessionScratch: null, size: () => GIB }, dry: true, out: () => {}, keep: () => {}, isOpen: () => false }).removed.map((x) => x.dir).sort();
    assert.deepEqual(taken(false), [polled.dir, dir].sort());
    assert.deepEqual(taken(true), [polled.dir]);
    // Above the floor only the idle agents stage takes them: git has just made these checkouts.
    const idleSweep = (command) => f.sweep({ free: 90, dry_run: true, t: { idleAgents: true, idleAgentQuiet: 3600000 }, idle: () => ({ ...real.idle(), folders: () => [], processes: () => [{ command, cwd: '/' }] }) });
    assert.deepEqual((await idleSweep('sleep 30')).removed, ['loose-target', 'wt-polled']);
    assert.deepEqual((await idleSweep(`${polled.checkout}/engine/target/debug/app --poll`)).removed, ['loose-target']);
    assert.deepEqual((await f.sweep()).removed, ['loose-target', 'wt-polled']);
    fs.rmSync(path.join(loose, 'engine', 'target')); f.put(path.join(dir, 'notes.md')); f.age(dir);
    assert.deepEqual(standaloneCargoTargetsIn(path.dirname(dir)), [], "somebody's own files in the folder it left stay");
    f.put(path.join(dir, '.rustc_info.json'));
    assert.deepEqual(standaloneCargoTargetsIn(path.dirname(dir)).map((x) => x.dir), [dir]);
  } finally { f.done(); }
});

test('a slow search for build output still leaves its removals their own time, and folders that got none are counted', async (ctx) => {
  const { sweepBuildOutput } = await import('../src/disk-prune.mjs');
  let clock = Date.now(); ctx.mock.method(Date, 'now', () => clock);
  const sweep = (t, stageEnd) => {
    const kept = [], pause = (ms) => { clock += ms; };
    const buildOutputs = ({ until }) => { if (stageEnd) pause(until - Date.now()); else { assert.ok(until > Date.now() + 1000, 'the search has its own limit'); pause(60); } return ['a', 'b'].map((n) => ({ dir: `/w/${n}/target`, checkout: `/w/${n}` })); };
    const deps = { buildOutputs, buildCommands: () => [], quietSince: () => true, ignored: () => true, size: () => GIB, remove: () => pause(60) };
    const r = sweepBuildOutput({ t: { ...DP, ...t }, deps, dry: false, out: () => {}, keep: (_, why) => kept.push(why), isOpen: () => false, stageEnd });
    return { removed: r.removed.map((x) => x.dir), kept };
  };
  assert.deepEqual(sweep({ buildOutputBudget: 40 }), { removed: ['/w/a/target'], kept: ['out of time; it waits for the next run'] });
  assert.deepEqual(sweep({}, Date.now() + 2000).removed, ['/w/a/target', '/w/b/target'], 'with one end for both, a search that uses all its time leaves some');
});

test('when the search for links is cut short, every linked build stays; a checkout already searched is not searched again', async () => {
  const f = linkedBuilds();
  try {
    const { buildOutputsIn, linkedBuildsIn } = await import('../src/disk-prune.mjs');
    const idle = f.linked('idle'); f.build('gone', { owner: path.join(f.home, 'elsewhere', 'gone') }); f.newest();
    const links = [path.join(idle.checkout, 'engine', 'target')], keeps = (o) => linkedBuildsIn(links, o).map((x) => [path.basename(x.dir), x.keep]).sort();
    assert.deepEqual(keeps({}), [['wt-gone', undefined], ['wt-idle', undefined]]);
    const why = 'the search for other links to it ran out of time';
    assert.deepEqual(keeps({ partial: true }), [['wt-gone', why], ['wt-idle', why]]);
    const loose = path.join(f.home, 'code', 'loose-target'); f.put(path.join(loose, 'CACHEDIR.TAG'), CARGO_TAG); f.put(path.join(loose, '.rustc_info.json'), '{}');
    for (const n of ['sharer-a', 'sharer-b']) f.link(f.checkout(n), loose);
    const real = realDiskDeps({ home: f.home, state: path.join(f.home, 'st'), repoRoots: [path.join(f.home, 'Projects')], laneRoots: [], sharedTmp: path.join(f.home, 'tmp') });
    const keepOf = (o) => real.buildOutputs(o).find((x) => x.dir === loose).keep;
    assert.equal(keepOf(), 'more than one link points to it');
    assert.equal(keepOf({ until: 0 }), why, 'its links were not found, so it only looks unshared');

    const inside = path.join(f.home, 'elsewhere', 'newest', 'sub'), alias = path.join(f.home, 'alias');
    for (const n of ['sharer-a', 'sharer-b']) fs.rmSync(path.join(f.home, 'elsewhere', n), { recursive: true });
    f.put(path.join(inside, 'Cargo.toml')); f.put(path.join(inside, 'target', 'CACHEDIR.TAG')); fs.symlinkSync(path.join(f.home, 'elsewhere'), alias);
    const search = (skip) => { const found = []; const dirs = buildOutputsIn(alias, { links: found, skip }); return { dirs, links: found }; };
    assert.deepEqual(search(new Set()), { dirs: [path.join(alias, 'newest', 'sub', 'target')], links: ['idle', 'newest'].map((n) => path.join(alias, n, 'engine', 'target')) });
    assert.deepEqual(search(new Set([path.join(f.home, 'elsewhere', 'newest')])), { dirs: [], links: [path.join(alias, 'idle', 'engine', 'target')] });
  } finally { f.done(); }
});

test('build-sweep runs daily, and on every pass under the disk floor, where it judges each folder by itself, takes caches and stops past the floor', async () => {
  const { buildSweep, buildSweepSummary, diskPruneSettings } = await import('../src/disk-prune.mjs');
  const t = diskPruneSettings({ floor_gib: 100 });
  const o = (n) => ({ dir: `/h/Projects/${n}/engine/target`, checkout: `/h/Projects/${n}` });
  const mk = ({ free, last }) => {
    const low = free < 100, log = { removed: [], rows: [], state: null, quietAsked: [] };
    const d = {
      now: () => NOW, usage: () => ({ free: (free + log.removed.length) * GIB, size: 460 * GIB }), caches: () => ['/h/.npm/_cacache', '/h/Library/Caches/ms-playwright'], readSweep: () => ({ at: last }), writeSweep: (s) => { log.state = s; }, sweepLog: (r) => log.rows.push(r),
      buildOutputs: () => [o('idle'), o('busy'), o('open')], buildCommands: () => [], ignored: () => true, size: () => GIB, remove: (p) => log.removed.push(p),
      quietSince: (p, ms) => { log.quietAsked.push(ms); return !p.startsWith(low ? o('busy').dir : o('busy').checkout); }, openFresh: (p) => p === (low ? o('open').dir : o('open').checkout) && [42], open: () => { throw new Error('the snapshot is not used'); },
    };
    return { d, log };
  };
  let f = mk({ free: 130, last: NOW - 3600000 });
  assert.equal((await buildSweep({ if_due: true }, f.d)).action, 'not-due');
  assert.deepEqual(f.log.removed, []);
  assert.match((await buildSweep({ if_due: true }, mk({ free: 91, last: NOW - 3600000 }).d)).why, /under 92\.0 GiB/, 'with no floor set it is 20% of the volume');
  f = mk({ free: 95, last: NOW - 600000 });
  let r = await buildSweep({ if_due: true, t }, f.d);
  assert.match(r.why, /under 100\.0 GiB/);
  assert.deepEqual(f.log.removed, [o('idle').dir, '/h/.npm/_cacache'], 'Playwright browsers stay until free space is urgent');
  assert.deepEqual(new Set(f.log.quietAsked), new Set([30 * 60000]));
  assert.deepEqual(f.log.rows[0].kept, { 'it changed within 0.5 h': 1, 'a process has it open': 1 });
  assert.deepEqual(f.log.rows[0].open, [{ dir: o('open').dir, pids: [42] }]);
  assert.equal(f.log.state.at, NOW);
  f = mk({ free: 99.5, last: 0 });
  await buildSweep({ if_due: true, t: { ...t, margin: GIB / 4 } }, f.d);
  assert.deepEqual(f.log.removed, [o('idle').dir], 'it stops once free space is past the floor and its margin');
  f = mk({ free: 130, last: NOW - DAY });
  assert.equal((await buildSweep({ if_due: true }, f.d)).why, 'daily run');
  assert.deepEqual(f.log.removed, [o('idle').dir], 'above the floor, a checkout in use keeps its build, and caches stay');
  assert.deepEqual(new Set(f.log.quietAsked), new Set([2 * 3600000]));
  const nonempty = await buildSweep({ dry_run: true }, f.d);
  assert.equal(nonempty.colima, undefined);
  assert.match(buildSweepSummary(nonempty), /agents on this Mac may see slower builds/i);
  const empty = await buildSweep({ dry_run: true }, { ...f.d, buildOutputs: () => [] });
  assert.match(buildSweepSummary(empty), /no agent on this Mac would see a change/i);
  assert.doesNotMatch(buildSweepSummary(empty), /would remove/);
  const { repoRootsOf } = await import('../src/disk-prune.mjs');
  assert.deepEqual(repoRootsOf({ repo_roots: ['~/Projects', '/srv/code'] }, '/h'), { repoRoots: ['/h/Projects', '/srv/code'] });
  assert.deepEqual(repoRootsOf({ repo_roots: ['~/x', 3] }, '/h'), {}, 'a list with a non-folder keeps the default');
  f = mk({ free: 30, last: 0 });
  r = await buildSweep({ dry_run: true }, f.d);
  assert.equal(r.action, 'preview'); assert.deepEqual(f.log.removed, []); assert.deepEqual(f.log.rows, []); assert.equal(f.log.state, null);
});
