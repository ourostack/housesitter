// Worktrees of one repository hold the same files many times over. This picks idle linked worktrees and has
// share_files.py make their files share disk blocks with the same files in other worktrees (#1540). Off unless
// `disk_prune.share_worktree_files` is true. safe_swap.py explains why no edit can be lost.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SHARE = {
  quiet: 3 * 86400000, // a worktree is idle once nothing in it, Git included, changed for this long
  min: 16384, // smaller files aren't worth the work
  refs: 8, // each file is compared with the same path in this many other worktrees, the most recently used first
  budget: 5 * 60000,
};
const HELPER = fileURLToPath(new URL('./share_files.py', import.meta.url));
const PYTHON = '/usr/bin/python3'; // comes with Apple's command line tools, like git
const gib = (b) => `${(b / 2 ** 30).toFixed(1)} GiB`;
const lines = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };

// Every checkout of the repository whose common git folder this is, from the files Git keeps: [{ dir, linked }].
export function checkouts(common) {
  const out = path.basename(common) === '.git' ? [{ dir: path.dirname(common), linked: false }] : [];
  let names = [];
  try { names = fs.readdirSync(path.join(common, 'worktrees')); } catch { /* it has none */ }
  for (const n of names) {
    const f = lines(path.join(common, 'worktrees', n, 'gitdir'));
    // Only if the checkout points back here: another clone may have been made where a moved worktree was.
    const back = f && lines(f).match(/^gitdir:\s*(.+)$/)?.[1];
    try { if (!back || fs.realpathSync(path.resolve(path.dirname(f), back)) !== fs.realpathSync(path.join(common, 'worktrees', n))) continue; } catch { continue; }
    try { out.push({ dir: fs.realpathSync(path.dirname(f)), linked: true, locked: fs.existsSync(path.join(common, 'worktrees', n, 'locked')) }); } catch { /* gone */ }
  }
  return out;
}

// One run of the helper. It finishes the batch it's in when it's told to stop, so it's only ever sent SIGTERM.
// Nice, but not in the background class like the rest: that would stretch the moment a file can't be opened for writing.
export function helper(job, timeout, script = HELPER) {
  return new Promise((resolve) => {
    let out = '', err = '';
    const child = spawn('/usr/bin/nice', ['-n', '5', PYTHON, '-I', '-B', script], { stdio: ['pipe', 'pipe', 'pipe'], timeout, killSignal: 'SIGTERM', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8' } });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    child.stdin.on('error', () => { /* it ended first; its exit says why */ });
    child.on('error', (e) => resolve({ error: e.message }));
    child.on('close', () => { try { resolve(JSON.parse(out)); } catch { resolve({ error: err.trim().split('\n').at(-1) || 'it said nothing' }); } });
    child.stdin.end(JSON.stringify(job));
  });
}

// Why a dry run's count is only part of the answer; empty when it isn't. A worktree in use is part of the answer.
export const previewStopped = (r) => r.error || (r.outOfTime ? `time ran out with ${r.outOfTime} worktrees not fully checked` : '');

// `ctx`: { on, dry, state, until, previous, advance, commonDirs(), activity(dir), held(dir), clock }.
// Null when it's off and has nothing to finish.
export async function shareWorktreeFiles({ on, dry, state, until, previous = {}, advance, commonDirs, activity, held, clock = Date.now, t = SHARE, platform = process.platform, run = helper }) {
  if (platform !== 'darwin') return null;
  const stage = path.join(state, 'share-files'), end = Math.min(until, clock() + t.budget);
  const go = (job) => run({ stage, until: end / 1000, quiet: t.quiet / 1000, min: t.min, dry, ...job }, Math.max(1000, end - clock() + 60000));
  const res = { worktrees: 0, files: 0, sharedUpTo: 0, waiting: 0, outOfTime: 0, busy: {}, left: {}, kept: [], recovered: 0 };
  const add = (r) => {
    if (r.error) res.error = r.error;
    res.recovered += r.recovered || 0;
    res.files += r.shared || 0;
    res.sharedUpTo += r.bytes || 0;
    res.kept.push(...(r.kept || []));
    for (const [why, n] of Object.entries(r.left || {})) { const k = why.replace(/^(failed): .*/, '$1'); res.left[k] = (res.left[k] || 0) + n; }
    if (r.busy) res.busy[r.busy] = (res.busy[r.busy] || 0) + 1;
  };
  // A run that was cut short is finished even when this has been turned off since.
  if (!dry && fs.existsSync(path.join(stage, 'journal.json'))) add(await go({}));
  else if (!on) return null;
  if (on && !res.error) {
    const seen = {}, todo = [];
    for (const common of new Set(commonDirs())) {
      const all = checkouts(common).map((c) => ({ ...c, at: activity(c.dir) })).sort((a, b) => b.at - a.at);
      for (const c of all) {
        const was = previous[c.dir];
        if (was) seen[c.dir] = was;
        if (!c.linked || c.locked || all.length < 2 || !c.at || clock() - c.at < t.quiet || held(c.dir)) continue;
        if (was?.done && was.at > c.at) continue;
        todo.push({ dir: c.dir, at: was?.at || 0, refresh: Boolean(was?.refresh), refs: all.filter((o) => o.dir !== c.dir).slice(0, t.refs).map((o) => o.dir) });
      }
    }
    todo.sort((a, b) => a.at - b.at); // the one tried longest ago first, so a busy one can't hold up the rest
    for (const w of todo) {
      if (clock() >= end || res.error) { res.waiting += 1; if (!res.error) res.outOfTime += 1; continue; }
      const r = await go({ dir: w.dir, refs: w.refs, refresh: w.refresh });
      add(r);
      if (r.shared) res.worktrees += 1;
      if (!r.done) res.waiting += 1;
      if (r.late) res.outOfTime += 1;
      if (!dry) { seen[w.dir] = { at: clock(), done: Boolean(r.done), ...(!r.done && (r.shared || w.refresh) ? { refresh: true } : {}) }; advance({ ...seen }); }
    }
  }
  const stopped = dry && previewStopped(res);
  // Up to: a file may have shared its blocks with another copy already, and only the disk's free space shows that.
  res.message = [
    stopped && `the preview is incomplete, it stopped early: ${stopped}`,
    `${dry ? (stopped ? 'before that it counted' : 'would share') : 'shared'} ${res.files} identical files in ${res.worktrees} idle worktrees (up to ${gib(res.sharedUpTo)})`,
    res.waiting && `${res.waiting} wait for a later pass`,
    res.recovered && `finished ${res.recovered} files an interrupted run left`,
    res.kept.length && `kept ${res.kept.length} files another program had deleted or replaced: ${res.kept.join(', ')}`,
    !dry && res.error && `stopped: ${res.error}`,
  ].filter(Boolean).join('; ');
  return res;
}
