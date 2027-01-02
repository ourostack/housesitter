// Worktree hygiene: every disk-prune pass, whatever the free space and in safe mode too, finished worktrees go, merged
// branches go and finished sessions are archived, each only when proven saved and finished; anything unknown keeps it.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { HYGIENE, hygiene, hygieneSettings, prFacts, readTailGz, realHygieneDeps, sessionWaits, whyKeepBranch, whyKeepSession, whyKeepTip, whyKeepWorktree } from '../src/worktree-hygiene.mjs';
import { pass, realDiskDeps } from '../src/disk-prune.mjs';

const H = 3600000, GIB = 1073741824;
const NOW = Date.parse('2026-11-16T12:00:00Z');
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const anc = (pairs) => (x, y) => pairs.some(([p, q]) => p === x && q === y);

test('prFacts: an open PR, a closed PR at the tip, a merged PR after the tip; gh failing knows nothing', () => {
  assert.equal(prFacts([{ number: 1, state: 'OPEN', headRefName: 'f', headRefOid: A }], 'f', A).open, '#1');
  assert.match(prFacts([{ number: 2, state: 'CLOSED', headRefName: 'f', headRefOid: A }], 'f', A).done, /#2 closed at its tip/);
  assert.match(prFacts([{ number: 3, state: 'MERGED', headRefName: 'f', headRefOid: B }], 'f', A, anc([[A, B]])).done, /after its tip/);
  assert.equal(prFacts([{ number: 3, state: 'MERGED', headRefName: 'f', headRefOid: B }], 'f', A).done, null);
  assert.deepEqual(prFacts(null, 'f', A), { known: false, open: null, done: null, savedBy: null });
});

test('whyKeepTip: dirty, open PR, unpushed and unfinished keep; landed, a closed PR at the tip or a pushed detached head go', () => {
  const pr = (o = {}) => ({ known: true, open: null, done: null, savedBy: null, ...o });
  const base = { hung: false, dirty: false, unpushed: false, detached: false, landedBy: null, pr: pr() };
  assert.match(whyKeepTip({ ...base, hung: true }), /git did not answer/);
  assert.match(whyKeepTip({ ...base, dirty: true, landedBy: 'in origin/main' }), /uncommitted/);
  assert.match(whyKeepTip({ ...base, landedBy: 'in origin/main', pr: pr({ open: '#4' }) }), /open PR/);
  assert.match(whyKeepTip({ ...base, unpushed: true, landedBy: 'every changed path matches origin/main' }), /no remote has/);
  assert.equal(whyKeepTip({ ...base, unpushed: true, pr: pr({ done: 'PR #2 closed at its tip', savedBy: 'PR #2 closed at its tip' }) }), null);
  assert.match(whyKeepTip(base), /not landed/);
  assert.match(whyKeepTip({ ...base, pr: { known: false } }), /could not be read/);
  assert.equal(whyKeepTip({ ...base, landedBy: 'in origin/main' }), null);
  assert.equal(whyKeepTip({ ...base, detached: true }), null);
  assert.match(whyKeepTip({ ...base, detached: true, unpushed: true }), /no remote has/);
});

test('whyKeepWorktree: locked, held, release, keeper, prewarm, pooled, protected, used, open and recent are kept', () => {
  const done = { hung: false, dirty: false, unpushed: false, detached: false, landedBy: 'in origin/main', pr: null };
  const ok = { dir: '/r/wt/x', main: false, bare: false, locked: false, pool: false, protectedBy: null, usedBy: false, open: false, quiet: true, tip: done };
  assert.equal(whyKeepWorktree(ok), null);
  const kept = [
    [{ main: true }, /main checkout/], [{ locked: true }, /locked/], [{ bare: true }, /bare/],
    [{ dir: '/x/AgentBundles/y' }, /AgentBundles/], [{ dir: '/a/housesitter/releases/b' }, /release/],
    [{ dir: '/r/keeper-1' }, /keeper or prewarm/], [{ dir: '/r/copilot-prewarm-abc' }, /keeper or prewarm/],
    [{ pool: true }, /pool/], [{ pool: null }, /pool could not/], [{ protectedBy: 'launchd' }, /launchd/],
    [{ usedBy: true }, /session uses it/], [{ usedBy: null }, /could not be read/], [{ open: true }, /process/],
    [{ quiet: false }, /changed in the last 2 h/], [{ tip: { ...done, dirty: true } }, /uncommitted/], [{ tip: { ...done, unpushed: true } }, /no remote/],
  ];
  for (const [o, re] of kept) assert.match(whyKeepWorktree({ ...ok, ...o }), re, JSON.stringify(o));
  // The costly checks are not asked once a cheap rule keeps it.
  let asked = 0;
  whyKeepWorktree({ ...ok, locked: true, open: () => ++asked, tip: () => ++asked });
  assert.equal(asked, 0);
});

test('whyKeepBranch: checked out, named, recent or open kept; merged or ended at its tip deleted', () => {
  const ok = { name: 'f', isDefault: false, checkedOut: false, named: false, quiet: true, merged: true, pr: null };
  assert.equal(whyKeepBranch(ok), null);
  assert.match(whyKeepBranch({ ...ok, isDefault: true }), /default/);
  assert.match(whyKeepBranch({ ...ok, checkedOut: true }), /checked out/);
  assert.match(whyKeepBranch({ ...ok, named: true }), /session names it/);
  assert.match(whyKeepBranch({ ...ok, named: null }), /could not be read/);
  assert.match(whyKeepBranch({ ...ok, quiet: false }), /moved/);
  assert.match(whyKeepBranch({ ...ok, pr: { open: '#9' } }), /open PR/);
  assert.match(whyKeepBranch({ ...ok, merged: false }), /not on the default branch/);
  assert.equal(whyKeepBranch({ ...ok, merged: false, pr: { done: 'PR #2 closed at its tip' } }), null);
  assert.match(whyKeepBranch({ ...ok, merged: false, pr: { done: 'PR #2 merged after its tip' } }), /not on the default branch/);
});

test('whyKeepSession: running, automated, coordinating, recent, waiting, chat-only or open-PR sessions are not archived', () => {
  const done = { hung: false, dirty: false, unpushed: false, detached: false, landedBy: 'in origin/main', pr: null };
  const ok = { id: 's', remote: false, running: false, automation: false, coordinates: false, drain: false, idleAt: NOW - 7 * H, waits: [], tools: [], background: [], dir: '/w', exists: true, appPr: null, tips: [done] };
  assert.equal(whyKeepSession(ok, NOW), null);
  const kept = [
    [{ running: true }, /running/], [{ automation: true }, /automation/], [{ coordinates: true }, /coordinates/], [{ automation: null }, /could not be read/],
    [{ drain: true }, /drain/], [{ remote: true }, /cloud/], [{ idleAt: NOW - 5 * H }, /active in the last 6 h/], [{ idleAt: 0 }, /history/],
    [{ waits: ['ask_user'] }, /answer/], [{ tools: ['t1'] }, /tool call/], [{ background: ['shell'] }, /background/], [{ promise: "I'll look at 9am" }, /still to come/],
    [{ dir: null }, /chat/], [{ appPr: 'open' }, /PR is open/], [{ exists: false }, /missing/], [{ tips: [] }, /nothing says/],
    [{ tips: [{ ...done, landedBy: null, pr: { known: true, open: '#7' } }] }, /open PR/], [{ tips: [done, { ...done, dirty: true }] }, /uncommitted/],
  ];
  for (const [o, re] of kept) assert.match(whyKeepSession({ ...ok, ...o }, NOW), re, JSON.stringify(o));
});

test('hygieneSettings: defaults, host overrides, and nonsense keeps the default', () => {
  assert.deepEqual(hygieneSettings(), HYGIENE);
  const s = hygieneSettings({ enabled: false, quiet_hours: 4, session_idle_hours: 12, gh_lookups: 3, branch_gh_lookups: 9, branches_per_pass: 50, flag_only: true, budget_minutes: 'x' });
  assert.equal(s.enabled, false); assert.equal(s.quietMs, 4 * H); assert.equal(s.sessionIdleMs, 12 * H);
  assert.equal(s.ghLookups, 3); assert.equal(s.branchGhLookups, 9); assert.equal(s.branchesPerPass, 50); assert.equal(s.flagOnly, true); assert.equal(s.budgetMs, HYGIENE.budgetMs);
});

// A fake repository and app for the stage itself.
function fakeDeps(o = {}) {
  const log = { archived: [], removed: [], deleted: [], logs: [] };
  const done = { hung: false, dirty: false, unpushed: false, detached: false, landedBy: 'in origin/main', pr: { known: true, open: null, done: null, savedBy: null } };
  const wts = o.wts || [{ dir: '/r', main: true, branch: 'main', head: A }, { dir: '/wt/done', branch: 'feat', head: A }, { dir: '/wt/s1', branch: 's1', head: A }];
  const d = {
    sessions: async () => (o.sessions === null ? null : o.sessions || [{ id: 's1-session', remote: false, running: false, automation: false, coordinates: false, drain: false, idleAt: NOW - 9 * H, dir: '/wt/s1', exists: true, appPr: null, tips: [done] }]),
    pool: () => (o.pool === undefined ? new Set() : o.pool),
    inPool: (p, dir) => p.has(dir),
    appUsers: () => o.users || [{ p: '/wt/s1', sid: 's1-session' }],
    readUsers: async () => d.appUsers().filter((r) => !log.archived.includes(r.sid)),
    usersOf: (rows, dir) => rows.filter((r) => r.p === dir).map((r) => r.sid),
    appBranches: () => new Set(o.named || []),
    repos: () => ['/r'],
    fetch: () => {},
    prs: () => o.prs || [],
    worktrees: () => wts.filter((w) => !log.removed.includes(w.dir)),
    protectedBy: () => null,
    open: (dir) => (o.open || []).includes(dir),
    quiet: () => true,
    tip: (repo, w) => ({ ...done, ...(o.tips?.[w.dir] || {}) }),
    cwdHeld: (dir) => (o.cwd || []).includes(dir),
    size: () => GIB,
    remove: (repo, dir) => { log.removed.push(dir); return true; },
    defaultBranch: () => ({ ref: 'refs/remotes/origin/main', short: 'origin/main', name: 'main' }),
    merged: () => new Set(o.merged || ['main', 'old']),
    branches: () => o.branches || [{ name: 'main', sha: A, movedAt: 0 }, { name: 'old', sha: B, movedAt: 0 }, { name: 'feat', sha: A, movedAt: 0 }],
    isAncestor: () => false,
    deleteBranch: (repo, name) => { log.deleted.push(name); return true; },
    archive: async (id) => { log.archived.push(id); return o.archiveFail ? { ok: false, error: 'no' } : { ok: true }; },
    log: (r) => log.logs.push(r),
  };
  return { d, log };
}

test('hygiene: a session whose agent promised a later look stays open and is listed with its words; the finished one goes', async () => {
  const base = (await fakeDeps().d.sessions())[0];
  const { d, log } = fakeDeps({ sessions: [base, { ...base, id: 'promised-session', dir: '/wt/p', promise: "I'll look at 9am" }] });
  const lines = [];
  const r = await hygiene(HYGIENE, d, { now: NOW, dry: false, out: (l) => lines.push(l) });
  assert.deepEqual(log.archived, ['s1-session']);
  assert.deepEqual(r.promised, [{ id: 'promised-session', dir: '/wt/p', said: "I'll look at 9am" }]);
  assert.ok(lines.some((l) => l.includes('promised') && l.includes("I'll look at 9am")));
});

test('hygiene: archives the finished session first, then removes its worktree and the finished one, then merged branches', async () => {
  const { d, log } = fakeDeps();
  const r = await hygiene(HYGIENE, d, { now: NOW, dry: false });
  assert.deepEqual(log.archived, ['s1-session']);
  assert.deepEqual(log.removed, ['/wt/done', '/wt/s1']);
  // feat was checked out at /wt/done, which is now gone, so it is deleted along with old, which is merged.
  assert.deepEqual(log.deleted.sort(), ['old']);
  assert.equal(r.bytes, 2 * GIB);
  const restore = log.logs.map((x) => x.restore);
  assert.ok(restore.includes('git worktree add /wt/done feat') && restore.includes(`git branch old ${B}`));
});

test('hygiene: a dry run changes nothing but reports the same', async () => {
  const { d, log } = fakeDeps();
  const r = await hygiene(HYGIENE, d, { now: NOW, dry: true });
  assert.deepEqual([log.archived, log.removed, log.deleted, log.logs], [[], [], [], []]);
  assert.deepEqual([r.sessions.length, r.worktrees.length, r.branches.map((b) => b.branch)], [1, 2, ['old']]);
});

test('hygiene: flag_only lists the session and leaves it and its worktree; a failed archive keeps its worktree', async () => {
  let f = fakeDeps();
  let r = await hygiene({ ...HYGIENE, flagOnly: true }, f.d, { now: NOW, dry: false });
  assert.deepEqual(r.flagged.map((x) => x.id), ['s1-session']);
  assert.deepEqual([f.log.archived, f.log.removed], [[], ['/wt/done']]);
  f = fakeDeps({ archiveFail: true });
  r = await hygiene(HYGIENE, f.d, { now: NOW, dry: false });
  assert.deepEqual(f.log.removed, ['/wt/done']);
  assert.equal(r.keeps['hygiene sessions']['the app did not archive it'], 1);
});

test('hygiene: a live cwd, an open file, the pool or unreadable app data keeps a worktree; a checked-out branch is kept', async () => {
  let f = fakeDeps({ cwd: ['/wt/done'], open: ['/wt/s1'] });
  await hygiene(HYGIENE, f.d, { now: NOW, dry: false });
  assert.deepEqual(f.log.removed, []);
  assert.ok(!f.log.deleted.includes('feat'));
  f = fakeDeps({ pool: null, sessions: null });
  const r = await hygiene(HYGIENE, f.d, { now: NOW, dry: false });
  assert.deepEqual(f.log.removed, []);
  assert.equal(r.keeps['hygiene worktrees']["the app's worktree pool could not be read"], 2);
});

test('hygiene: an open PR keeps the branch; a closed PR at its tip deletes it; caps bound a pass', async () => {
  const branches = [{ name: 'open1', sha: A, movedAt: 0 }, { name: 'closed1', sha: B, movedAt: 0 }, { name: 'closed2', sha: C, movedAt: 0 }];
  const prs = [{ number: 1, state: 'OPEN', headRefName: 'open1', headRefOid: A }, { number: 2, state: 'CLOSED', headRefName: 'closed1', headRefOid: B }, { number: 3, state: 'CLOSED', headRefName: 'closed2', headRefOid: C }];
  let f = fakeDeps({ branches, prs, merged: ['main'], wts: [{ dir: '/r', main: true, branch: 'main', head: A }] });
  await hygiene(HYGIENE, f.d, { now: NOW, dry: false });
  assert.deepEqual(f.log.deleted, ['closed1', 'closed2']);
  f = fakeDeps({ branches, prs, merged: ['main'], wts: [{ dir: '/r', main: true, branch: 'main', head: A }] });
  const r = await hygiene({ ...HYGIENE, branchesPerPass: 1 }, f.d, { now: NOW, dry: false });
  assert.deepEqual(f.log.deleted, ['closed1']);
  assert.equal(r.keeps['hygiene branches']['the per-pass deletion cap was reached'], 1);
});

test('hygiene: a list too long for one pass goes on where the last one stopped, so its last entries are reached', async () => {
  const names = Array.from({ length: 9 }, (_, i) => `n${i}`);
  const wts = [{ dir: '/r', main: true, branch: 'main', head: A }, ...names.map((n) => ({ dir: `/wt/${n}`, branch: n, head: A }))];
  // The first six stay for good, as unsaved work does. There is time for four worktrees a pass.
  const tips = Object.fromEntries(names.slice(0, 6).map((n) => [`/wt/${n}`, { dirty: true }]));
  const { d, log } = fakeDeps({ wts, tips, sessions: [] });
  let saved = {}, looked = 0;
  Object.assign(d, { places: () => saved, savePlaces: (p) => { saved = p; } });
  const quiet = d.quiet; d.quiet = (...x) => { looked++; return quiet(...x); };
  const run = async (dry = false) => { looked = 0; return await hygiene(HYGIENE, d, { now: NOW, dry, late: () => looked >= 4 }); };
  await run();
  assert.deepEqual(log.removed, []);
  await run(true);
  assert.equal(saved['worktrees /r'], '/wt/n4', 'a dry run leaves the place alone');
  await run();
  assert.deepEqual(log.removed, ['/wt/n6', '/wt/n7']);
  await run();
  assert.deepEqual(log.removed, ['/wt/n6', '/wt/n7', '/wt/n8']);
});

test('hygiene: sessions and branches that had no turn come first in the next pass', async () => {
  const done = { hung: false, dirty: false, unpushed: false, landedBy: 'in origin/main' };
  const sessions = ['s1', 's2', 's3'].map((id) => ({ id, remote: false, running: false, automation: false, coordinates: false, idleAt: NOW - 9 * H, dir: `/wt/${id}`, exists: true, tips: [done] }));
  const branches = ['b1', 'b2', 'b3'].map((name) => ({ name, sha: A, movedAt: 0 }));
  const { d } = fakeDeps({ wts: [{ dir: '/r', main: true, branch: 'main', head: A }], sessions, branches, merged: ['b1', 'b2', 'b3'] });
  let saved = {};
  Object.assign(d, { places: () => saved, savePlaces: (p) => { saved = p; } });
  const t = { ...HYGIENE, archivesPerPass: 1, branchesPerPass: 1 };
  const r = [];
  for (let i = 0; i < 3; i++) r.push(await hygiene(t, d, { now: NOW, dry: false }));
  assert.deepEqual(r.map((x) => x.sessions[0].id), ['s1', 's2', 's3']);
  assert.deepEqual(r.map((x) => x.branches[0].branch), ['b1', 'b2', 'b3']);
});

test('hygiene: worktrees and branches both get their turn when neither list fits in a pass', async () => {
  const wts = [{ dir: '/r', main: true, branch: 'main', head: A }, ...['w0', 'w1', 'w2', 'w3', 'w4', 'w5'].map((n) => ({ dir: `/wt/${n}`, branch: n, head: A }))];
  const tips = Object.fromEntries(wts.slice(1, 6).map((w) => [w.dir, { dirty: true }]));
  let looked = 0, saved = {};
  const branch = (name, moved) => ({ name, sha: A, get movedAt() { looked++; return moved; } });
  const { d, log } = fakeDeps({ wts, tips, sessions: [], merged: ['x9'], branches: [branch('w0', 0), ...['x1', 'x2', 'x3', 'x4', 'x5'].map((n) => branch(n, NOW)), branch('x9', 0)] });
  Object.assign(d, { places: () => saved, savePlaces: (p) => { saved = p; }, quiet: () => { looked++; return true; } });
  for (let i = 0; i < 8; i++) { looked = 0; await hygiene(HYGIENE, d, { now: NOW, dry: false, late: () => looked >= 2 }); assert.ok(looked <= 2); }
  assert.deepEqual(log.removed, ['/wt/w5']);
  assert.deepEqual(log.deleted, ['x9']);
});

test('hygiene: a list that could not be read keeps its place', async () => {
  const { d } = fakeDeps({ sessions: null });
  const before = { sessions: 's2', 'worktrees /r': '/wt/s1', 'branches /r': 'old' };
  let saved = before;
  Object.assign(d, { places: () => saved, savePlaces: (p) => { saved = p; }, branches: () => null });
  const r = await hygiene(HYGIENE, d, { now: NOW, dry: false });
  assert.deepEqual(saved, { sessions: 's2', 'branches /r': 'old' });
  assert.equal(r.keeps['hygiene branches']['git did not list its branches'], 1);
  saved = before; d.worktrees = () => null;
  await hygiene(HYGIENE, d, { now: NOW, dry: false });
  assert.deepEqual(saved, before);
});

test('hygiene: slow compressed histories do not stop a later finished session from being archived', async (t) => {
  let clock = 1000, cost = {};
  const create = fs.createReadStream;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(fs, 'createReadStream', (file, ...rest) => { clock += cost[path.basename(path.dirname(String(file)))] || 0; return create(file, ...rest); });
  // Sessions get 10 s of the 20 s. Either two histories fit in that, or each of the first two takes more than all of it.
  for (const [costs, passes] of [[{ s1: 4000, s2: 4000, s3: 4000 }, 2], [{ s1: 11000, s2: 11000, s3: 1000 }, 3]]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-gz-turns-')), copilotHome = path.join(root, '.copilot'), old = new Date(NOW - 10 * H);
    try {
      const rows = ['s1', 's2', 's3'].map((id) => {
        const sdir = path.join(copilotHome, 'session-state', id), file = path.join(sdir, 'events.jsonl.gz');
        fs.mkdirSync(sdir, { recursive: true });
        fs.writeFileSync(file, zlib.gzipSync(`${JSON.stringify(id === 's3' ? { type: 'session.task_complete', data: {} } : { type: 'user_input.requested', data: { requestId: 'r' } })}\n`));
        fs.utimesSync(file, old, old);
        return { id, dir: root, running: 0, loc: 'local', updated: old.toISOString(), pr: null };
      });
      const real = realHygieneDeps({ home: root, copilotHome, state: path.join(root, 'state'), canon: (p) => p, drains: () => new Set(), q: async (sql) => (sql.includes('LEFT JOIN worktrees') ? rows : []) });
      const { d, log } = fakeDeps();
      Object.assign(d, { repos: () => [], places: real.places, savePlaces: real.savePlaces });
      d.sessions = async (...a) => { const list = await real.sessions(...a); for (const s of list) s.tips = () => [{ landedBy: 'in origin/main' }]; return list; };
      cost = costs;
      for (let i = 1; i <= passes; i++) {
        assert.deepEqual(log.archived, [], `before pass ${i}`);
        await hygiene({ ...HYGIENE, budgetMs: 20000 }, d, { now: NOW, dry: false });
      }
      assert.deepEqual(log.archived, ['s3']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('hygiene: with a full PR list, a worktree or branch stays until its own lookup answers, whichever goes first', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-open-pr-')));
  try {
    const repo = path.join(root, 'code', 'r'), at = (n) => path.join(root, 'wt', n), heads = { a: A, b: B, z: C };
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    for (const n of Object.keys(heads)) fs.mkdirSync(at(n), { recursive: true });
    const listing = [`worktree ${repo}\nHEAD ${A}\nbranch refs/heads/main`, ...Object.entries(heads).map(([n, sha]) => `worktree ${at(n)}\nHEAD ${sha}\nbranch refs/heads/${n}`)].join('\n\n');
    // Git says every commit has landed; only a lookup of its own shows that a, z or old has an open PR. The full list has z's merged PR and one other.
    const branches = ['gone', 'old'], refs = (args) => branches.map((n) => (args[1].startsWith('--merged') ? n : `${n}\t${A}\t1`)).join('\n');
    let deleted = [];
    const git = (_, args) => {
      if (args[0] === 'update-ref') deleted.push(args[2].slice('refs/heads/'.length));
      return { status: 0, stdout: { worktree: listing, 'symbolic-ref': 'refs/remotes/origin/main', 'for-each-ref': refs(args) }[args[0]] || '' };
    };
    const pr = (number, state, headRefName, headRefOid) => ({ number, state, headRefName, headRefOid });
    fs.writeFileSync(path.join(root, 'all'), JSON.stringify([pr(8, 'MERGED', 'z', C), pr(9, 'MERGED', 'other', 'd'.repeat(40))]));
    fs.writeFileSync(path.join(root, 'a'), JSON.stringify([pr(1, 'OPEN', 'a', A)]));
    fs.writeFileSync(path.join(root, 'z'), JSON.stringify([pr(8, 'MERGED', 'z', C), pr(2, 'OPEN', 'z', C)]));
    fs.writeFileSync(path.join(root, 'old'), JSON.stringify([pr(3, 'OPEN', 'old', A)]));
    for (const n of ['b', 'gone']) fs.writeFileSync(path.join(root, n), '[]');
    const gh = path.join(root, 'gh'), calls = path.join(root, 'calls');
    fs.writeFileSync(gh, `#!/bin/sh\n[ "$3" = --head ] || exec cat "${root}/all"\necho "$4" >> "${calls}"\n[ -f "${root}/down" ] && exit 1\nexec cat "${root}/$4"\n`, { mode: 0o755 });
    const run = async (from, branchGhLookups = 1) => {
      deleted = [];
      const state = fs.mkdtempSync(path.join(root, 'state-')), removed = [];
      fs.rmSync(calls, { force: true });
      const d = realHygieneDeps({
        home: root, copilotHome: path.join(root, '.copilot'), state, git, hung: new Set(), gitCommon: (p) => path.join(p, '.git'), fetch: () => {}, ghBin: gh, prListLimit: 2, canon: (p) => p,
        q: async () => [], open: () => false, quietSince: () => true, dirty: () => false, protectedDirect: () => null, size: () => 0, removalLog: () => {}, drains: () => new Set(),
        remove: (_, dir) => { removed.push(path.basename(dir)); return true; },
      });
      Object.assign(d, { cwdHeld: () => false });
      if (from) d.savePlaces({ [`worktrees ${repo}`]: at(from) });
      const r = await hygiene({ ...HYGIENE, branchGhLookups }, d, { now: NOW, dry: false });
      return { removed: removed.sort(), looked: fs.readFileSync(calls, 'utf8').trim(), next: d.places()[`worktrees ${repo}`], keeps: r.keeps['hygiene worktrees'] };
    };
    const unsure = 'its branch may have an open PR that could not be looked up';
    assert.deepEqual(await run(), { removed: [], looked: 'a', next: at('b'), keeps: { 'its branch has an open PR': 1, [unsure]: 2 } });
    assert.deepEqual(await run('b'), { removed: ['b'], looked: 'b', next: at('z'), keeps: { [unsure]: 2 } });
    assert.deepEqual(deleted, [], 'no lookup was left for the branches');
    assert.deepEqual(await run(null, 9), { removed: ['b'], looked: 'a\nb\nz\ngone\nold', next: undefined, keeps: { 'its branch has an open PR': 2 } });
    assert.deepEqual(deleted, ['gone']);
    fs.writeFileSync(path.join(root, 'down'), '');
    assert.deepEqual([(await run(null, 9)).removed, deleted], [[], []], 'a lookup that fails keeps it too');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('sessions: one whose branch is gone here stays while the branch may have an open PR outside a full list', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-gone-branch-')));
  try {
    const repo = path.join(root, 'code', 'r'), gh = path.join(root, 'gh');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const pr = (number, state) => ({ number, state, headRefName: 'gone', headRefOid: A });
    fs.writeFileSync(path.join(root, 'all'), JSON.stringify([pr(9, 'MERGED')]));
    fs.writeFileSync(gh, `#!/bin/sh\n[ "$3" = --head ] || exec cat "${root}/all"\n[ "$4" = gone ] && exec cat "${root}/own"\nexit 1\n`, { mode: 0o755 });
    const git = (_, args) => {
      const a = args.join(' ');
      if (a.includes('--verify')) return { status: 1, stdout: '' };
      return { status: 0, stdout: a.includes('--show-toplevel') ? repo : a.includes('--git-common-dir') ? path.join(repo, '.git') : a.startsWith('symbolic-ref') ? 'main' : a === 'rev-parse HEAD' ? A : '' };
    };
    const why = async (own) => {
      fs.rmSync(path.join(root, 'own'), { force: true });
      if (own) fs.writeFileSync(path.join(root, 'own'), JSON.stringify(own));
      const d = realHygieneDeps({
        home: root, copilotHome: path.join(root, '.copilot'), state: fs.mkdtempSync(path.join(root, 'state-')), git, hung: new Set(), gitCommon: () => path.join(repo, '.git'), fetch: () => {}, ghBin: gh, prListLimit: 1, canon: (p) => p,
        q: async (sql) => (sql.includes('LEFT JOIN worktrees') ? [{ id: 's', running: 0, loc: 'local', updated: new Date(NOW - 10 * H).toISOString(), wtype: 'branch', branch: 'gone', pr: null, dir: repo }] : []),
        open: () => false, quietSince: () => true, dirty: () => false, protectedDirect: () => null, size: () => 0, removalLog: () => {}, drains: () => new Set(),
      });
      const [s] = await d.sessions(HYGIENE, NOW);
      return whyKeepSession({ ...s, tips: s.tips() }, NOW);
    };
    assert.match(await why([pr(9, 'MERGED'), pr(3, 'OPEN')]), /open PR/);
    assert.equal(await why(null), 'its branch may have an open PR that could not be looked up');
    assert.equal(await why([pr(9, 'MERGED')]), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function commitAnswer(args, prsFor, mode = '', owner = 'o/r', route = 'both') {
  if (args[1] !== 'graphql') return { status: 0, stdout: JSON.stringify({ full_name: owner, node_id: 'R_fixture' }) };
  const query = args.find((a) => a.startsWith('query='));
  const names = [...query.matchAll(/c(\d+): object\(oid: "([a-f0-9]{40})"\)/g)];
  const connection = (nodes) => ({ nodes, pageInfo: { hasNextPage: mode === 'full' } });
  const repository = { id: 'R_fixture', nameWithOwner: owner }, data = { repository };
  for (const [, i, sha] of names) {
    const prs = prsFor(sha);
    repository[`c${i}`] = prs === null ? null : { oid: sha, associatedPullRequests: connection(route === 'search' ? [] : prs.filter((p) => !p.fork).map((p) => ({ ...p, repository: { nameWithOwner: mode === 'association-other' ? 'o/other' : owner } }))) };
    const searched = owner === 'o/r' || args.includes(`q${i}=repo:${owner} is:pr ${sha}`);
    data[`s${i}`] = connection((searched && route !== 'association' ? prs || [] : []).map((p) => ({ ...p, repository: { nameWithOwner: mode === 'other' ? 'o/other' : owner } })));
  }
  if (mode === 'missing') delete data.s0;
  if (mode === 'wrong') repository.c0.oid = 'f'.repeat(40);
  return { status: mode === 'down' ? 1 : 0, stdout: JSON.stringify({ data, ...(mode === 'errors' ? { errors: [{}] } : {}) }) };
}

test('hygiene: a detached worktree checks its commit even with a short PR list; open, unpublished and unanswered commits stay', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-detached-')));
  try {
    const repo = path.join(root, 'code', 'r'), D = 'd'.repeat(40), at = (n) => path.join(root, 'wt', n), heads = { open: A, free: B, landed: C, local: D };
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const listing = [`worktree ${repo}\nHEAD ${'e'.repeat(40)}\nbranch refs/heads/main`, ...Object.entries(heads).map(([n, sha]) => `worktree ${at(n)}\nHEAD ${sha}\ndetached`)].join('\n\n');
    const git = (_, args) => {
      if (args[0] === 'merge-base') return { status: args[1] === '--is-ancestor' && args[2] === C ? 0 : 1, stdout: '' };
      return { status: 0, stdout: { remote: 'origin\thttps://github.com/o/r.git (fetch)', worktree: listing, 'symbolic-ref': 'refs/remotes/origin/main', 'rev-list': args.includes(D) ? D : '' }[args[0]] || '' };
    };
    const run = async (list, mode = '') => {
      const looked = [];
      const runGh = (args) => {
        if (args[0] === 'pr') return { status: list ? 0 : 1, stdout: JSON.stringify(list) };
        if (args[1] !== 'graphql') return commitAnswer(args);
        looked.push(...[...args.find((a) => a.startsWith('query=')).matchAll(/object\(oid: "([a-f0-9]{40})"\)/g)].map((m) => m[1]));
        return commitAnswer(args, (sha) => sha === D ? null : [{ number: sha === A ? 3 : 4, state: sha === A ? 'OPEN' : 'MERGED', headRefName: 'f', headRefOid: sha }], mode);
      };
      for (const n of Object.keys(heads)) fs.mkdirSync(at(n), { recursive: true });
      const removed = [];
      const d = realHygieneDeps({
        home: root, copilotHome: path.join(root, '.copilot'), state: fs.mkdtempSync(path.join(root, 'state-')), git, hung: new Set(), gitCommon: (p) => path.join(p, '.git'), fetch: () => {}, runGh, prListLimit: 2, canon: (p) => p,
        q: async () => [], open: () => false, quietSince: () => true, dirty: () => false, protectedDirect: () => null, size: () => 0, removalLog: () => {}, drains: () => new Set(),
        remove: (_, dir) => { removed.push(path.basename(dir)); return true; },
      });
      Object.assign(d, { cwdHeld: () => false });
      await hygiene(HYGIENE, d, { now: NOW, dry: false });
      return { removed: removed.sort(), looked: looked.sort() };
    };
    const other = (number, headRefOid = 'f'.repeat(40)) => ({ number, state: 'MERGED', headRefName: `o${number}`, headRefOid });
    for (const list of [[other(8)], [other(8), other(9)], null]) {
      assert.deepEqual(await run(list), { removed: ['free', 'landed'], looked: [A, B, C, D] });
      assert.deepEqual((await run(list, 'down')).removed, ['landed'], 'no answer keeps it');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('hygiene: older detached PR commits are removed with real git, but open, diverged, dirty and used checkouts stay', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-older-pr-')));
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  try {
    const origin = path.join(root, 'origin.git'), repo = path.join(root, 'code', 'r');
    g(root, 'init', '-q', '--bare', '-b', 'main', origin);
    g(root, 'clone', '-q', origin, repo);
    fs.writeFileSync(path.join(repo, 'a'), 'main'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'main'); g(repo, 'push', '-q', 'origin', 'main');
    g(repo, 'remote', 'set-head', 'origin', 'main');
    const main = g(repo, 'rev-parse', 'HEAD');
    g(repo, 'checkout', '-qb', 'review');
    fs.writeFileSync(path.join(repo, 'a'), 'review'); g(repo, 'commit', '-qam', 'review');
    const older = g(repo, 'rev-parse', 'HEAD');
    g(repo, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
    const author = path.join(root, 'author'); // the last commit is made elsewhere, so the clone has to fetch it
    g(root, 'clone', '-q', origin, author); g(author, 'fetch', '-q', 'origin', 'refs/pull/7/head'); g(author, 'checkout', '-q', 'FETCH_HEAD');
    fs.writeFileSync(path.join(author, 'a'), 'newer'); g(author, 'commit', '-qam', 'newer');
    const head = g(author, 'rev-parse', 'HEAD');
    g(author, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
    g(repo, 'checkout', '-q', 'main'); g(repo, 'branch', '-D', 'review');
    assert.equal(g(repo, 'rev-list', '-n', '1', older, '--not', '--remotes'), older);
    const fetches = [];
    let refused = false;
    const git = (dir, args, options = {}) => {
      if (args[0] === 'remote') return { status: 0, stdout: ['fork\thttps://github.com/me/r.git (fetch)', 'fork\thttps://github.com/o/r.git (push)', ...['fetch', 'push'].map((x) => `origin\thttps://user:secret@github.com/o/r.git (${x})`)].join('\n') };
      if (args[0] === 'fetch') { fetches.push(args.join(' ')); if (refused || !args.includes('origin')) return { status: 128, stdout: '' }; }
      try { return { status: 0, stdout: execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }) }; }
      catch (e) { return { status: e.status ?? 1, stdout: String(e.stdout || '') }; }
    };
    const renamed = ['renamed-association', 'renamed-search', 'moved-association', 'moved-search', 'current-association', 'current-search', 'current-open', 'current-fork', 'renamed-open', 'renamed-fork', 'renamed-mixed-fork', 'renamed-null-open', 'renamed-missing-object', 'renamed-other', 'renamed-association-other', 'renamed-unknown', 'renamed-identity-down', 'renamed-identity-other', 'renamed-remote-down'];
    for (const scenario of ['refused', 'MERGED', 'CLOSED', 'OPEN', 'fork-open', 'diverged', 'dirty', 'used', 'missing', 'down', 'errors', 'full', 'other', 'wrong', ...renamed]) {
      const dir = path.join(root, scenario);
      refused = scenario === 'refused';
      g(repo, 'worktree', 'add', '-q', '--detach', dir, older);
      if (['renamed-null-open', 'renamed-missing-object'].includes(scenario)) g(repo, 'fetch', '-q', 'origin', 'refs/pull/7/head:refs/remotes/origin/review');
      if (scenario === 'dirty') fs.writeFileSync(path.join(dir, 'unsaved'), 'keep');
      const logs = [];
      const owner = scenario.startsWith('moved-') ? 'new-owner/new' : renamed.includes(scenario) ? 'o/new' : 'o/r';
      const runGh = (args) => {
        if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify(scenario === 'fork-open' ? [{ number: 7, state: 'CLOSED', headRefName: 'review', headRefOid: older }] : []) };
        if (args[1] !== 'graphql') return { status: scenario === 'renamed-identity-down' || (scenario === 'renamed-remote-down' && args[1] === 'repos/o/r') ? 1 : 0, stdout: JSON.stringify({ full_name: args[1] === 'repos/me/r' ? 'me/r' : scenario === 'renamed-identity-other' ? 'o/other' : owner, node_id: args[1] === 'repos/me/r' ? 'R_fork' : 'R_fixture' }) };
        const expanded = scenario.startsWith('current-') ? args.map((a) => a.replace('repo:{owner}/{repo}', `repo:${owner}`)) : args;
        const answer = commitAnswer(expanded, () => [
          { number: 7, state: ['OPEN', 'renamed-open', 'current-open'].includes(scenario) ? 'OPEN' : scenario === 'CLOSED' ? 'CLOSED' : 'MERGED', headRefName: 'review', headRefOid: scenario === 'diverged' ? main : ['renamed-mixed-fork', 'renamed-remote-down'].includes(scenario) ? older : head },
          ...(['fork-open', 'renamed-fork', 'current-fork', 'renamed-mixed-fork', 'renamed-null-open'].includes(scenario) ? [{ number: 8, state: 'OPEN', headRefName: 'fork', headRefOid: head, fork: true }] : []),
        ], scenario === 'renamed-other' ? 'other' : scenario === 'renamed-association-other' ? 'association-other' : scenario === 'renamed-unknown' ? 'missing' : scenario, owner, scenario.endsWith('association') ? 'association' : scenario.endsWith('search') ? 'search' : 'both');
        if (['renamed-null-open', 'renamed-missing-object'].includes(scenario)) {
          const body = JSON.parse(answer.stdout);
          if (scenario === 'renamed-null-open') body.data.repository.c0 = null;
          else { delete body.data.repository.c0; body.data.s0.nodes = []; }
          answer.stdout = JSON.stringify(body);
        }
        return answer;
      };
      const scenarioGit = (p, args, opts) => {
        if (args[0] === 'remote' && scenario.startsWith('current-')) return { status: 0, stdout: 'origin\thttps://github.com/o/new.git (fetch)' };
        const result = git(p, args, opts);
        if (args[0] === 'remote' && scenario === 'renamed-mixed-fork') result.stdout += '\ncurrent\thttps://github.com/o/new.git (push)';
        return result;
      };
      const d = realHygieneDeps({
        home: root, copilotHome: path.join(root, '.copilot'), state: path.join(root, `state-${scenario}`), git: scenarioGit, hung: new Set(), gitCommon: () => path.join(repo, '.git'), fetch: () => {}, runGh,
        canon: (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p),
        q: async (sql) => sql.includes('JOIN workspaces') && scenario === 'used' ? [{ p: dir, sid: 'active' }] : [],
        open: () => false, quietSince: () => true, dirty: (p) => Boolean(g(p, 'status', '--porcelain')), protectedDirect: () => null, size: () => 0, drains: () => new Set(),
        remove: (r, p) => git(r, ['worktree', 'remove', p]).status === 0,
      });
      Object.assign(d, { cwdHeld: () => false, log: (entry) => logs.push(entry) });
      const result = await hygiene(HYGIENE, d, { now: NOW, dry: false });
      const removed = ['MERGED', 'CLOSED', 'renamed-association', 'renamed-search', 'moved-association', 'moved-search', 'current-association', 'current-search'].includes(scenario);
      assert.equal(fs.existsSync(dir), !removed, scenario);
      assert.equal(result.worktrees.length, removed ? 1 : 0, scenario);
      if (removed) {
        assert.match(logs[0].why, /PR #7 (merged|closed) after its tip/);
        assert.equal(logs[0].sha, older);
        assert.ok(logs[0].restore.endsWith(older));
      } else g(repo, 'worktree', 'remove', '--force', dir);
      if (['renamed-null-open', 'renamed-missing-object'].includes(scenario)) g(repo, 'update-ref', '-d', 'refs/remotes/origin/review');
    }
    assert.ok(fetches.length && fetches.every((f) => !f.includes('secret')), 'a slow command is logged, so it holds no sign-in');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('hygiene: many older PR commits share bounded requests and cached answers', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-commit-batch-')));
  try {
    const repo = path.join(root, 'code', 'r'), shas = Array.from({ length: 45 }, (_, i) => i.toString(16).padStart(40, '0'));
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const wts = shas.map((sha, i) => ({ dir: path.join(root, `wt-${i}`), head: sha, detached: true }));
    for (const w of wts) fs.mkdirSync(w.dir);
    const listing = [`worktree ${repo}\nHEAD ${C}\nbranch refs/heads/main`, ...wts.map((w) => `worktree ${w.dir}\nHEAD ${w.head}\ndetached`)].join('\n\n');
    const calls = [];
    const runGh = (args) => {
      if (args[0] === 'pr') return { status: 0, stdout: '[]' };
      if (args[1] !== 'graphql') return commitAnswer(args);
      calls.push(args.filter((a) => /^q\d+=/.test(a)).length);
      return commitAnswer(args, () => [{ number: 7, state: 'MERGED', headRefName: 'review', headRefOid: B }]);
    };
    const git = (_, args) => ({ status: args[0] === 'merge-base' ? (args.at(-1) === B ? 0 : 1) : 0, stdout: {
      remote: 'origin\thttps://github.com/o/r.git (fetch)', worktree: listing, 'symbolic-ref': 'refs/remotes/origin/main', 'rev-list': args[3] || '',
    }[args[0]] || '' });
    const options = {
      home: root, copilotHome: root, state: path.join(root, 'state'), git, hung: new Set(), gitCommon: () => path.join(repo, '.git'), fetch: () => {}, runGh, canon: (p) => p,
      q: async () => [], open: () => false, quietSince: () => true, dirty: () => false, protectedDirect: () => null, size: () => 0, drains: () => new Set(),
    };
    for (let i = 0; i < 2; i++) {
      const d = realHygieneDeps(options);
      Object.assign(d, { cwdHeld: () => false });
      const result = await hygiene({ ...HYGIENE, branchGhLookups: 10 }, d, { now: NOW, dry: true });
      assert.equal(result.worktrees.length, 45);
    }
    assert.deepEqual(calls, [10, 10, 10, 10, 5], '45 checkouts need five requests; the next pass reuses them');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('hygiene: an unanswerable commit retains only its checkout, not the other commits in a failed batch', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-poison-pr-')));
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  try {
    const repo = path.join(root, 'code', 'r'), origin = path.join(root, 'origin.git');
    g(root, 'init', '-q', '--bare', '-b', 'main', origin);
    g(root, 'clone', '-q', origin, repo);
    fs.writeFileSync(path.join(repo, 'a'), 'main'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'main'); g(repo, 'push', '-q', 'origin', 'main');
    g(repo, 'remote', 'set-head', 'origin', 'main'); g(repo, 'checkout', '-qb', 'review');
    const shas = [];
    for (let i = 0; i < 10; i++) {
      fs.writeFileSync(path.join(repo, 'a'), `review ${i}`); g(repo, 'commit', '-qam', `review ${i}`);
      shas.push(g(repo, 'rev-parse', 'HEAD'));
    }
    const head = shas.at(-1);
    g(repo, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
    g(repo, 'checkout', '-q', 'main'); g(repo, 'branch', '-D', 'review');
    const git = (p, args, opts) => {
      if (args[0] === 'remote') return { status: 0, stdout: 'origin\tgit@github.com:o/r.git (fetch)' };
      try { return { status: 0, stdout: execFileSync('git', ['-C', p, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }) }; }
      catch (e) { return { status: e.status ?? 1, stdout: String(e.stdout || '') }; }
    };
    for (const failure of ['down', 'errors', 'malformed', 'tight-first', 'tight-last', 'tight-small', 'deadline']) {
      const tight = failure.startsWith('tight-'), poisonAt = ['tight-first', 'tight-small'].includes(failure) ? 0 : failure === 'tight-last' ? 9 : 4, poison = shas[poisonAt];
      const dirs = shas.map((sha, i) => {
        const dir = path.join(root, `${failure}-${i}`);
        g(repo, 'worktree', 'add', '-q', '--detach', dir, sha);
        return dir;
      });
      const calls = [], state = path.join(root, `state-${failure}`);
      let elapsed = 0, timed = failure === 'deadline';
      const started = Date.now();
      if (timed) t.mock.method(Date, 'now', () => started + elapsed);
      const runGh = (args) => {
        if (args[0] === 'pr') return { status: 0, stdout: '[]' };
        if (args[1] !== 'graphql') return commitAnswer(args);
        const names = [...args.find((a) => a.startsWith('query=')).matchAll(/object\(oid: "([a-f0-9]{40})"\)/g)].map((m) => m[1]);
        calls.push(names);
        if (timed) elapsed += 60000;
        if (names.includes(poison)) return { status: failure === 'down' || tight ? 1 : 0, stdout: failure === 'malformed' ? '{' : JSON.stringify({ errors: [{}] }) };
        return commitAnswer(args, () => [{ number: 7, state: 'MERGED', headRefName: 'review', headRefOid: head }]);
      };
      const options = {
        home: root, copilotHome: root, state, git, hung: new Set(), gitCommon: () => path.join(repo, '.git'), fetch: () => {}, runGh,
        canon: (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p),
        q: async () => [], open: () => false, quietSince: () => true, dirty: (p) => Boolean(g(p, 'status', '--porcelain')),
        protectedDirect: () => null, size: () => 0, drains: () => new Set(), removalLog: () => {},
        remove: (r, p) => git(r, ['worktree', 'remove', p]).status === 0,
      };
      let removed = 0;
      for (let pass = 0; pass < (failure === 'tight-small' ? 8 : tight || failure === 'deadline' ? 4 : 2); pass++) {
        const before = calls.length;
        const d = realHygieneDeps(options); Object.assign(d, { cwdHeld: () => false });
        const result = await hygiene(tight || failure === 'deadline' ? { ...HYGIENE, branchGhLookups: failure === 'tight-small' ? 4 : tight ? 10 : HYGIENE.branchGhLookups, prCacheMs: 0 } : HYGIENE, d, { now: NOW, dry: false });
        removed += result.worktrees.length;
        if (!tight && failure !== 'deadline') assert.equal(result.worktrees.length, pass === 0 ? 9 : 0, `${failure}: pass ${pass}`);
        assert.ok(calls.length - before <= (failure === 'tight-small' ? 2 : tight ? 5 : HYGIENE.branchGhLookups), 'each pass respects its lookup allocation');
        if (timed) {
          assert.ok(elapsed <= HYGIENE.budgetMs, 'no isolation request starts after the stage deadline');
          timed = false;
        }
      }
      assert.equal(removed, 9, failure);
      assert.deepEqual(dirs.filter((dir) => fs.existsSync(dir)), [dirs[poisonAt]], failure);
      assert.equal(calls[0].length, 10, 'the first request reproduces the poisoned batch');
      if (failure === 'deadline') t.mock.restoreAll();
      g(repo, 'worktree', 'remove', dirs[poisonAt]);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('hygiene: PR lookups ignore a remote with no address, refuse one elsewhere, and keep only what GitHub gave no answer for', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-commit-remotes-')));
  try {
    const repo = path.join(root, 'code', 'r'), shas = Array.from({ length: 45 }, (_, i) => i.toString(16).padStart(40, '0'));
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const wts = shas.map((sha, i) => ({ dir: path.join(root, `wt-${i}`), sha }));
    for (const w of wts) fs.mkdirSync(w.dir);
    const listing = [`worktree ${repo}\nHEAD ${C}\nbranch refs/heads/main`, ...wts.map((w) => `worktree ${w.dir}\nHEAD ${w.sha}\ndetached`)].join('\n\n');
    const github = 'origin\thttps://github.com/o/r.git (fetch) [blob:none]\n', empty = 'other-mac:code/r\t\n';
    const pass = async (remote, answer = () => 'yes') => {
      const calls = [];
      const runGh = (args) => {
        if (args[0] === 'pr') return { status: 0, stdout: '[]' };
        if (args[1] !== 'graphql') return commitAnswer(args);
        calls.push(args.filter((a) => /^q\d+=/.test(a)).length);
        const says = answer(calls.length);
        return commitAnswer(args, (sha) => (says === 'absent' && sha === shas[0] ? null : [{ number: 7, state: 'MERGED', headRefName: 'review', headRefOid: B }]), says);
      };
      const git = (_, args) => ({ status: args[0] === 'merge-base' ? (args.at(-1) === B ? 0 : 1) : 0, stdout: {
        remote, worktree: listing, 'symbolic-ref': 'refs/remotes/origin/main', 'rev-list': args[3] === shas[0] ? '' : args[3] || '', // some remote branch here has the first
      }[args[0]] || '' });
      const d = realHygieneDeps({
        home: root, copilotHome: root, state: fs.mkdtempSync(path.join(root, 'state-')), git, hung: new Set(), gitCommon: () => path.join(repo, '.git'), fetch: () => {}, runGh, canon: (p) => p,
        q: async () => [], open: () => false, quietSince: () => true, dirty: () => false, protectedDirect: () => null, size: () => 0, drains: () => new Set(),
      });
      Object.assign(d, { cwdHeld: () => false });
      return { removed: (await hygiene(HYGIENE, d, { now: NOW, dry: true })).worktrees.length, calls };
    };
    const { removed, calls } = await pass(empty + github);
    assert.deepEqual({ removed, calls }, { removed: 45, calls: [10, 10, 10, 10, 5] });
    for (const remote of [empty, `${github}other\thttps://example.com/o/r.git (fetch)\n`, `${github}copy\t/srv/r.git (fetch)\n`]) {
      const r = await pass(remote);
      assert.deepEqual([r.removed, r.calls], [0, []], remote);
    }
    const kept = async (remote, answer) => 45 - (await pass(remote, answer)).removed;
    assert.equal(await kept(github, (n) => (n <= 3 ? 'down' : 'yes')), 0, 'smaller answered requests recover from a failed batch');
    assert.equal(await kept(github, () => 'down'), 45, 'no answered request keeps every checkout');
    assert.equal(await kept(github, (n) => (n === 1 ? 'missing' : 'yes')), 1, 'an incomplete answer about one commit keeps only that one');
    assert.equal(await kept(github, () => 'absent'), 0);
    assert.equal(await kept(empty + github, () => 'absent'), 1, 'a remote branch may come from the remote with no address, so GitHub has to have the commit');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('hygiene: a remote with no address does not stop branches from being looked up together', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-branch-remotes-')));
  try {
    const calls = [];
    const d = realHygieneDeps({
      home: root, copilotHome: root, state: path.join(root, 'state'), hung: new Set(), gitCommon: (p) => p, fetch: () => {}, canon: (p) => p,
      git: () => ({ status: 0, stdout: 'other-mac:code/r\t\norigin\tgit@github.com:o/r.git (fetch) [blob:none]\n' }),
      runGh: (args, { cwd }) => { calls.push(args[0]); return { status: cwd === root ? 0 : 1, stdout: JSON.stringify({ data: { repository: { b0: { nodes: [] }, b1: { nodes: [] } } } }) }; },
    });
    d.lookAhead(root, ['a', 'b']);
    assert.deepEqual([d.branchPrs(root, 'a'), d.branchPrs(root, 'b'), calls], [[], [], ['api']]);
    const big = path.join(root, 'big');
    d.lookAhead(big, ['x', 'y']);
    d.lookAhead(root, ['c', 'd']);
    calls.length = 0;
    for (const [repo, name] of [[big, 'x'], [big, 'y'], [root, 'c'], [root, 'd']]) d.branchPrs(repo, name);
    assert.deepEqual(calls, ['api', 'pr', 'pr', 'api'], 'only the repository GitHub gave no answer for is asked about one by one');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const repos of [['q', 'r'], ['q', 'r', 's', 't', 'u', 'v']]) test(`hygiene: ${repos.length} repositories that share the lookups all get to their last worktree`, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-two-repos-')));
  try {
    const names = ['w0', 'w1', 'w2', 'w3', 'w4', 'w5'], at = (repo, n) => path.join(root, `wt-${path.basename(repo)}`, n), removed = [];
    for (const r of repos) { fs.mkdirSync(path.join(root, 'code', r, '.git'), { recursive: true }); for (const n of names) fs.mkdirSync(at(r, n), { recursive: true }); }
    const git = (repo, args) => ({ status: 0, stdout: args[0] === 'worktree' ? [`worktree ${repo}\nHEAD ${A}\nbranch refs/heads/main`, ...names.map((n) => `worktree ${at(repo, n)}\nHEAD ${A}\nbranch refs/heads/${n}`)].join('\n\n') : args[0] === 'symbolic-ref' ? 'refs/remotes/origin/main' : '' });
    // Every worktree but the last has an open PR that only its own lookup shows.
    const gh = path.join(root, 'gh'), state = path.join(root, 'state');
    fs.writeFileSync(gh, `#!/bin/sh\n[ "$3" = --head ] || { echo '[{"number":9,"state":"MERGED","headRefName":"other","headRefOid":"${B}"}]'; exit; }\n[ "$4" = w5 ] && { echo '[]'; exit; }\necho "[{\\"number\\":1,\\"state\\":\\"OPEN\\",\\"headRefName\\":\\"$4\\",\\"headRefOid\\":\\"${A}\\"}]"\n`, { mode: 0o755 });
    for (let i = 0; i < 12 * repos.length && removed.length < repos.length; i++) {
      fs.rmSync(path.join(state, 'hygiene-prs.json'), { force: true }); // By a list's next turn its answers have expired.
      const d = realHygieneDeps({
        home: root, copilotHome: path.join(root, '.copilot'), state, git, hung: new Set(), gitCommon: (p) => path.join(p, '.git'), fetch: () => {}, ghBin: gh, prListLimit: 1, canon: (p) => p,
        q: async () => [], open: () => false, quietSince: () => true, dirty: () => false, protectedDirect: () => null, size: () => 0, removalLog: () => {}, drains: () => new Set(),
        remove: (_, dir) => { removed.push(path.relative(root, dir)); fs.rmSync(dir, { recursive: true }); return true; },
      });
      Object.assign(d, { cwdHeld: () => false });
      await hygiene({ ...HYGIENE, branchGhLookups: 4 }, d, { now: NOW + i * 600000, dry: false });
    }
    assert.deepEqual(removed.sort(), repos.map((r) => `wt-${r}/w5`));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const first of [0, 1]) test(`hygiene: with two repositories, a list keeps its turn until one of its entries is judged, starting with ${first ? 'the second' : 'the first'}`, async () => {
  let used = 0, saved = {};
  const { d, log } = fakeDeps({ sessions: [], merged: ['x'] });
  // A pass has 10. Going first, /r's worktrees use it up; going second, /r has only enough left to fetch.
  Object.assign(d, {
    places: () => saved, savePlaces: (p) => { saved = p; }, repos: () => ['/q', '/r'],
    fetch: (repo) => { if (repo === '/r') used += 2; },
    worktrees: (repo) => [{ dir: repo, main: true, branch: 'main', head: A }, ...(repo === '/q' ? ['/wt/q'] : ['/wt/r1', '/wt/r2', '/wt/r3']).map((dir) => ({ dir, branch: dir, head: A }))],
    quiet: (dir) => { used += dir === '/wt/q' ? 8 : 4; return false; },
    branches: (repo) => (repo === '/r' && !log.deleted.length ? [{ name: 'x', sha: A, movedAt: 0 }] : []),
  });
  for (let i = first; i < 6 + first; i++) { used = 0; await hygiene(HYGIENE, d, { now: NOW + i * 600000, dry: false, late: () => used >= 10 }); }
  assert.deepEqual(log.deleted, ['x']);
});

test('hygiene: the next pass goes on in the repository where the time ran out, and the others follow once it is through', async () => {
  const wt = (repo, n) => [{ dir: repo, main: true, branch: 'main', head: A }, ...Array.from({ length: n }, (_, i) => ({ dir: `/wt${repo}${i}`, branch: `${repo}${i}`, head: A }))];
  const lists = { '/a': wt('/a', 1), '/b': wt('/b', 9), '/c': wt('/c', 1), '/d': wt('/d', 1) };
  const { d, log } = fakeDeps({ sessions: [], merged: [], branches: [] });
  let saved = {}, used = 0;
  Object.assign(d, {
    places: () => saved, savePlaces: (p) => { saved = p; }, repos: () => Object.keys(lists), fetch: () => { used++; },
    worktrees: (repo) => lists[repo].filter((w) => !log.removed.includes(w.dir)), quiet: () => { used++; return true; },
  });
  // Room for a fetch and four worktrees a pass, or for a fetch and one worktree in two repositories.
  for (let i = 0; i < 5; i++) { used = 0; await hygiene(HYGIENE, d, { now: NOW + i * 600000, dry: false, late: () => used >= 5 }); }
  const seen = log.removed.filter((x) => x.startsWith('/wt/b'));
  assert.equal(seen.length, 9, `every worktree of the long repository was reached: ${log.removed}`);
  assert.equal(log.removed.length, 12, 'and so were the others');
  const at = seen.map((x) => log.removed.indexOf(x));
  assert.equal(at.at(-1) - at[0], 8, 'in one turn');
});

test('hygiene: a repository that takes a whole pass before anything is judged does not hold up the others', async () => {
  const { d, log } = fakeDeps({ sessions: [], merged: [], branches: [] });
  let saved = { repositories: '/slow' }, used = 0;
  Object.assign(d, {
    places: () => saved, savePlaces: (p) => { saved = p; }, repos: () => ['/r', '/slow'], fetch: (repo) => { used += repo === '/slow' ? 9 : 1; },
    worktrees: (repo) => [{ dir: repo, main: true, branch: 'main', head: A }, { dir: `/wt${repo}`, branch: repo, head: A }],
  });
  for (let i = 0; i < 2; i++) { used = 0; await hygiene(HYGIENE, d, { now: NOW, dry: false, late: () => used >= 5 }); }
  assert.deepEqual(log.removed, ['/wt/r']);
});

test('pass: a pass that does nothing else gives the hygiene stage more time', async () => {
  for (const resting of [false, true]) {
    const { d: h, log } = fakeDeps({ sessions: [] });
    await pass({ t: { hygiene: { ...HYGIENE, budgetMs: -1, restingBudgetMs: 60000 } } }, {
      now: () => NOW, usage: () => ({ pct: 80, free: 100 * GIB, size: 1000 * GIB }), hygiene: h, tell: async () => {}, writeState: () => {}, passLog: () => {},
      readState: () => ({ retentionAt: NOW, ...(resting ? { restUntil: NOW + H, restFree: 100 * GIB } : {}) }), load: async () => { throw new Error('the rest of a full pass'); },
    }).catch((e) => { if (resting || e.message !== 'the rest of a full pass') throw e; });
    assert.equal(log.removed.length > 0, resting);
  }
});

test('realHygieneDeps: with a full PR list, branches are looked up many at a time, and one by one when GitHub does not answer for all', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-many-')));
  try {
    const repo = path.join(root, 'r'), calls = path.join(root, 'calls'), gh = path.join(root, 'gh'), names = Array.from({ length: 45 }, (_, i) => `b"${i}`);
    fs.mkdirSync(repo);
    // Answers for what it is asked: b"1 has an open PR, the rest a merged one. `mode` is how it fails.
    fs.writeFileSync(gh, `#!${process.execPath}
const fs = require('fs'), a = process.argv.slice(2), mode = fs.readFileSync(${JSON.stringify(path.join(root, 'mode'))}, 'utf8');
const pr = (n) => ({ number: 7, state: n === 'b"1' ? 'OPEN' : 'MERGED', headRefName: n, headRefOid: '${B}' });
if (a[0] === 'pr') { fs.appendFileSync(${JSON.stringify(calls)}, 'one\\n'); console.log(JSON.stringify([pr(a[a.indexOf('--head') + 1])])); process.exit(); }
const asked = [...a.find((x) => x.startsWith('query=')).matchAll(/(b\\d+): pullRequests\\(headRefName: ("(?:[^"\\\\]|\\\\.)*"), first: 100, orderBy: { field: CREATED_AT, direction: DESC }/g)].map((m) => [m[1], JSON.parse(m[2])]);
fs.appendFileSync(${JSON.stringify(calls)}, asked.length + '\\n');
const repository = Object.fromEntries(asked.map(([k, n]) => [k, { nodes: [pr(n)] }]));
if (mode === 'missing') repository.b3 = null;
if (mode === 'other') repository.b3.nodes[0].headRefName = 'x';
console.log(JSON.stringify({ data: { repository }, ...(mode === 'errors' ? { errors: [{}] } : {}) }));
process.exit(mode === 'down' ? 1 : 0);
`, { mode: 0o755 });
    const look = (mode, ...more) => {
      fs.writeFileSync(path.join(root, 'mode'), mode); fs.rmSync(calls, { force: true });
      const x = realHygieneDeps({ home: root, copilotHome: root, state: fs.mkdtempSync(path.join(root, 'state-')), git: () => ({ status: 0, stdout: ['https://github.com/o/r.git', ...more].map((u, i) => `r${i}\t${u} (fetch)\n`).join('') }), hung: new Set(), ghBin: gh });
      x.lookAhead(repo, names);
      return { x, states: names.slice(0, 41).map((n) => x.branchPrs(repo, n)?.[0].state), calls: fs.readFileSync(calls, 'utf8').trim().split('\n') };
    };
    const right = names.slice(0, 41).map((n) => (n === 'b"1' ? 'OPEN' : 'MERGED'));
    const good = look('fine');
    assert.deepEqual([good.states, good.calls], [right, ['40', '5']], 'every answer belongs to its own branch, in two requests');
    assert.equal(good.x.branchLookupsLeft(), HYGIENE.branchGhLookups - 2, 'a request counts as one lookup');
    for (const mode of ['down', 'missing', 'other', 'errors']) {
      const bad = look(mode);
      assert.deepEqual(bad.calls, ['40', ...Array(HYGIENE.branchGhLookups).fill('one')], `${mode}: asked together once, then one by one`);
      assert.deepEqual(bad.states, right.map((s, i) => (i < HYGIENE.branchGhLookups ? s : undefined)), `${mode}: a branch nobody answered for has no answer`);
    }
    assert.ok(!look('fine', 'https://git.example.com/o/r.git').calls.includes('40'), 'with a remote on another host, gh is asked the usual way');
    assert.ok(look('fine', 'git@github.com:o/fork.git').calls.includes('40'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('hygiene: an entry left unsure when the lookups ran out gets its turn, also when the time then ran out', async () => {
  const dirs = Array.from({ length: 30 }, (_, i) => `/wt/w${String(i).padStart(2, '0')}`);
  const { d, log } = fakeDeps({ sessions: [], branches: [], merged: [], wts: [{ dir: '/r', main: true, branch: 'main', head: A }, ...dirs.map((dir) => ({ dir, detached: true, branch: null, head: A }))] });
  let saved = {}, used = 0, lookups = 0;
  // Each needs a lookup. A pass has time for 20 and lookups for 6. The first 15 have an open PR, so they stay.
  Object.assign(d, {
    places: () => saved, savePlaces: (p) => { saved = p; }, quiet: () => { used++; return true; }, branchLookupsLeft: () => lookups,
    tip: (_, w) => ({ hung: false, dirty: false, unpushed: false, detached: true, landedBy: null, pr: lookups > 0 ? (lookups--, { known: true, open: dirs.indexOf(w.dir) < 15 ? '#1' : null }) : { known: false, unsure: true } }),
  });
  for (let i = 0; i < 14; i++) { used = 0; lookups = 6; await hygiene(HYGIENE, d, { now: NOW, dry: false, late: () => used >= 20 }); }
  assert.deepEqual(log.removed.sort(), dirs.slice(15));
});

test('hygiene: a list of PRs is read only for a repository with a branch or worktree to judge', async () => {
  const { d, log } = fakeDeps({ sessions: [], merged: ['main'] });
  const asked = [];
  Object.assign(d, { repos: () => ['/a', '/b'], lookAhead: () => {}, prs: (repo) => { asked.push(repo); return []; },
    worktrees: (repo) => [{ dir: repo, main: true, branch: 'main', head: A }], branches: (repo) => [{ name: 'main', sha: A, movedAt: 0 }, ...(repo === '/b' ? [{ name: 'x', sha: B, movedAt: 0 }] : [])] });
  await hygiene(HYGIENE, d, { now: NOW, dry: false });
  assert.deepEqual([[...new Set(asked)], log.deleted], [['/b'], []]);
});

test('hygiene: a session opened during a pass keeps its worktree; an unreadable fresh answer keeps it too', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const dirs = ['/wt/a', '/wt/b', '/wt/c', '/wt/d', '/wt/e'];
  const { d, log } = fakeDeps({ sessions: [], users: [], branches: [], wts: [
    { dir: '/r', main: true, branch: 'main', head: A },
    ...dirs.map((dir) => ({ dir, branch: dir, head: A, locked: dir === '/wt/d' })),
  ], cwd: ['/wt/e'] });
  let live = [], reads = 0;
  const quiet = d.quiet;
  d.quiet = (dir, ms) => {
    if (dir === '/wt/a') { live = [{ p: '/wt/b', sid: 'new-session' }]; t.mock.timers.tick(14000); }
    return quiet(dir, ms);
  };
  d.readUsers = async () => (++reads === 3 ? null : live);
  const r = await hygiene(HYGIENE, d, { now: NOW, dry: false });
  assert.deepEqual(log.removed, ['/wt/a']);
  assert.equal(reads, 3, 'only candidates that passed the other checks are read');
  assert.equal(r.keeps['hygiene worktrees']['an unarchived app session uses it'], 1);
  assert.equal(r.keeps['hygiene worktrees']["the app's sessions could not be read"], 1);
});

test('hygiene: a fresh read notices an archived session reopened during the pass', async () => {
  const { d, log } = fakeDeps();
  d.readUsers = async () => [{ p: '/wt/s1', sid: 's1-session' }];
  const r = await hygiene(HYGIENE, d, { now: NOW, dry: false });
  assert.deepEqual(log.removed, ['/wt/done']);
  assert.equal(r.keeps['hygiene worktrees']['an unarchived app session uses it'], 1);
});

test('hygiene: a rejected fresh session read keeps each removal candidate', async () => {
  const { d, log } = fakeDeps();
  d.readUsers = async () => { throw new Error('app unavailable'); };
  const r = await hygiene(HYGIENE, d, { now: NOW, dry: false });
  assert.deepEqual(log.removed, []);
  assert.equal(r.keeps['hygiene worktrees']["the app's sessions could not be read"], 2);
});

test('realHygieneDeps: fresh users are read separately and a failed query stays unknown', async () => {
  let rows = [{ p: '/wt/a', sid: 's' }, { p: null, sid: 'other' }], calls = 0;
  const d = realHygieneDeps({ state: os.tmpdir(), q: async (sql) => {
    assert.match(sql, /FROM worktrees w JOIN workspaces k/);
    calls++;
    return rows;
  } });
  assert.deepEqual(await d.readUsers(), [{ p: '/wt/a', sid: 's' }]);
  rows = null;
  assert.equal(await d.readUsers(), null);
  assert.equal(calls, 2);
});

test('hygiene: what the app uses is read again within a long pass', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { d, log } = fakeDeps({ sessions: [], merged: [], branches: [], wts: [{ dir: '/r', main: true, branch: 'main', head: A }, ...['/wt/a', '/wt/b', '/wt/c'].map((dir) => ({ dir, branch: dir, head: A }))] });
  let users = [];
  // A session starts to use the last worktree while the first is judged.
  Object.assign(d, { appUsers: () => users, readUses: async () => { users = [{ p: '/wt/c', sid: 's' }]; }, quiet: () => { t.mock.timers.tick(3 * 60000); return true; } });
  await hygiene(HYGIENE, d, { now: NOW, dry: false, resting: true });
  assert.deepEqual(log.removed, ['/wt/a', '/wt/b']);
});

test('hygiene: a session reopened, or a branch checked out, during a pass keeps what it uses', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { d, log } = fakeDeps({ users: [], merged: ['taken', 'free'], branches: ['free', 'taken'].map((name) => ({ name, sha: B, movedAt: 0 })), wts: [{ dir: '/r', main: true, branch: 'main', head: A }, { dir: '/wt/a', branch: 'a', head: A }, { dir: '/wt/s1', branch: 's1', head: A }] });
  let users = [];
  const listed = d.worktrees, deleteBranch = d.deleteBranch;
  Object.assign(d, {
    appUsers: () => users, readUses: async () => { users = [{ p: '/wt/s1', sid: 's1-session' }]; }, quiet: () => { t.mock.timers.tick(6 * 60000); return true; },
    worktrees: (repo) => [...listed(repo), ...(log.deleted.length ? [{ dir: '/wt/new', branch: 'taken', head: B }] : [])], deleteBranch,
  });
  await hygiene(HYGIENE, d, { now: NOW, dry: false, resting: true });
  assert.deepEqual([log.archived, log.removed, log.deleted], [['s1-session'], ['/wt/a'], ['free']]);
});

test('realHygieneDeps: the place is kept between passes, and an unreadable one starts at the top', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-places-'));
  const deps = () => realHygieneDeps({ home: state, copilotHome: state, state });
  assert.deepEqual(deps().places(), {});
  deps().savePlaces({ 'worktrees /r': '/wt/n4' });
  assert.deepEqual(deps().places(), { 'worktrees /r': '/wt/n4' });
  fs.writeFileSync(path.join(state, 'hygiene-places.json'), '{');
  assert.deepEqual(deps().places(), {});
  fs.rmSync(state, { recursive: true });
});

test('pass: the hygiene stage runs in safe mode and with plenty of free space, and is in the pass row', async () => {
  const { d: h, log } = fakeDeps();
  const d = {
    now: () => NOW, usage: () => ({ pct: 10, free: 500 * GIB }), ledger: () => {}, readState: () => ({}), writeState: () => {},
    caches: () => [], histories: () => [], breakdown: () => null, hygiene: h,
  };
  const r = await pass({ t: { safeMode: true } }, d);
  assert.deepEqual(log.archived, ['s1-session']);
  assert.deepEqual(log.removed, ['/wt/done', '/wt/s1']);
  assert.equal(r.hygiene.worktrees.length, 2);
  assert.equal(r.hygiene.sessions.length, 1);
  const off = fakeDeps();
  await pass({ t: { safeMode: true, hygiene: { ...HYGIENE, enabled: false } } }, { ...d, hygiene: off.d });
  assert.deepEqual(off.log.removed, []);
});

// The real deps against real git: a finished worktree, a merged branch, an unpushed one and a dirty one.
test('realHygieneDeps: git proofs on a real repository', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-'));
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  try {
    const origin = path.join(root, 'origin.git'), repo = path.join(root, 'code', 'r');
    g(root, 'init', '-q', '--bare', '-b', 'main', origin);
    g(root, 'clone', '-q', origin, repo);
    fs.writeFileSync(path.join(repo, 'a'), '1'); g(repo, 'add', 'a'); g(repo, 'commit', '-qm', 'a'); g(repo, 'push', '-q', 'origin', 'main');
    g(repo, 'remote', 'set-head', 'origin', 'main');
    g(repo, 'branch', 'merged');
    g(repo, 'worktree', 'add', '-q', path.join(root, 'wt-done'), '-b', 'done');
    g(repo, 'worktree', 'add', '-q', path.join(root, 'wt-new'), '-b', 'new');
    fs.writeFileSync(path.join(root, 'wt-new', 'b'), '2'); g(path.join(root, 'wt-new'), 'add', 'b'); g(path.join(root, 'wt-new'), 'commit', '-qm', 'b');
    const git = (d, args, o = {}) => { try { return { status: 0, stdout: execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...o }) }; } catch (e) { return { status: e.status ?? 1, stdout: String(e.stdout || '') }; } };
    const { remove, fetch } = realDiskDeps({ home: root }).hygieneDeps();
    const gitCommon = (d) => { const r = git(d, ['rev-parse', '--path-format=absolute', '--git-common-dir']); return r.status === 0 ? r.stdout.trim() : null; };
    const x = realHygieneDeps({
      home: root, copilotHome: path.join(root, '.copilot'), state: path.join(root, 'state'), git, remove, hung: new Set(), gitCommon, fetch, ghBin: '/nonexistent/gh',
      canon: (p) => { try { return fs.realpathSync(p); } catch { return p; } }, q: async () => null, open: () => false, quietSince: () => true,
      dirty: (d) => git(d, ['status', '--porcelain']).stdout.trim() !== '', protectedDirect: () => null, size: () => 0, removalLog: () => {}, archiveSession: async () => ({ ok: true }), drains: () => new Set(),
    });
    assert.deepEqual(x.repos(), [repo]);
    const wts = x.worktrees(repo);
    assert.deepEqual(wts.map((w) => [path.basename(w.dir), w.main, w.branch]), [['r', true, 'main'], ['wt-done', false, 'done'], ['wt-new', false, 'new']]);
    const tipOf = (w) => x.tip(repo, { dir: w.dir, sha: w.head, branch: w.branch, detached: w.detached, prs: () => x.prs(repo) });
    assert.equal(whyKeepTip(tipOf(wts[1])), null);
    assert.match(whyKeepTip(tipOf(wts[2])), /no remote has/);
    fs.writeFileSync(path.join(root, 'wt-done', 'junk'), 'x');
    assert.match(whyKeepTip(tipOf(wts[1])), /uncommitted/);
    fs.rmSync(path.join(root, 'wt-done', 'junk'));
    assert.equal(x.prs(repo), null);
    assert.deepEqual([...x.merged(repo, x.defaultBranch(repo).ref)].sort(), ['done', 'main', 'merged']);
    const m = x.branches(repo).find((b) => b.name === 'merged');
    assert.equal(x.deleteBranch(repo, 'merged', B), false);
    assert.equal(x.deleteBranch(repo, 'merged', m.sha), true);
    assert.ok(x.remove(repo, wts[1].dir));
    assert.ok(!fs.existsSync(wts[1].dir));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('realHygieneDeps: falls back to per-branch gh lookup when repo PR list hits prListLimit (squash-merged PRs whose remote branch was deleted), and discovers ~/.copilot/repos/*', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-trunc-')));
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  try {
    const origin = path.join(root, 'origin.git'), repo = path.join(root, 'code', 'tandem'), copilotRepo = path.join(root, '.copilot', 'repos', 'app-repo');
    g(root, 'init', '-q', '--bare', '-b', 'main', origin);
    g(root, 'clone', '-q', origin, repo);
    fs.writeFileSync(path.join(repo, 'shared.rs'), 'v0\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'init'); g(repo, 'push', '-q', 'origin', 'main');
    g(repo, 'remote', 'set-head', 'origin', 'main');
    fs.mkdirSync(path.dirname(copilotRepo), { recursive: true });
    g(root, 'init', '-q', copilotRepo);

    const pool = path.join(root, 'code', 'tandem-wt.noindex');
    fs.mkdirSync(pool, { recursive: true });
    const wtSquash = path.join(pool, 'agent-squash'), wtOpen = path.join(pool, 'agent-open'), wtDirty = path.join(pool, 'agent-dirty');
    g(repo, 'worktree', 'add', '-q', wtSquash, '-b', 'old-squash');
    fs.writeFileSync(path.join(wtSquash, 'shared.rs'), 'squash-change\n'); g(wtSquash, 'add', '.'); g(wtSquash, 'commit', '-qm', 'squash');
    const squashSha = g(wtSquash, 'rev-parse', 'HEAD');

    g(repo, 'worktree', 'add', '-q', wtOpen, '-b', 'old-open');
    fs.writeFileSync(path.join(wtOpen, 'shared.rs'), 'open-change\n'); g(wtOpen, 'add', '.'); g(wtOpen, 'commit', '-qm', 'open');
    const openSha = g(wtOpen, 'rev-parse', 'HEAD');

    g(repo, 'worktree', 'add', '-q', wtDirty, '-b', 'old-dirty');
    fs.writeFileSync(path.join(wtDirty, 'shared.rs'), 'dirty-change\n'); g(wtDirty, 'add', '.'); g(wtDirty, 'commit', '-qm', 'dirty');
    fs.writeFileSync(path.join(wtDirty, 'untracked.txt'), 'wip');

    // Main later changes shared.rs and remote branch for old-squash is gone (not pushed to origin): only GitHub MERGED PR proves it saved & finished.
    fs.writeFileSync(path.join(repo, 'shared.rs'), 'later-main\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'later'); g(repo, 'push', '-q', 'origin', 'main');

    const ghData = {
      all: [
        { number: 9999, state: 'MERGED', headRefName: 'recent-1', headRefOid: A },
        { number: 9998, state: 'MERGED', headRefName: 'recent-2', headRefOid: B },
      ],
      byBranch: {
        'old-squash': [{ number: 1200, state: 'MERGED', headRefName: 'old-squash', headRefOid: squashSha }],
        'old-open': [{ number: 1201, state: 'OPEN', headRefName: 'old-open', headRefOid: openSha }],
      },
    };
    const callsLog = path.join(root, 'gh-calls.log');
    fs.writeFileSync(path.join(root, 'gh.json'), JSON.stringify(ghData));
    const gh = path.join(root, 'gh');
    fs.writeFileSync(gh, `#!/bin/sh\necho "$*" >> "${callsLog}"\nbranch=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "--head" ]; then branch="$2"; shift 2; else shift; fi; done\nnode -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(JSON.stringify(process.argv[2] ? (d.byBranch[process.argv[2]]||[]) : d.all));' "${path.join(root, 'gh.json')}" "$branch"\n`, { mode: 0o755 });

    const git = (d, args, o = {}) => { try { return { status: 0, stdout: execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...o }) }; } catch (e) { return { status: e.status ?? 1, stdout: String(e.stdout || '') }; } };
    const gitCommon = (d) => { const r = git(d, ['rev-parse', '--path-format=absolute', '--git-common-dir']); return r.status === 0 ? r.stdout.trim() : null; };
    const x = realHygieneDeps({
      home: root, copilotHome: path.join(root, '.copilot'), state: path.join(root, 'state'), git, hung: new Set(), gitCommon, fetch: realDiskDeps({ home: root }).hygieneDeps().fetch, ghBin: gh, prListLimit: 2,
      canon: (p) => { try { return fs.realpathSync(p); } catch { return p; } }, q: async () => null, open: () => false, quietSince: () => true,
      dirty: (d) => git(d, ['status', '--porcelain']).stdout.trim() !== '', protectedDirect: () => null, size: () => 0, removalLog: () => {}, archiveSession: async () => ({ ok: true }), drains: () => new Set(),
    });
    assert.deepEqual(x.repos().sort(), [copilotRepo, repo].sort(), 'discovers both ~/code/* and ~/.copilot/repos/*');

    const tipOf = (dir, branch, sha) => x.tip(repo, { dir, sha, branch, detached: false, prs: () => x.prs(repo) });
    assert.equal(whyKeepTip(tipOf(wtSquash, 'old-squash', squashSha)), null, 'truncated squash-merged PR is resolved by targeted --head fallback');
    assert.match(whyKeepTip(tipOf(wtOpen, 'old-open', openSha)), /open PR/, 'open PR from targeted fallback stays kept');
    assert.match(whyKeepTip(tipOf(wtDirty, 'old-dirty', g(wtDirty, 'rev-parse', 'HEAD'))), /uncommitted/, 'dirty worktree stays kept without calling gh');

    // Second lookup for old-squash hits cache (no extra gh subprocess).
    const beforeCalls = fs.readFileSync(callsLog, 'utf8').trim().split('\n').length;
    assert.equal(whyKeepTip(tipOf(wtSquash, 'old-squash', squashSha)), null);
    const afterCalls = fs.readFileSync(callsLog, 'utf8').trim().split('\n').length;
    assert.equal(afterCalls, beforeCalls, 'branch PR fallback is cached');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('readTailGz: returns complete tail lines from gzipped JSONL and rejects corrupt gzip', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-gz-'));
  try {
    const f = path.join(root, 'events.jsonl.gz');
    const lines = Array.from({ length: 200 }, (_, i) => JSON.stringify({ type: 'assistant.message', i, pad: 'x'.repeat(200) }));
    fs.writeFileSync(f, zlib.gzipSync(`${lines.join('\n')}\n`));
    const tail = await readTailGz(f, 2048);
    assert.ok(tail.length > 0 && tail.length < 200, 'trimmed to tail window');
    for (const l of tail) if (l) assert.doesNotThrow(() => JSON.parse(l), 'every returned line is complete JSON');
    assert.equal(JSON.parse(tail.filter(Boolean).at(-1)).i, 199);

    const bad = path.join(root, 'bad.jsonl.gz');
    fs.writeFileSync(bad, 'not-gzip');
    await assert.rejects(() => readTailGz(bad));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// What an agent said at the end of each turn, and whether it still waits: both the hourly and the low-disk clean-up must agree.
const SAID = [
  [true, 'The build is still going.'], [true, 'Parked until Apple answers.'], [true, 'Alarm set for 07:30.'], [true, 'Nothing more to do here until the certificate arrives.'],
  [false, 'Waiting for CI: passed.'], [true, 'Waiting for the release.', 'Merged the docs fix.'], [false, 'Waiting for the release.', 'The release is out.'],
  [true, 'The alarm is set for 22:15.'], [false, 'Waiting for review: approved and merged.'],
];
const saidEvents = (said, summary = false) => said.flatMap((content) => [['user.message', { content: 'Go on.' }], summary ? ['session.task_complete', { summary: content }] : ['assistant.message', { content }], ['assistant.turn_end', {}]]).map(([type, data]) => JSON.stringify({ type, data }));

test('both cleanup routes keep a set alarm and finish an approved and merged review', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-wording-'));
  try {
    for (const [i, [waits, ...said]] of SAID.entries()) for (const gz of [false, true]) for (const summary of [false, true]) {
      const content = said.join(' / '), id = `said-${i}-${gz}-${summary}`, dir = path.join(root, 'session-state', id);
      fs.mkdirSync(dir, { recursive: true });
      const text = `${saidEvents(said, summary).join('\n')}\n`;
      const file = path.join(dir, gz ? 'events.jsonl.gz' : 'events.jsonl');
      fs.writeFileSync(file, gz ? zlib.gzipSync(text) : text);
      const now = Date.now(), old = new Date(now - 10 * H);
      fs.utimesSync(file, old, old);
      const reader = realHygieneDeps({
        home: root, copilotHome: root, state: path.join(root, 'state'), drains: () => new Set(),
        q: async (sql) => sql.includes('LEFT JOIN worktrees') ? [{ id, loc: 'local', updated: old.toISOString(), dir: root }] : [],
      });
      const sessions = await reader.sessions(HYGIENE, now);
      const { d, log } = fakeDeps({ sessions, wts: [], branches: [] });
      sessions[0].tips = (await fakeDeps().d.sessions())[0].tips;
      const output = [];
      const result = await hygiene(HYGIENE, d, { now, out: (line) => output.push(line) });
      assert.deepEqual(log.archived, waits ? [] : [id], `${content} / ${gz} / ${summary}`);
      assert.deepEqual(result.promised.map((s) => s.said), waits ? [said[0]] : []);
      if (waits) assert.ok(output.some((line) => line.includes(said[0])));
      const why = await sessionWaits(dir);
      if (waits) assert.match(why, /still to come/); else assert.equal(why, null);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('sessionWaits: an answer, a shell after task_complete, a promise or an unreadable history; nothing for a finished or absent one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-waits-'));
  const e = (type, data = {}) => JSON.stringify({ type, data });
  const put = (id, ls, gz) => { const d = path.join(root, id); fs.mkdirSync(d); const t = `${ls.join('\n')}\n`; fs.writeFileSync(path.join(d, gz ? 'events.jsonl.gz' : 'events.jsonl'), gz ? zlib.gzipSync(t) : t); return d; };
  const shell = [e('tool.execution_start', { toolCallId: 'b', toolName: 'bash', arguments: { mode: 'async', shellId: 'rel' } }), e('tool.execution_complete', { toolCallId: 'b', result: 'shellId: rel' })];
  try {
    assert.match(await sessionWaits(put('ask', [e('user_input.requested', { requestId: 'r' })])), /answer/);
    assert.match(await sessionWaits(put('shell', [...shell, e('session.task_complete')])), /background/);
    assert.match(await sessionWaits(put('words', [e('assistant.message', { content: "I'll look at 9am" })], true)), /still to come: "I'll look at 9am"/);
    assert.equal(await sessionWaits(put('done', [e('assistant.message', { content: 'Released.' }), e('session.task_complete')])), null);
    for (const [i, [waits, ...said]] of SAID.entries()) for (const gz of [false, true]) for (const summary of [false, true]) {
      const why = await sessionWaits(put(`said-${i}-${gz}-${summary}`, saidEvents(said, summary), gz));
      if (waits) assert.match(why, /still to come/, said.join(' / ')); else assert.equal(why, null, said.join(' / '));
    }
    assert.equal(await sessionWaits(path.join(root, 'none')), null);
    fs.mkdirSync(path.join(root, 'bad')); fs.writeFileSync(path.join(root, 'bad', 'events.jsonl.gz'), 'x');
    assert.match(await sessionWaits(path.join(root, 'bad')), /could not be read/);
    fs.mkdirSync(path.join(root, 'nohistory'));
    assert.match(await sessionWaits(path.join(root, 'nohistory')), /could not be read/, 'a folder without its history');
    fs.mkdirSync(path.join(root, 'plain', 'events.jsonl'), { recursive: true });
    assert.match(await sessionWaits(path.join(root, 'plain')), /could not be read/, 'a plain history that is there but gives nothing');
    // 300 KB of output after the shell started: a compressed history is read as far back as a plain one.
    const long = [...shell, ...Array.from({ length: 300 }, () => e('tool.output', { text: 'x'.repeat(1024) }))], ended = e('system.notification', { kind: { shellId: 'rel' } });
    for (const gz of [false, true]) {
      assert.match(await sessionWaits(put(`long-${gz}`, [...long, e('session.task_complete')], gz)), /background/);
      assert.equal(await sessionWaits(put(`long-ended-${gz}`, [...long, ended, e('session.task_complete')], gz)), null);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('realHygieneDeps.sessions: reads events.jsonl.gz (clean, waiting, corrupt) and falls back to updated_at only when session-state/<id> is absent', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyg-sess-')));
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  try {
    const origin = path.join(root, 'origin.git'), repo = path.join(root, 'code', 'r');
    g(root, 'init', '-q', '--bare', '-b', 'main', origin);
    g(root, 'clone', '-q', origin, repo);
    fs.writeFileSync(path.join(repo, 'a'), '1'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'a'); g(repo, 'push', '-q', 'origin', 'main');
    g(repo, 'remote', 'set-head', 'origin', 'main');
    const mkWt = (name) => { const d = path.join(root, `wt-${name}`); g(repo, 'worktree', 'add', '-q', d, '-b', name); return d; };
    const wts = { clean: mkWt('gz-clean'), wait: mkWt('gz-wait'), bad: mkWt('gz-bad'), shell: mkWt('done-shell'), words: mkWt('gz-words'), done: mkWt('done-done'), badplain: mkWt('bad-plain'), nodir: mkWt('no-dir'), empty: mkWt('empty-dir'), ...Object.fromEntries(SAID.map((_, i) => [`said${i}`, mkWt(`said-${i}`)])) };
    const copilotHome = path.join(root, '.copilot');
    const oldDate = new Date(NOW - 10 * H);
    const putGz = (id, content) => {
      const dir = path.join(copilotHome, 'session-state', id);
      fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, 'events.jsonl.gz');
      fs.writeFileSync(f, content);
      fs.utimesSync(f, oldDate, oldDate);
    };
    putGz('gz-clean', zlib.gzipSync(`${JSON.stringify({ type: 'session.start' })}\n${JSON.stringify({ type: 'session.idle' })}\n`));
    putGz('gz-wait', zlib.gzipSync(`${JSON.stringify({ type: 'session.start' })}\n${JSON.stringify({ type: 'user_input.requested', data: { requestId: 'r1' } })}\n`));
    putGz('gz-bad', Buffer.from('corrupt-bytes'));
    const e = (type, data = {}) => JSON.stringify({ type, data });
    const shell = [e('session.start'), e('tool.execution_start', { toolCallId: 'b', toolName: 'bash', arguments: { mode: 'async', shellId: 'rel' } }), e('tool.execution_complete', { toolCallId: 'b', result: 'shellId: rel' })];
    const finish = [e('assistant.message', { content: 'Done.' }), e('assistant.turn_end'), e('session.task_complete', { summary: 'Fixed and released.' })];
    const putPlain = (id, ls) => { const dir = path.join(copilotHome, 'session-state', id); fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, 'events.jsonl'); fs.writeFileSync(f, `${ls.join('\n')}\n`); fs.utimesSync(f, oldDate, oldDate); };
    putPlain('done-shell', [...shell, ...finish]);
    fs.mkdirSync(path.join(copilotHome, 'session-state', 'bad-plain', 'events.jsonl'), { recursive: true });
    putPlain('done-done', [...shell, e('system.notification', { kind: { shellId: 'rel' } }), ...finish]);
    putGz('gz-words', zlib.gzipSync(`${[e('session.start'), e('assistant.message', { content: "Merged. I'll look at 9am." }), e('assistant.turn_end')].join('\n')}\n`));
    SAID.forEach(([, ...said], i) => putPlain(`said-${i}`, saidEvents(said)));
    fs.mkdirSync(path.join(copilotHome, 'session-state', 'empty-dir'), { recursive: true });
    // no-dir intentionally has no session-state/no-dir folder at all

    const oldIso = oldDate.toISOString();
    const sessionRows = Object.entries(wts).map(([k, dir]) => ({
      id: k === 'clean' ? 'gz-clean' : k === 'wait' ? 'gz-wait' : k === 'bad' ? 'gz-bad' : k === 'nodir' ? 'no-dir' : k === 'empty' ? 'empty-dir' : path.basename(dir).replace(/^wt-/, ''),
      running: 0, loc: 'local', updated: oldIso, wtype: 'worktree', branch: path.basename(dir).replace(/^wt-/, ''), pr: null, dir,
    }));
    const q = async (sql) => {
      if (sql.includes('LEFT JOIN worktrees')) return sessionRows;
      if (sql.includes('FROM worktrees w JOIN workspaces')) return sessionRows.map((r) => ({ p: r.dir, sid: r.id }));
      if (sql.includes('SELECT branch FROM workspaces')) return sessionRows.map((r) => ({ branch: r.branch }));
      return [];
    };
    const git = (d, args, o = {}) => { try { return { status: 0, stdout: execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...o }) }; } catch (e) { return { status: e.status ?? 1, stdout: String(e.stdout || '') }; } };
    const gitCommon = (d) => { const r = git(d, ['rev-parse', '--path-format=absolute', '--git-common-dir']); return r.status === 0 ? r.stdout.trim() : null; };
    const x = realHygieneDeps({
      home: root, copilotHome, state: path.join(root, 'state'), git, hung: new Set(), gitCommon, fetch: realDiskDeps({ home: root }).hygieneDeps().fetch, ghBin: '/nonexistent/gh',
      canon: (p) => { try { return fs.realpathSync(p); } catch { return p; } }, q, open: () => false, quietSince: () => true,
      dirty: (d) => git(d, ['status', '--porcelain']).stdout.trim() !== '', protectedDirect: () => null, size: () => 0, removalLog: () => {}, archiveSession: async () => ({ ok: true }), drains: () => new Set(),
    });
    const sessions = await x.sessions(HYGIENE, NOW);
    const byId = Object.fromEntries(sessions.map((s) => [s.id, s]));
    assert.equal(whyKeepSession(byId['gz-clean'], NOW), null, 'clean compressed history is archiveable');
    assert.match(whyKeepSession(byId['gz-wait'], NOW), /answer/, 'unanswered ask_user inside compressed history keeps session');
    assert.match(whyKeepSession(byId['done-shell'], NOW), /background/, 'a shell still open after task_complete keeps session');
    assert.match(whyKeepSession(byId['gz-words'], NOW), /still to come/, 'a promise in the last message keeps session');
    SAID.forEach(([waits, ...said], i) => {
      const why = whyKeepSession(byId[`said-${i}`], NOW);
      if (waits) assert.match(why, /still to come/, said.join(' / ')); else assert.equal(why, null, said.join(' / '));
    });
    assert.match(whyKeepSession(byId['bad-plain'], NOW), /could not be read/, 'a plain history that is there but gives nothing keeps session');
    assert.equal(whyKeepSession(byId['done-done'], NOW), null, 'a finished task whose shell ended is archiveable');
    assert.match(whyKeepSession(byId['gz-bad'], NOW), /history could not be read/, 'corrupt compressed history fails closed');
    assert.equal(whyKeepSession(byId['no-dir'], NOW), null, 'absent session-state/<id> dir falls back to updated_at');
    assert.match(whyKeepSession(byId['empty-dir'], NOW), /history could not be read/, 'existing session-state/<id> dir missing events file still fails closed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ordinary hygiene keeps shells older than the tail, then archives ended and known-finished long histories', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-hygiene-'));
  const copilotHome = path.join(root, '.copilot'), dir = path.join(root, 'checkout');
  fs.mkdirSync(dir);
  const e = (type, data = {}) => JSON.stringify({ type, data });
  const shell = [e('session.start'), e('tool.execution_start', { toolCallId: 'b', toolName: 'bash', arguments: { mode: 'async', shellId: 'rel' } }), e('tool.execution_complete', { toolCallId: 'b', result: 'shellId: rel' })];
  const output = Array.from({ length: 4300 }, () => e('tool.output', { text: 'x'.repeat(1024) }));
  const end = e('system.notification', { kind: { shellId: 'rel' } });
  const finish = e('session.task_complete', { summary: 'Finished and released.' });
  const old = new Date(NOW - 10 * H), rows = [];
  for (const gz of [false, true]) {
    for (const state of ['open', 'ended', 'finished']) {
      const id = `${state}-${gz}`, sdir = path.join(copilotHome, 'session-state', id);
      fs.mkdirSync(sdir, { recursive: true });
      const ls = [...(state === 'finished' ? [e('session.start')] : shell), ...output, ...(state === 'ended' ? [end] : []), finish];
      const text = `${ls.join('\n')}\n`, file = path.join(sdir, gz ? 'events.jsonl.gz' : 'events.jsonl');
      assert.ok(Buffer.byteLength(text) > 4 * 1024 * 1024);
      fs.writeFileSync(file, gz ? zlib.gzipSync(text) : text);
      fs.utimesSync(file, old, old);
      rows.push({ id, dir, running: 0, loc: 'local', updated: old.toISOString(), pr: null });
    }
  }
  const real = realHygieneDeps({
    home: root, copilotHome, state: path.join(root, 'state'), canon: (p) => p, drains: () => new Set(),
    q: async (sql) => sql.includes('LEFT JOIN worktrees') ? rows : [],
  });
  const f = fakeDeps();
  f.d.sessions = async (...args) => {
    const sessions = await real.sessions(...args);
    for (const s of sessions) s.tips = () => [{ hung: false, dirty: false, unpushed: false, landedBy: 'in origin/main' }];
    return sessions;
  };
  f.d.repos = () => [];
  const result = await hygiene(HYGIENE, f.d, { now: NOW, dry: false });
  assert.deepEqual(f.log.archived.sort(), ['ended-false', 'ended-true', 'finished-false', 'finished-true']);
  assert.equal(result.keeps['hygiene sessions']['it waits on background work'], 2);
  const sent = [];
  f.d.archive = async (id, beforeSend) => {
    if (id === 'ended-false') fs.appendFileSync(path.join(copilotHome, 'session-state', id, 'events.jsonl'), shell.join('\n'));
    if (!beforeSend()) return { ok: false };
    sent.push(id);
    return { ok: true };
  };
  await hygiene(HYGIENE, f.d, { now: NOW, dry: false });
  assert.deepEqual(sent.sort(), ['ended-true', 'finished-false', 'finished-true']);
});

test('history gathering shares the hygiene budget, archives earlier candidates and leaves the rest unread', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-tail-1975-attempt-1-budget-'));
  const copilotHome = path.join(root, '.copilot'), dir = path.join(root, 'checkout');
  fs.mkdirSync(dir);
  const old = new Date(NOW - 10 * H), rows = [];
  for (let i = 0; i < 12; i++) {
    const id = String(i), sdir = path.join(copilotHome, 'session-state', id);
    fs.mkdirSync(sdir, { recursive: true });
    const file = path.join(sdir, 'events.jsonl');
    fs.writeFileSync(file, '{"type":"session.task_complete"}\n');
    fs.utimesSync(file, old, old);
    rows.push({ id, dir, running: 0, loc: 'local', updated: old.toISOString(), pr: null });
  }
  const real = realHygieneDeps({
    home: root, copilotHome, state: path.join(root, 'state'), canon: (p) => p, drains: () => new Set(),
    q: async (sql) => sql.includes('LEFT JOIN worktrees') ? rows : [],
  });
  const f = fakeDeps();
  f.d.repos = () => [];
  f.d.sessions = async (...args) => {
    const sessions = await real.sessions(...args);
    for (const s of sessions) s.tips = () => [{ hung: false, dirty: false, unpushed: false, landedBy: 'in origin/main' }];
    return sessions;
  };
  let clock = 1000, reads = 0;
  const create = fs.createReadStream;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(fs, 'createReadStream', (...args) => { reads++; clock += 6000; return create(...args); });
  const result = await hygiene({ ...HYGIENE, budgetMs: 20000 }, f.d, { now: NOW, dry: false });
  assert.equal(reads, 2);
  assert.deepEqual(f.log.archived, ['0']);
  assert.equal(result.waiting, 11);
  reads = 0;
  await hygiene(HYGIENE, f.d, { now: NOW, dry: false, late: () => true });
  assert.equal(reads, 0, 'an expired pass reads no history');
  clock = 1000;
  const outer = await hygiene(HYGIENE, f.d, { now: NOW, dry: false, deadline: 11000 });
  assert.equal(reads, 2, 'the outer pass can end before the session budget');
  assert.deepEqual(f.log.archived, ['0', '0']);
  assert.equal(outer.waiting, 11);
});
