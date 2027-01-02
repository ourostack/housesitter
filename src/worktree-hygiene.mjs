// Worktree hygiene: the stage of every disk-prune pass (launchd, every ten minutes) that keeps the count of worktrees,
// merged branches and finished sessions flat, whatever the free space and in safe mode too, since every step is proven
// recoverable before it is taken and an unknown answer keeps the item. In this order:
//   1. finished sessions: an app session idle for `sessionIdleMs`, not running, with no automation, no unarchived session it
//      coordinates, not a drain target, nothing awaited or in flight in its history, whose checkout is clean, saved and
//      finished (below), and whose agent didn't last say something is still to come (that one is listed), is archived through the app (reversible, worktree kept). A chat with
//      no checkout is never taken. `flagOnly` lists them instead.
//   2. finished worktrees: a linked worktree of any primary clone (~/code/*, the desk, the CIT workspace), wherever it lives,
//      that is not locked, held (AgentBundles, a vault), a Housesitter release, a keeper or prewarm, in the app's reusable
//      pool, run from by launchd, or used by an unarchived app session; quiet for `quietMs`; open in no process (and no
//      process's cwd, checked fresh right before removal); clean; saved (no commit on no remote, or GitHub keeps its PR at or after HEAD);
//      and finished (its work is on the default branch, or its branch's PR is merged or closed at or after HEAD, or it is a
//      detached checkout of commits a remote has). Removed with `git worktree remove`, never --force.
//   3. merged branches: a local branch no worktree has checked out and no unarchived session names, unmoved for `quietMs`,
//      whose tip is on the default branch or whose merged or closed PR ends at its tip. Deleted with a compare-and-delete
//      `git update-ref -d`. An open PR keeps a worktree, a branch or a session, always.
// Every removal is logged with what restores it (the branch and SHA). A list too long for one pass goes on in the next from
// where the time ran out, so its last entries get their turn too.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { inTurn } from './idle-agents.mjs';
import { backgroundOf, openRequests, promiseOf } from './restart-guards.mjs';
import { readHistoryEvidence } from './history-evidence.mjs';

// Stream-decompresses a gzipped JSONL history, keeping only a rolling tail window so large histories stay bounded in memory.
export async function readTailGz(file, bytes = 4 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0, dropped = false;
    const src = fs.createReadStream(file);
    const gz = zlib.createGunzip();
    const fail = (err) => { src.destroy(); gz.destroy(); reject(err); };
    src.on('error', fail);
    gz.on('error', fail);
    gz.on('data', (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      while (chunks.length > 1 && total - chunks[0].length >= bytes) { total -= chunks.shift().length; dropped = true; }
    });
    gz.on('end', () => {
      let buf = Buffer.concat(chunks, total);
      const trimmed = dropped || buf.length > bytes;
      if (trimmed) buf = buf.subarray(buf.length - bytes);
      const lines = buf.toString('utf8').split('\n');
      resolve(trimmed ? lines.slice(1) : lines);
    });
    src.pipe(gz);
  });
}

// A history that is there but gives no line (it can't be read, or it is empty) says nothing about what is owed, so it is an error.
function sure(lines) { if (!lines.some((l) => l)) throw new Error('the history could not be read'); return lines; }

const stat = (file) => fs.statSync(file, { throwIfNoEntry: false });

// A session can resume into a new plain file while we are reading the compressed one.
function historySnapshot(sdir) {
  const plain = path.join(sdir, 'events.jsonl');
  const direct = stat(plain), before = direct ?? stat(`${plain}.gz`);
  if (!before && stat(sdir)) throw new Error('missing history');
  if (before && !before.isFile()) throw new Error('history is not a regular file');
  const file = direct ? plain : `${plain}.gz`;
  const current = () => {
    try {
      if (!before) return !stat(sdir);
      if (!direct && stat(plain)) return false;
      const after = stat(file);
      return ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every((key) => before[key] === after?.[key]);
    } catch { return false; }
  };
  return before ? { file, compressed: !direct, mtime: before.mtimeMs, current } : { current };
}

async function readWaitEvidence(sdir, deadline = Infinity, idleBefore = Infinity) {
  const { file, compressed, mtime, current } = historySnapshot(sdir);
  if (!file || mtime > idleBefore) return { mtime, current, open: {}, background: [] };
  const timeoutMs = Math.min(10000, deadline - Date.now());
  if (timeoutMs <= 0) throw new Error('history evidence exceeded its time budget');
  const { lines, backgroundLines } = await readHistoryEvidence(file, compressed, timeoutMs);
  if (!current()) throw new Error('history changed during the read');
  sure(lines);
  return { mtime, current, open: openRequests(lines), background: backgroundOf(backgroundLines), promise: promiseOf(lines) };
}

const H = 3600000;
const PROMISED = 'its agent said something is still to come';
const UNSURE = 'its branch may have an open PR that could not be looked up';
export const PR_LIST_LIMIT = 1000;
export const HYGIENE = {
  enabled: true,
  quietMs: 2 * H, // a worktree or branch changed within this is kept
  sessionIdleMs: 6 * H, // a session active within this is kept
  ghLookups: 10, // repository PR lists and REST identity reads a pass may spend; PR answers are cached for `prCacheMs`
  branchGhLookups: 25, // targeted `gh pr list --head <branch>` calls a pass may spend when a repo's PR list hit PR_LIST_LIMIT
  prCacheMs: 30 * 60000,
  worktreesPerPass: 100,
  branchesPerPass: 500,
  archivesPerPass: 20,
  flagOnly: false, // list the sessions it would archive, archive none
  budgetMs: 5 * 60000, // the stage ends after this; the rest waits for the next pass
  usesMaxAge: 5 * 60000, // how old the lists of open files, app sessions and the app's worktree pool may get within a pass
  restingBudgetMs: 15 * 60000, // ... or after this in a pass that does nothing else; sessions still get half of `budgetMs`
};
const LOOKUPS_AT_ONCE = 40; // branches one request asks about
const COMMITS_AT_ONCE = 10; // GitHub often gives no answer in a large repository when one request asks about more

// `disk_prune.hygiene` in the host config: { enabled, quiet_hours, session_idle_hours, gh_lookups, branch_gh_lookups,
// worktrees_per_pass, branches_per_pass, archives_per_pass, flag_only, budget_minutes, resting_budget_minutes }. Anything missing or not a positive number keeps its default.
export function hygieneSettings(cfg = {}) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
  return {
    ...HYGIENE,
    enabled: c.enabled !== false,
    quietMs: num(c.quiet_hours, HYGIENE.quietMs / H) * H,
    sessionIdleMs: num(c.session_idle_hours, HYGIENE.sessionIdleMs / H) * H,
    ghLookups: num(c.gh_lookups, HYGIENE.ghLookups),
    branchGhLookups: num(c.branch_gh_lookups, HYGIENE.branchGhLookups),
    worktreesPerPass: num(c.worktrees_per_pass, HYGIENE.worktreesPerPass),
    branchesPerPass: num(c.branches_per_pass, HYGIENE.branchesPerPass),
    archivesPerPass: num(c.archives_per_pass, HYGIENE.archivesPerPass),
    flagOnly: c.flag_only === true,
    budgetMs: num(c.budget_minutes, HYGIENE.budgetMs / 60000) * 60000,
    restingBudgetMs: num(c.resting_budget_minutes, HYGIENE.restingBudgetMs / 60000) * 60000,
  };
}

const HELD_PATH = /(^|\/)(AgentBundles|vault|vm-extra\.img)(\/|$)/i;
export const RESERVED_NAME = /^(keeper-|copilot-prewarm-)/;
const hours = (ms) => `${Math.round((ms / H) * 10) / 10} h`;
const val = (x) => (typeof x === 'function' ? x() : x);

// What a repository's PRs say about one tip. `prs`: [{ number, state, headRefName, headRefOid, commitOid? }] or null when gh did not
// answer; `isAncestor(a, b)`: true when a is in b's history. { known, open: '#N' | null, done: why | null, savedBy: why | null }.
// `commitOid` comes only from GitHub's lookup of that commit's PRs, not the repository's branch list.
// `done`: a merged or closed PR whose head is the tip or comes after it. `savedBy`: GitHub keeps that PR's head (refs/pull/N/head),
// so the tip is on GitHub even when no branch has it.
export function prFacts(prs, branch, sha, isAncestor = () => false) {
  if (!Array.isArray(prs)) return { known: false, open: null, done: null, savedBy: null };
  const mine = prs.filter((p) => (branch && p.headRefName === branch) || (sha && (p.headRefOid === sha || p.commitOid === sha)));
  const open = mine.find((p) => p.state === 'OPEN');
  const ended = mine.filter((p) => p.state === 'MERGED' || p.state === 'CLOSED');
  const at = ended.find((p) => p.headRefOid === sha);
  const after = at || ended.find((p) => p.headRefOid && isAncestor(sha, p.headRefOid));
  const say = (p, where) => `PR #${p.number} ${p.state.toLowerCase()} ${where}`;
  return { known: true, open: open ? `#${open.number}` : null, done: after ? say(after, at ? 'at its tip' : 'after its tip') : null, savedBy: after ? say(after, at ? 'at its tip' : 'after its tip') : null };
}

// Why a checkout's tip may not be let go, or null when it may. `c`: { hung, dirty, unpushed, landedBy, detached, pr: prFacts }.
// `pr.unsure`: the PR list was full, or missing for a detached checkout, and the branch's or commit's own lookup gave no answer.
// Shared by the worktree and session rules.
export function whyKeepTip(c) {
  if (!c || c.hung) return 'git did not answer';
  if (c.dirty) return 'it has uncommitted, untracked or unsaved ignored files';
  if (c.pr?.open) return 'its branch has an open PR';
  if (c.pr?.unsure) return UNSURE;
  if (c.unpushed && !c.pr?.savedBy) return 'it has commits no remote has';
  if (!(c.landedBy || c.pr?.done || (c.detached && !c.unpushed))) return c.pr?.known ? 'its work has not landed and no merged or closed PR ends at its tip' : 'its work has not landed and its PRs could not be read';
  return null;
}

// Why a linked worktree is kept, or null when it may go. `w`: { dir, main, bare, locked, pool, protectedBy, usedBy, open,
// quiet, tip }; `open`, `quiet` and `tip` may be functions, asked in this order only while the cheaper rules pass.
export function whyKeepWorktree(w, t = HYGIENE) {
  if (w.main) return 'it is the main checkout';
  if (w.bare) return 'it is bare';
  if (w.locked) return 'it is locked';
  if (HELD_PATH.test(w.dir)) return 'it is under AgentBundles or a vault';
  if (w.dir.includes('/housesitter/releases/')) return 'it is a Housesitter release';
  if (RESERVED_NAME.test(path.basename(w.dir))) return 'it is a keeper or prewarm worktree';
  if (w.pool == null) return "the app's worktree pool could not be read";
  if (w.pool) return "it is in the app's reusable worktree pool";
  if (w.protectedBy) return 'launchd or Housesitter runs from it';
  if (w.usedBy == null) return "the app's sessions could not be read";
  if (w.usedBy) return 'an unarchived app session uses it';
  if (val(w.open)) return 'a process has it open';
  if (!val(w.quiet)) return `something in it changed in the last ${hours(t.quietMs)}`;
  return whyKeepTip(val(w.tip));
}

// Why a local branch is kept, or null when it may be deleted. `b`: { name, isDefault, checkedOut, named, quiet, merged, pr, own }.
// `own`: what the branch's own lookup adds when the repository has more PRs than its list shows, asked only of one about to go.
export function whyKeepBranch(b, t = HYGIENE) {
  if (b.isDefault) return 'it is the default branch';
  if (b.checkedOut) return 'a worktree has it checked out';
  if (b.named == null) return "the app's sessions could not be read";
  if (b.named) return 'an unarchived app session names it';
  if (!val(b.quiet)) return `it moved in the last ${hours(t.quietMs)}`;
  const pr = val(b.pr);
  if (pr?.open) return 'it has an open PR';
  if (!(val(b.merged) || (pr?.done && pr.done.endsWith('at its tip')))) return 'it is not on the default branch and no merged or closed PR ends at its tip';
  const own = val(b.own);
  if (own?.open) return 'it has an open PR';
  return own?.unsure ? UNSURE : null;
}

// What a session whose folder is `sdir` still waits for, from its history alone, or null. No folder is no wait; a folder whose
// history is missing or can't be read counts as one. For the low-disk pass, which archives without the rest of whyKeepSession.
export async function sessionWaits(sdir, limits = {}) {
  const expired = () => Boolean(limits.late?.()) || (limits.deadline != null && Date.now() >= limits.deadline);
  if (expired()) return 'its history could not be read';
  let evidence;
  try {
    evidence = await readWaitEvidence(sdir, limits.deadline);
  } catch { return 'its history could not be read'; }
  if (expired()) return 'its history could not be read';
  limits.checks?.set(path.basename(sdir), evidence.current);
  if (evidence.open.waits?.length) return 'it waits on an answer';
  if (evidence.background.length) return 'it waits on background work';
  const said = evidence.promise;
  return said ? `${PROMISED}: "${said}"` : null;
}

// Why an app session is kept, or null when it may be archived. `s`: { id, remote, running, automation, coordinates, drain,
// idleAt, waits, tools, background, promise, dir, exists, appPr, tips }; `tips` may be a function returning [facts for whyKeepTip].
export function whyKeepSession(s, now, t = HYGIENE) {
  if (s.remote) return 'it runs in the cloud';
  if (s.running) return 'it is running';
  if (s.automation == null || s.coordinates == null) return "the app's automations or links could not be read";
  if (s.automation) return 'it has an automation';
  if (s.coordinates) return 'it coordinates other sessions';
  if (s.drain) return 'it is a drain target';
  if (!(s.idleAt > 0)) return 'its history could not be read';
  if (now - s.idleAt < t.sessionIdleMs) return `it was active in the last ${hours(t.sessionIdleMs)}`;
  if (s.waits?.length) return 'it waits on an answer';
  if (s.tools?.length) return 'it has a tool call in flight';
  if (s.background?.length) return 'it waits on background work';
  if (!s.dir) return 'it has no checkout (a chat)';
  if (s.appPr === 'open') return 'the app says its PR is open';
  if (!s.exists) return 'its checkout is missing';
  const tips = val(s.tips);
  if (!tips?.length) return 'nothing says its work finished';
  for (const c of tips) { const why = whyKeepTip(c); if (why) return why; }
  if (s.promise) return PROMISED;
  if (s.historyCurrent && !s.historyCurrent()) return 'its history could not be read';
  return null;
}

// The stage. `deps`: realHygieneDeps or fakes. `ctx`: { now, dry, keep(cat, why), out(line), late(), deadline, resting }.
export async function hygiene(t, deps, ctx) {
  const { now, dry } = ctx;
  const started = Date.now();
  const budget = ctx.resting ? Math.max(t.budgetMs, t.restingBudgetMs) : t.budgetMs;
  const stageDeadline = Math.min(ctx.deadline ?? Infinity, started + budget);
  deps.evidenceUntil?.(stageDeadline);
  const over = () => Date.now() - started > budget || Boolean(ctx.late?.());
  const res = { sessions: [], flagged: [], promised: [], worktrees: [], branches: [], bytes: 0, waiting: 0, keeps: {} };
  const keep = (cat, why) => { const c = (res.keeps[cat] ||= {}); c[why] = (c[why] || 0) + 1; ctx.keep?.(cat, why); };
  const verb = (did, would) => (dry ? would : did);
  const archived = new Set();
  // Where each list starts: at the first entry the last pass had no time for. A list this pass doesn't open keeps its place.
  const places = { ...(deps.places?.() || {}) };
  // `toEnd` leaves out the entries before that one: the turn that goes on here has been through them.
  const goThrough = (list, name, key, toEnd = false) => { const from = places[name]; delete places[name]; const all = inTurn(list, from, key); return toEnd && from ? all.filter((x) => key(x) >= from) : all; };
  const cut = (name, key) => { places[name] ??= key; };
  // Where the time ran out, a turn goes on next time. An entry it left unsure waits for the turn after, which starts there.
  const timeOut = (name, key) => { if (places[name]) places[`unsure ${name}`] ??= places[name]; places[name] = key; timedOut.add(name); return false; };
  const through = (name) => { const key = places[`unsure ${name}`]; delete places[`unsure ${name}`]; if (key) places[name] = key; return true; };
  const timedOut = new Set();
  // Each list may use half of the lookups left, so an early one can't use up those of the next. When a list's share runs out, the
  // first entry left unsure goes first in the next pass. A list that had none goes on from there only if nothing else stopped it.
  const lookups = () => deps.branchLookupsLeft?.(t) ?? 0;
  const later = {};
  const unsureCut = () => {
    deps.shareLookups?.(t);
    const had = lookups() > 0;
    return (why, name, key) => { if (why === UNSURE && !lookups()) { if (had) cut(name, key); else later[name] ??= key; } };
  };

  // 1. Sessions.
  const sessions = await deps.sessions(t, now, { deferHistory: true });
  if (!sessions) keep('hygiene sessions', "the app's sessions could not be read");
  // Sessions get half the budget, so the worktrees and branches get the rest.
  const deadline = Math.min(ctx.deadline ?? Infinity, started + t.budgetMs / 2);
  deps.evidenceUntil?.(deadline);
  const sessionsOver = () => over() || Date.now() >= deadline;
  const sessionUnsure = unsureCut();
  let reads = 0;
  for (const s of sessions ? goThrough(sessions, 'sessions', (x) => x.id) : []) {
    if (s.readHistory && !sessionsOver()) {
      await s.readHistory(deadline);
      // The first history had all the time there was. Starting with it again would stop every pass here, so the next one goes first.
      if (!reads++ && sessionsOver()) { res.waiting++; continue; }
    }
    if (sessionsOver()) { res.waiting++; cut('sessions', s.id); continue; }
    const why = whyKeepSession(s, now, t);
    if (why === PROMISED) res.promised.push({ id: s.id, dir: s.dir, said: s.promise });
    if (why) { keep('hygiene sessions', why); sessionUnsure(why, 'sessions', s.id); continue; }
    if (t.flagOnly) { res.flagged.push({ id: s.id, dir: s.dir }); continue; }
    if (res.sessions.length >= t.archivesPerPass) { keep('hygiene sessions', 'the per-pass archive cap was reached'); cut('sessions', s.id); continue; }
    if (!dry) {
      const a = await deps.archive(s.id, () => !sessionsOver() && (!s.historyCurrent || s.historyCurrent()));
      if (!a?.ok) { keep('hygiene sessions', 'the app did not archive it'); ctx.out?.(`kept session ${s.id.slice(0, 8)}: could not archive it (${a?.error || 'no answer'})`); continue; }
      deps.log?.({ dir: s.dir, kind: 'finished session archived', session: s.id, at: new Date(now).toISOString(), restore: 'unarchive it in the app' });
    }
    archived.add(s.id);
    res.sessions.push({ id: s.id, dir: s.dir });
  }
  if (res.promised.length) ctx.out?.(`hygiene: left ${res.promised.length} session(s) open that still have something to come: ${res.promised.map((x) => `${x.id.slice(0, 8)} ("${x.said}")`).join(', ')}`);
  if (res.flagged.length) ctx.out?.(`hygiene: ${res.flagged.length} finished session(s) would be archived (flag_only): ${res.flagged.slice(0, 10).map((x) => x.id.slice(0, 8)).join(', ')}`);
  if (res.sessions.length) ctx.out?.(`hygiene: ${verb('archived', 'would archive')} ${res.sessions.length} finished session(s): ${res.sessions.slice(0, 10).map((x) => x.id.slice(0, 8)).join(', ')}`);
  deps.evidenceUntil?.(stageDeadline);

  // 2. Worktrees, then 3. branches, one repository at a time. The next pass goes on in the repository and the list where the time
  // ran out, so a turn goes through both lists once, however many passes that takes, and then the next repository has its turn.
  let pool = deps.pool();
  let users = deps.appUsers(); // Map dir -> [session ids] of unarchived workspaces, or null
  const usedBy = (dir) => {
    if (!users) return null;
    const ids = deps.usersOf(users, dir);
    return ids.some((id) => !archived.has(id));
  };
  let named = deps.appBranches(); // Set of branch names unarchived workspaces name, or null
  // What the app and the processes use is read again once it is `usesMaxAge` old, so a longer pass doesn't trust an older answer.
  let readAt = started;
  const fresh = async () => {
    if (!deps.readUses || Date.now() - readAt < t.usesMaxAge) return;
    await deps.readUses(); readAt = Date.now();
    if (!dry) archived.clear(); // the app no longer lists those, unless somebody has reopened one since
    pool = deps.pool(); users = deps.appUsers(); named = deps.appBranches();
  };
  const all = deps.repos();
  const cutIn = places.repositories;
  places.repositories ??= all[Math.floor(now / 600000) % all.length];
  let first = true;
  for (const repo of goThrough(all, 'repositories', (x) => x)) {
    if (over()) { res.waiting++; cut('repositories', repo); continue; }
    deps.fetch(repo);
    const prs = () => deps.prs(repo, t);
    const list = deps.worktrees(repo);
    if (!list) { keep('hygiene worktrees', 'git did not list its worktrees'); continue; }
    const key = `worktrees done ${repo}`, goesOn = first && repo === cutIn, half = goesOn && Boolean(places[key]);
    let judged = false; // whether this pass got anywhere in this repository
    // Both say whether they went through their whole list. Where the time ran out counts for more than an entry left unsure before it.
    const doWorktrees = async () => {
      const unsure = unsureCut(), mine = goThrough(list.filter((x) => !x.main), `worktrees ${repo}`, (x) => x.dir, goesOn);
      deps.lookAhead?.(repo, mine.filter((w) => w.branch && !w.locked && usedBy(w.dir) === false).map((w) => w.branch));
      deps.lookAheadCommits?.(repo, mine.filter((w) => w.detached && !w.branch && !w.locked && usedBy(w.dir) === false).map((w) => w.head));
      for (const [i, w] of mine.entries()) {
        if (over()) { res.waiting += mine.length - i; return timeOut(`worktrees ${repo}`, w.dir); }
        judged = true;
        await fresh();
        if (res.worktrees.length >= t.worktreesPerPass) { keep('hygiene worktrees', 'the per-pass removal cap was reached'); cut(`worktrees ${repo}`, w.dir); continue; }
        let tip = null;
        const why = whyKeepWorktree({
          ...w, pool: pool == null ? null : deps.inPool(pool, w.dir), protectedBy: deps.protectedBy(w.dir), usedBy: usedBy(w.dir),
          open: () => deps.open(w.dir), quiet: () => deps.quiet(w.dir, t.quietMs),
          tip: () => (tip = deps.tip(repo, { dir: w.dir, sha: w.head, branch: w.branch, detached: w.detached, prs })),
        }, t);
        if (why) { keep('hygiene worktrees', why); unsure(why, `worktrees ${repo}`, w.dir); continue; }
        if (deps.cwdHeld(w.dir)) { keep('hygiene worktrees', 'a process has it as its working directory'); continue; }
        const bytes = deps.size(w.dir);
        let currentUsers;
        try { currentUsers = await deps.readUsers(); } catch { currentUsers = null; }
        const currentIds = currentUsers == null ? null : deps.usersOf(currentUsers, w.dir);
        const currentUse = currentIds == null ? null : currentIds.some((id) => !dry || !archived.has(id));
        if (currentUse == null) { keep('hygiene worktrees', "the app's sessions could not be read"); continue; }
        if (currentUse) { keep('hygiene worktrees', 'an unarchived app session uses it'); continue; }
        const how = tip.landedBy || tip.pr?.done || 'a detached checkout of commits a remote has';
        const entry = { dir: w.dir, branch: w.branch, sha: w.head, bytes, why: how };
        if (!dry) {
          deps.log?.({ ...entry, kind: 'finished worktree', at: new Date(now).toISOString(), restore: `git worktree add ${w.dir} ${w.branch || w.head}` });
          if (!deps.remove(repo, w.dir, w)) { keep('hygiene worktrees', 'git worktree remove refused'); ctx.out?.(`could not remove finished worktree ${w.dir}`); continue; }
        }
        res.worktrees.push(entry); res.bytes += bytes;
        ctx.out?.(`hygiene: ${verb('removed', 'would remove')} finished worktree ${w.dir} (${w.branch || 'detached'} at ${String(w.head).slice(0, 12)}; ${how})`);
      }
      return through(`worktrees ${repo}`);
    };
    const doBranches = async () => {
      if (over()) { res.waiting++; return false; }
      const after = dry ? list.filter((w) => !res.worktrees.some((x) => x.dir === w.dir)) : deps.worktrees(repo);
      if (!after) return true;
      const out = new Set(after.map((w) => w.branch).filter(Boolean));
      const def = deps.defaultBranch(repo);
      if (!def) { keep('hygiene branches', "origin's default branch is unknown"); return true; }
      const merged = deps.merged(repo, def.ref);
      const listed = deps.branches(repo);
      if (!listed) { keep('hygiene branches', 'git did not list its branches'); return true; }
      const unsure = unsureCut(), branches = goThrough(listed, `branches ${repo}`, (x) => x.name, half);
      const left = deps.lookAhead ? branches.filter((b) => b.name !== def.name && !out.has(b.name) && named && !named.has(b.name) && now - b.movedAt >= t.quietMs) : [];
      if (left.length && res.branches.length < t.branchesPerPass && !over()) { // with none left, no list of PRs is needed, and a pass may read only a few
        const ended = new Set((prs() || []).filter((p) => p.state !== 'OPEN').map((p) => p.headRefOid));
        deps.lookAhead(repo, left.filter((b) => merged?.has(b.name) || ended.has(b.sha)).map((b) => b.name));
      }
      for (const b of branches) {
        if (over()) { res.waiting++; return timeOut(`branches ${repo}`, b.name); }
        judged = true;
        await fresh();
        if (res.branches.length >= t.branchesPerPass) { keep('hygiene branches', 'the per-pass deletion cap was reached'); cut(`branches ${repo}`, b.name); break; }
        let pr = null;
        const why = whyKeepBranch({
          name: b.name, isDefault: b.name === def.name, checkedOut: out.has(b.name), named: named == null ? null : named.has(b.name),
          quiet: () => now - b.movedAt >= t.quietMs, merged: () => Boolean(merged?.has(b.name)),
          pr: () => (pr = prFacts(prs(), b.name, b.sha, (a, c) => deps.isAncestor(repo, a, c))),
          own: () => deps.ownPr?.(repo, b.name, b.sha, prs()),
        }, t);
        if (why) { keep('hygiene branches', why); unsure(why, `branches ${repo}`, b.name); continue; }
        const how = merged?.has(b.name) ? `on ${def.short}` : pr?.done;
        if (!dry) {
          const using = deps.worktrees(repo); // Git deletes a branch that was checked out in the meantime without a word
          if (!using || using.some((w) => w.branch === b.name)) { keep('hygiene branches', 'a worktree has it checked out'); continue; }
          if (!deps.deleteBranch(repo, b.name, b.sha)) { keep('hygiene branches', 'git did not delete it'); continue; }
          deps.log?.({ dir: repo, kind: 'merged branch', branch: b.name, sha: b.sha, why: how, at: new Date(now).toISOString(), restore: `git branch ${b.name} ${b.sha}` });
        }
        res.branches.push({ repo, branch: b.name, sha: b.sha, why: how });
      }
      return through(`branches ${repo}`);
    };
    const wentThrough = half || await doWorktrees();
    delete places[key];
    if (!wentThrough || !await doBranches()) {
      if (wentThrough) places[key] = true;
      // Going first and still judging nothing, as when a fetch takes all the time, must not hold up the others.
      if (judged || !first) cut('repositories', repo);
    }
    first = false;
  }
  for (const [name, key] of Object.entries(later)) { if (timedOut.has(name)) places[`unsure ${name}`] ??= key; else cut(name, key); }
  if (!dry) deps.savePlaces?.(places);
  const n = (cat) => Object.values(res.keeps[cat] || {}).reduce((a, b) => a + b, 0);
  ctx.out?.(`hygiene: ${verb('archived', 'would archive')} ${res.sessions.length} session(s)${res.flagged.length ? ` (${res.flagged.length} flagged)` : ''}, ${verb('removed', 'would remove')} ${res.worktrees.length} worktree(s) (${(res.bytes / 1073741824).toFixed(1)} GiB) and ${verb('deleted', 'would delete')} ${res.branches.length} merged branch(es); kept ${n('hygiene sessions')} session(s), ${n('hygiene worktrees')} worktree(s), ${n('hygiene branches')} branch(es)${res.waiting ? `; ${res.waiting} wait for the next pass` : ''}`);
  return res;
}

const sh = (cmd, args, o = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26, ...o });

// Real deps, built inside realDiskDeps from its helpers: `git(d, args, o)`, `remove(repo, dir, listed)` and `hung` (a git that
// timed out), `gitCommon(d)`, `fetch(repo)` (once per repository per pass), `ghBin`, `canon`, `q(sql)`, `open(p)` (the pass's
// lsof snapshot, taken again after `reopen()`), `quietSince(d, ms)`, `dirty(d)`, `protectedDirect(d)`, `size(d)`, `removalLog(r)`, `archiveSession(id)`, `drains()`.
export function realHygieneDeps(x) {
  const { home, copilotHome, state, git, remove, hung, gitCommon, fetch, ghBin, canon, q, open, reopen, quietSince, dirty, protectedDirect, size, removalLog, archiveSession, drains, prListLimit = PR_LIST_LIMIT } = x;
  const runGh = x.runGh || ((args, options) => sh(ghBin, args, options));
  const ok = (r) => r.status === 0;
  let ghCalls = 0, branchGhCalls = 0, share = Infinity;
  const prCache = new Map(), branchPrCache = new Map(), ahead = new Map(), aheadCommits = new Map();
  const oneByOne = new Set(); // the repositories whose branches are asked about one at a time
  const cacheFile = path.join(state, 'hygiene-prs.json'), placesFile = path.join(state, 'hygiene-places.json');
  let disk = null;
  const readCache = () => { if (disk) return disk; try { disk = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { disk = {}; } return disk; };
  const defaults = new Map();
  const defaultBranch = (repo) => {
    if (defaults.has(repo)) return defaults.get(repo);
    let ref = git(repo, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).stdout.trim();
    if (!ref) ref = ['refs/remotes/origin/main', 'refs/remotes/origin/master'].find((c) => ok(git(repo, ['rev-parse', '--verify', '--quiet', c])));
    const d = ref && !hung.has(repo) ? { ref, short: ref.replace(/^refs\/remotes\//, ''), name: ref.replace(/^refs\/remotes\/origin\//, '') } : null;
    defaults.set(repo, d);
    return d;
  };
  const isAncestor = (repo, a, b) => git(repo, ['merge-base', '--is-ancestor', a, b]).status === 0;
  // How a commit's work landed on the default branch, or null: it is in the default branch, or every path it changed since
  // they parted has the default branch's content (a squash merge).
  const landed = (repo, sha) => {
    const d = defaultBranch(repo); if (!d) return null;
    if (isAncestor(repo, sha, d.ref)) return `in ${d.short}`;
    const mb = git(repo, ['merge-base', d.ref, sha]).stdout.trim();
    if (!mb) return null;
    const mine = git(repo, ['diff', '--name-only', '-z', '--no-renames', mb, sha]).stdout.split('\0').filter(Boolean);
    if (!mine.length) return null;
    const diff = git(repo, ['diff', '--name-only', '-z', '--no-renames', d.ref, sha]);
    if (!ok(diff)) return null;
    const differ = new Set(diff.stdout.split('\0'));
    return mine.some((p) => differ.has(p)) ? null : `every changed path matches ${d.short}`;
  };
  const parseWorktrees = (text) => String(text).split('\n\n').filter((b) => b.trim()).map((b, i) => {
    const f = (k) => (b.match(new RegExp(`^${k}(?: (.*))?$`, 'm')) || null);
    const dir = f('worktree')?.[1];
    const br = f('branch')?.[1];
    return { dir, main: i === 0, head: f('HEAD')?.[1] || null, branch: br ? br.replace(/^refs\/heads\//, '') : null, detached: Boolean(f('detached')), bare: Boolean(f('bare')), locked: Boolean(f('locked')), prunable: Boolean(f('prunable')) };
  }).filter((w) => w.dir);
  const sqlSet = async (sql, col) => { const r = await q(sql); return r ? new Set(r.map((x) => x[col]).filter(Boolean)) : null; };
  let usersRows = null, branchNames = null, poolSet, settings = HYGIENE;

  const readUsers = async () => {
    const users = await q('SELECT w.path AS p, k.session_id AS sid FROM worktrees w JOIN workspaces k ON k.worktree_id = w.id WHERE k.archived_at IS NULL');
    return users ? users.filter((r) => r.p) : null;
  };
  const readApp = async () => {
    usersRows = await readUsers();
    const names = await q('SELECT branch FROM workspaces WHERE archived_at IS NULL');
    branchNames = names ? new Set(names.map((r) => r.branch).filter(Boolean)) : null;
    const pool = await q('SELECT path FROM reusable_worktree_pool');
    poolSet = pool ? new Set(pool.flatMap((r) => [r.path, canon(r.path)])) : null;
  };
  const remember = (repo, kind, found) => {
    for (const [name, prs] of found) branchPrCache.set(kind === 'branches' ? `${repo}\0${name}` : `${repo}\0${kind}\0${name}`, prs);
    try {
      const all = readCache(), at = Date.now();
      all[repo] = { ...(all[repo] || {}), [kind]: { ...(all[repo]?.[kind] || {}), ...Object.fromEntries([...found].map(([name, prs]) => [name, { at, prs, ...(kind === 'commits' && prs === null ? { alone: true } : {}) }])) } };
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify(all));
    } catch { /* a courtesy */ }
  };
  // The remotes with an address, and whether one has none, or null unless every address is on github.com. In a partial clone, git
  // saves settings for whatever it fetches from, and lists that as a remote with no address.
  const githubRemotes = (repo) => {
    const r = git(repo, ['remote', '-v']);
    const all = ok(r) ? r.stdout.split('\n').filter(Boolean).map((l) => l.split('\t')).map(([name, u = '']) => ({ name, pushes: / \(push\)/.test(u), url: u.replace(/ \((?:fetch|push)\)(?: \[[^\]]*\])?$/, '').trim() })) : [], addressed = all.filter((x) => x.url);
    return addressed.length && addressed.every((x) => /^(?:https:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[:/]/i.test(x.url)) ? { addressed, unaddressed: addressed.length < all.length } : null;
  };
  // What `gh pr list --head <branch> --state all` says, for many branches in one request: Map name -> prs. Null unless GitHub gave a
  // whole answer for every one. Undefined unless every remote is on github.com: `gh api` asks that host, about the remote gh prefers.
  const lookUpAll = (repo, names) => {
    if (!githubRemotes(repo)) return undefined;
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${names.map((n, i) => `b${i}: pullRequests(headRefName: ${JSON.stringify(n)}, first: 100, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number state headRefName headRefOid } }`).join(' ')} } }`;
    const r = runGh(['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-f', `query=${query}`], { cwd: repo, timeout: 60000 });
    try {
      const j = r.status === 0 ? JSON.parse(r.stdout) : null, found = new Map();
      if (!j?.data?.repository || j.errors) return null;
      for (const [i, n] of names.entries()) {
        const nodes = j.data.repository[`b${i}`]?.nodes;
        if (!Array.isArray(nodes) || nodes.some((p) => !p || p.headRefName !== n || !p.state || !p.headRefOid)) return null;
        found.set(n, nodes.map((p) => ({ number: p.number, state: p.state, headRefName: p.headRefName, headRefOid: p.headRefOid })));
      }
      return found;
    } catch { return null; }
  };

  // Association proves the commit is on GitHub; search also finds closed PRs and open PRs from forks.
  // A full connection or a partial answer proves nothing, so that commit gets null, which keeps its checkout. So does a commit GitHub
  // doesn't have in a clone with a remote with no address: its remote branches may come from a folder on some Mac.
  const identities = new Map(), remoteIdentities = new Map();
  let evidenceDeadline = Infinity;
  const evidenceTime = () => Math.min(60000, evidenceDeadline - Date.now());
  const evidence = (repo, args, t) => {
    const timeout = evidenceTime();
    if (timeout <= 0 || branchGhCalls >= Math.min(share, t.branchGhLookups)) return null;
    branchGhCalls++;
    return runGh(args, { cwd: repo, timeout });
  };
  const remoteIdentity = (repo, slug, t) => {
    const key = `${repo}\0${slug}`;
    if (remoteIdentities.has(key)) return remoteIdentities.get(key);
    const timeout = evidenceTime();
    if (timeout <= 0 || ghCalls >= t.ghLookups) return null;
    ghCalls++;
    const r = runGh(['api', `repos/${slug}`], { cwd: repo, timeout });
    let identity = null;
    try {
      const j = r?.status === 0 ? JSON.parse(r.stdout) : null;
      if (/^[\w.-]+\/[\w.-]+$/.test(j?.full_name) && typeof j?.node_id === 'string' && j.node_id) identity = { owner: j.full_name, id: j.node_id };
    } catch { /* unknown: keep the checkout */ }
    remoteIdentities.set(key, identity);
    return identity;
  };
  const lookUpCommits = (repo, names, t) => {
    const remotes = githubRemotes(repo);
    const unknown = () => new Map(names.map((sha) => [sha, null]));
    if (!remotes || identities.get(repo) === null) return unknown();
    if (!identities.has(repo)) {
      // REST follows rename/transfer redirects; searches must use the current name, even
      // when a different remote's push URL already has it.
      const current = remoteIdentity(repo, '{owner}/{repo}', t);
      if (!current) { identities.set(repo, null); return unknown(); }
      const slug = (x) => x.url.replace(/^.*github\.com[:/]/i, '').replace(/\.git$/, '');
      let from = remotes.addressed.find((x) => !x.pushes && slug(x).toLowerCase() === current.owner.toLowerCase());
      for (const remote of remotes.addressed.filter((x) => !x.pushes)) {
        if (from) break;
        const resolved = remoteIdentity(repo, slug(remote), t);
        if (resolved?.id === current.id && resolved.owner === current.owner) from = remote;
      }
      if (!from) { identities.set(repo, null); return unknown(); }
      identities.set(repo, { ...current, from });
    }
    const identity = identities.get(repo);
    const fields = 'number state headRefName headRefOid repository { nameWithOwner }';
    const connection = `nodes { ${fields} } pageInfo { hasNextPage }`;
    const query = `query($owner: String!, $name: String!${names.map((_, i) => `, $q${i}: String!`).join('')}) {
      repository(owner: $owner, name: $name) { id nameWithOwner ${names.map((sha, i) => `c${i}: object(oid: ${JSON.stringify(sha)}) { ... on Commit { oid associatedPullRequests(first: 100) { ${connection} } } }`).join(' ')} }
      ${names.map((_, i) => `s${i}: search(query: $q${i}, type: ISSUE, first: 100) { nodes { ... on PullRequest { ${fields} } } pageInfo { hasNextPage } }`).join(' ')}
    }`;
    const r = evidence(repo, ['api', 'graphql', '-F', `owner=${identity.owner.split('/')[0]}`, '-F', `name=${identity.owner.split('/')[1]}`, ...names.flatMap((sha, i) => ['-F', `q${i}=repo:${identity.owner} is:pr ${sha}`]), '-f', `query=${query}`], t);
    try {
      const j = r?.status === 0 ? JSON.parse(r.stdout) : null, found = new Map();
      if (!j?.data?.repository || j.errors) return null;
      const owner = j?.data?.repository?.nameWithOwner;
      if (owner !== identity.owner || j.data.repository.id !== identity.id) return unknown();
      const complete = (c) => Array.isArray(c?.nodes) && c.pageInfo?.hasNextPage === false;
      for (const [i, sha] of names.entries()) {
        const commit = j.data.repository[`c${i}`], search = j.data[`s${i}`];
        found.set(sha, null);
        if (!Object.hasOwn(j.data.repository, `c${i}`) || !complete(search) || (commit && (commit.oid !== sha || !complete(commit.associatedPullRequests)))) continue;
        if (search.nodes.some((p) => p?.repository?.nameWithOwner !== owner)) continue;
        const prs = [...(commit?.associatedPullRequests.nodes || []), ...search.nodes];
        if (prs.some((p) => p?.repository?.nameWithOwner !== owner || !Number.isInteger(p?.number) || !['OPEN', 'CLOSED', 'MERGED'].includes(p.state) || !/^[a-f0-9]{40}$/.test(p.headRefOid))) continue;
        if (commit || prs.some((p) => p.state === 'OPEN')) found.set(sha, prs.map((p) => ({ number: p.number, state: p.state, headRefName: p.headRefName, headRefOid: p.headRefOid, commitOid: sha })));
        else if (!prs.length && !remotes.unaddressed) found.set(sha, []);
      }
      const heads = [...new Set([...found].flatMap(([sha, prs]) => (prs || []).filter((p) => p.state !== 'OPEN' && p.headRefOid !== sha && !isAncestor(repo, sha, p.headRefOid)).map((p) => `refs/pull/${p.number}/head`)))];
      if (heads.length && evidenceTime() > 0) git(repo, ['fetch', '--no-tags', identity.from.name, ...heads], { timeout: evidenceTime() }); // by name: its address may hold a token, and a slow command is logged
      return found;
    } catch { return null; }
  };

  const lookUp = (repo, kind, name, by, t) => {
    const key = kind === 'branches' ? `${repo}\0${name}` : `${repo}\0${kind}\0${name}`;
    if (branchPrCache.has(key)) return branchPrCache.get(key);
    const c = readCache()[repo]?.[kind]?.[name];
    if (c && Date.now() - c.at < t.prCacheMs) { branchPrCache.set(key, c.prs); return c.prs; }
    if (branchGhCalls >= Math.min(share, t.branchGhLookups)) return null;
    if (kind === 'commits') {
      const list = aheadCommits.get(repo) || [], at = list.indexOf(name);
      const fresh = (n) => { const c = readCache()[repo]?.commits?.[n]; return branchPrCache.has(`${repo}\0commits\0${n}`) || (c && Date.now() - c.at < t.prCacheMs); };
      // Unknown commits retry alone after the cache expires, so a spent isolation budget
      // cannot put the same poisoned batch together on every pass.
      const names = at < 0 || c?.alone ? [name] : [name, ...new Set(list.slice(at + 1).filter((n) => n !== name && !fresh(n) && !readCache()[repo]?.commits?.[n]?.alone))].slice(0, COMMITS_AT_ONCE);
      const answers = new Map(names.map((sha) => [sha, null])), batches = [names];
      while (batches.length && evidenceTime() > 0 && branchGhCalls < Math.min(share, t.branchGhLookups)) {
        const batch = batches.shift();
        const found = lookUpCommits(repo, batch, t);
        if (found) { for (const [sha, prs] of found) answers.set(sha, prs); }
        else if (batch.length > 1) {
          const middle = Math.ceil(batch.length / 2);
          batches.push(batch.slice(0, middle), batch.slice(middle));
        }
      }
      remember(repo, kind, answers);
      return answers.get(name);
    }
    branchGhCalls++;
    if (kind === 'branches' && !oneByOne.has(repo)) {
      const list = ahead.get(repo) || [], at = list.indexOf(name);
      const fresh = (n) => { const x = readCache()[repo]?.branches?.[n]; return branchPrCache.has(`${repo}\0${n}`) || (x && Date.now() - x.at < t.prCacheMs); };
      const names = at < 0 ? [name] : [name, ...new Set(list.slice(at + 1).filter((n) => n !== name && !fresh(n)))].slice(0, LOOKUPS_AT_ONCE);
      if (names.length > 1) {
        const found = lookUpAll(repo, names);
        if (found) {
          remember(repo, 'branches', found);
          return found.get(name);
        }
        if (found === null) oneByOne.add(repo); // GitHub didn't answer for them together, so each is asked about by itself for the rest of the pass
      }
    }
    const r = runGh(['pr', 'list', by, name, '--state', 'all', '--limit', '100', '--json', 'number,state,headRefName,headRefOid'], { cwd: repo, timeout: 30000 });
    let prs = null;
    try { const j = r.status === 0 ? JSON.parse(r.stdout) : null; if (Array.isArray(j)) prs = j.map((p) => ({ number: p.number, state: p.state, headRefName: p.headRefName, headRefOid: p.headRefOid })); } catch { /* unknown */ }
    remember(repo, kind, new Map([[name, prs]]));
    return prs;
  };
  const branchPrs = (repo, branch, t = HYGIENE) => lookUp(repo, 'branches', branch, '--head', t);
  // Commit lookups include a search, because association alone leaves out open PRs from forks.
  const commitPrs = (repo, sha, t = HYGIENE) => lookUp(repo, 'commits', sha, '--search', t);
  // What a branch's PRs say. A list at its limit can miss an open one, also when it shows an ended one, so unless it shows an open
  // PR the branch is looked up on its own. No answer leaves it unsure.
  const ownPr = (repo, branch, sha, list) => {
    const say = (l) => prFacts(l, branch, sha, (a, b) => isAncestor(repo, a, b));
    const pr = say(list);
    if (!branch || !Array.isArray(list) || list.length < prListLimit || pr.open) return pr;
    const extra = branchPrs(repo, branch, settings);
    return extra ? say([...list, ...extra]) : { ...pr, known: false, unsure: true };
  };
  // The same for a detached checkout, by its commit. It may go with no PR at all, so a list that couldn't be read leaves it unsure too.
  const detachedPr = (repo, sha, list) => {
    const say = (l) => prFacts(l, null, sha, (a, b) => isAncestor(repo, a, b));
    const pr = say(list);
    if (pr.open) return pr;
    const extra = commitPrs(repo, sha, settings);
    return extra ? say([...(list || []), ...extra]) : { ...pr, known: false, unsure: true };
  };

  const api = {
    evidenceUntil: (deadline) => { evidenceDeadline = deadline; },
    // Primary clones: ~/code/*, ~/.copilot/repos/*, the desk and the CIT workspace with a .git folder, one per repository.
    repos: () => {
      const cands = [path.join(home, 'personal-desk'), path.join(home, 'CIT-workspace')];
      for (const dir of [path.join(home, 'code'), path.join(copilotHome, 'repos')]) {
        try { for (const n of fs.readdirSync(dir).sort()) cands.push(path.join(dir, n)); } catch { /* none */ }
      }
      const seen = new Set(), out = [];
      for (const c of cands) {
        try { if (!fs.statSync(path.join(c, '.git')).isDirectory()) continue; } catch { continue; }
        const common = gitCommon(c); if (!common || seen.has(common)) continue;
        seen.add(common); out.push(c);
      }
      return out;
    },
    fetch,
    places: () => { try { return JSON.parse(fs.readFileSync(placesFile, 'utf8')); } catch { return {}; } },
    savePlaces: (places) => { try { fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(placesFile, JSON.stringify(places)); } catch { /* the next pass starts at the top */ } },
    // One `gh pr list` per repository, run in it so gh picks the repository's host and account; cached in the state folder.
    // null when gh did not answer: then only git's own proofs count.
    prs: (repo, t = HYGIENE) => {
      if (prCache.has(repo)) return prCache.get(repo);
      const c = readCache()[repo];
      if (c && Date.now() - c.at < t.prCacheMs) { prCache.set(repo, c.prs); return c.prs; }
      if (ghCalls >= t.ghLookups) return null;
      ghCalls++;
      const r = runGh(['pr', 'list', '--state', 'all', '--limit', String(prListLimit), '--json', 'number,state,headRefName,headRefOid'], { cwd: repo, timeout: 60000 });
      let prs = null;
      try { const j = r.status === 0 ? JSON.parse(r.stdout) : null; if (Array.isArray(j)) prs = j.map((p) => ({ number: p.number, state: p.state, headRefName: p.headRefName, headRefOid: p.headRefOid })); } catch { /* unknown */ }
      prCache.set(repo, prs);
      try { const all = readCache(); all[repo] = { ...(all[repo] || {}), at: Date.now(), prs }; fs.mkdirSync(state, { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(all)); } catch { /* a courtesy */ }
      return prs;
    },
    branchPrs,
    ownPr,
    lookAhead: (repo, names) => { ahead.set(repo, names); }, // the branches that may be looked up next, in that order
    lookAheadCommits: (repo, names) => { aheadCommits.set(repo, names); },
    branchLookupsLeft: (t = HYGIENE) => Math.max(0, Math.min(share, t.branchGhLookups) - branchGhCalls),
    shareLookups: (t = HYGIENE) => { share = branchGhCalls + Math.ceil(Math.max(0, t.branchGhLookups - branchGhCalls) / 2); },
    worktrees: (repo) => { const r = git(repo, ['worktree', 'list', '--porcelain']); return ok(r) && !hung.has(repo) ? parseWorktrees(r.stdout).filter((w) => w.main || fs.existsSync(w.dir)) : null; },
    pool: () => poolSet,
    inPool: (pool, dir) => pool.has(dir) || pool.has(canon(dir)),
    appUsers: () => usersRows,
    readUsers,
    usersOf: (rows, dir) => { const rd = canon(dir); return rows.filter((r) => r.p === dir || canon(r.p) === rd || r.p.startsWith(`${dir}/`)).map((r) => r.sid || 'unknown'); },
    appBranches: () => branchNames,
    protectedBy: (d) => protectedDirect(d),
    open,
    quiet: (d, ms) => quietSince(d, ms),
    // The tip a worktree or branch holds, and what proves it saved and finished.
    tip: (repo, { dir, sha, branch, detached, prs }) => {
      const where = dir || repo;
      const isDirty = dir ? dirty(dir) : false;
      if (!sha) return { hung: true };
      const un = git(where, ['rev-list', '-n', '1', sha, '--not', '--remotes']);
      const facts = { hung: hung.has(where) || !ok(un), dirty: isDirty, unpushed: Boolean(un.stdout.trim()), detached: Boolean(detached), landedBy: null, pr: null };
      if (facts.hung || facts.dirty) return facts;
      facts.landedBy = landed(repo, sha);
      const list = typeof prs === 'function' ? prs() : prs;
      facts.pr = ownPr(repo, branch, sha, list);
      // Git's default-branch ancestry proof needs no GitHub lookup.
      if (detached && !branch && !facts.landedBy?.startsWith('in ')) facts.pr = detachedPr(repo, sha, list);
      facts.hung = hung.has(where) || hung.has(repo);
      return facts;
    },
    // A fresh list of every process's working directory: a match at or under dir keeps it. An unreadable list keeps it too.
    cwdHeld: (dir) => {
      const r = sh('/usr/sbin/lsof', ['-nP', '-w', '-d', 'cwd', '-Fn'], { timeout: 60000 });
      if (r.error || r.status === null || !r.stdout) return true;
      const roots = [dir, canon(dir)];
      return r.stdout.split('\n').some((l) => l.startsWith('n/') && roots.some((x) => l.slice(1) === x || l.slice(1).startsWith(`${x}/`)));
    },
    size,
    remove,
    defaultBranch,
    merged: (repo, ref) => { const r = git(repo, ['for-each-ref', `--merged=${ref}`, '--format=%(refname:short)', 'refs/heads']); return ok(r) ? new Set(r.stdout.split('\n').filter(Boolean)) : null; },
    // Local branches with their tip and when they last moved (the reflog's mtime, else the tip's commit time).
    branches: (repo) => {
      const r = git(repo, ['for-each-ref', '--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)', 'refs/heads']);
      if (!ok(r)) return null;
      const c = gitCommon(repo);
      return r.stdout.split('\n').filter(Boolean).map((l) => {
        const [name, sha, ct] = l.split('\t');
        let movedAt = Number(ct) * 1000 || Date.now();
        try { movedAt = fs.statSync(path.join(c, 'logs', 'refs', 'heads', name)).mtimeMs; } catch { /* no reflog */ }
        return { name, sha, movedAt };
      });
    },
    isAncestor,
    // Compare-and-delete: only if the branch still points at the proven SHA.
    deleteBranch: (repo, name, sha) => ok(git(repo, ['update-ref', '-d', `refs/heads/${name}`, sha])),
    archive: archiveSession,
    log: (r) => removalLog(r),
    // The app's sessions with a checkout, unarchived, with what each rule needs. null when the database cannot be read.
    readUses: async () => { reopen?.(); await readApp(); },
    sessions: async (t = HYGIENE, now = Date.now(), { deferHistory = false } = {}) => {
      settings = t;
      const rows = await q(`SELECT s.id AS id, s.is_running AS running, s.execution_location AS loc, s.updated_at AS updated, k.workspace_type AS wtype, k.branch AS branch, k.created_pr_state AS pr, w.path AS dir
        FROM workspaces k JOIN sessions s ON s.id = k.session_id LEFT JOIN worktrees w ON w.id = k.worktree_id WHERE k.archived_at IS NULL AND s.archived_at IS NULL`);
      await readApp();
      if (!rows) return null;
      const autos = await sqlSet('SELECT session_id AS id FROM session_automations UNION SELECT owner_session_id FROM session_automations', 'id');
      // A session coordinates others while a session it created or parents is unarchived.
      const coord = await sqlSet(`SELECT k.creator_session_id AS id FROM workspaces k WHERE k.archived_at IS NULL
        UNION SELECT l.creator_session_id FROM workspace_parent_links l JOIN workspaces k ON k.id = l.child_workspace_id WHERE k.archived_at IS NULL
        UNION SELECT c.coordinating_creator_session_id FROM chat_parent_links c JOIN sessions s ON s.id = c.session_id WHERE s.archived_at IS NULL
        UNION SELECT c.parent_session_id FROM chat_parent_links c JOIN sessions s ON s.id = c.session_id WHERE s.archived_at IS NULL`, 'id');
      const drain = drains();
      const out = [];
      for (const r of rows) {
        const sdir = path.join(copilotHome, 'session-state', r.id);
        const updated = Date.parse(r.updated) || 0;
        const local = !r.loc || r.loc === 'local';
        const s = {
          id: r.id, remote: !local, running: Boolean(r.running), automation: autos ? autos.has(r.id) : null, coordinates: coord ? coord.has(r.id) : null, drain: drain.has(r.id),
          dir: r.dir || null, exists: Boolean(r.dir && fs.existsSync(r.dir)), appPr: String(r.pr || '').toLowerCase() || null,
        };
        s.idleAt = updated;
        // Keep the inventory sortable without reading every history before the first decision.
        if (!s.remote && !s.running && s.automation === false && s.coordinates === false && !s.drain && s.dir && s.exists && s.appPr !== 'open' && now - updated >= t.sessionIdleMs) {
          s.idleAt = 0;
          s.readHistory = async (deadline) => {
            try {
              const h = await readWaitEvidence(sdir, deadline, now - t.sessionIdleMs);
              Object.assign(s, h.open, { idleAt: Math.max(h.mtime ?? 0, updated), background: h.background, promise: h.promise, historyCurrent: h.current });
            } catch { s.idleAt = 0; }
          };
          if (!deferHistory) await s.readHistory();
        }
        s.tips = () => sessionTips(r);
        out.push(s);
      }
      return out;
    },
  };
  return api;

  // What a session's checkout holds: the HEAD of its worktree, and its branch's tip when that differs. A branch session (in
  // the primary clone) is judged by its branch, and by the primary's state only while the primary has it checked out.
  function sessionTips(r) {
    const repo = gitCommon(r.dir) ? r.dir : null;
    if (!repo) return [];
    const top = git(repo, ['rev-parse', '--show-toplevel']).stdout.trim() || repo;
    const head = git(top, ['rev-parse', 'HEAD']).stdout.trim();
    const cur = git(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim() || null;
    const main = git(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();
    const primary = main ? path.dirname(main) : top;
    const prs = () => (fs.existsSync(path.join(primary, '.git')) ? api.prs(primary, settings) : null);
    api.fetch(primary);
    const tips = [];
    if (r.wtype !== 'branch' || cur === r.branch) tips.push(api.tip(primary, { dir: top, sha: head, branch: cur, detached: !cur, prs }));
    if (r.branch && r.branch !== cur) {
      const b = git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${r.branch}`]).stdout.trim();
      if (b) tips.push(api.tip(primary, { sha: b, branch: r.branch, prs }));
      else if (r.wtype === 'branch') {
        // Its branch is gone locally: nothing local to lose, so a merged or closed PR for it is the proof.
        const list = prs();
        const f = ownPr(primary, r.branch, null, list);
        const ended = !f.open && Array.isArray(list) ? [...list, ...(branchPrCache.get(`${primary}\0${r.branch}`) || [])].find((p) => p.headRefName === r.branch && p.state !== 'OPEN') : null;
        tips.push({ hung: false, dirty: false, unpushed: false, detached: false, landedBy: null, pr: { ...f, done: ended ? `PR #${ended.number} ${ended.state.toLowerCase()} and the branch is gone` : null } });
      }
    }
    return tips;
  }
}
