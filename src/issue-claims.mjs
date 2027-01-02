// Which issues and pull requests a Dev Box is working on. Such a machine has no desk and no Tailscale, so neither Desk's session
// records nor a KVM knows of it. It claims its work with `gh ouro-pr claim`, which keeps a claim as a commit on
// `refs/ouro-claims/<number>` in the repository of that issue. Read with Git, because GitHub's API allowance is shared and small.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { readJson } from './recovery.mjs';

const LOOK_MS = 2 * 60000; // less than the five minutes after which a KVM calls a machine quiet
const LAPSED_MS = 2 * 3600000; // a claim's own limit: without a renewal others may take the issue after this
const TRY_MS = 10000;
const BOX = 'a Dev Box'; // its claim withholds which one
const run = promisify(execFile);

/** When a Dev Box made the claim that stands, or null when none has it. `log` is the claims of one issue, newest first. */
export function boxSince(log) {
  const withdrawn = new Set();
  for (const line of log.split('\n').filter(Boolean)) {
    const [, sha, at, said] = /^(\S+) (\d+) (.*)$/.exec(line) ?? [];
    const [, kind, which] = /^ouro-claim (says|withdraws) ([0-9a-f]+)/.exec(said ?? '') ?? [];
    if (kind === 'withdraws') withdrawn.add(which);
    if (kind || withdrawn.has(sha)) continue; // new notes on a claim don't renew it
    return /^(?:Claimed|Claim renewed|Taken over) by devbox-(?!.*: being handed to a worker)/.test(said ?? '') ? at * 1000 : null;
  }
  return null;
}

async function look(repo, refs, store, known, now, base) {
  const git = async (...args) => (await run('git', args, {
    encoding: 'utf8', timeout: TRY_MS, killSignal: 'SIGKILL', maxBuffer: 1 << 24, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })).stdout;
  const url = `${base}${repo}`, number = (ref) => ref.split('#')[1];
  const tips = new Map((await git('ls-remote', url, ...refs.map((r) => `refs/ouro-claims/${number(r)}`))).split('\n').filter(Boolean).map((l) => l.split('\t').reverse()));
  const tipOf = (ref) => tips.get(`refs/ouro-claims/${number(ref)}`) ?? null;
  const fresh = refs.filter((r) => tipOf(r) && tipOf(r) !== known[r]?.tip);
  if (fresh.length) await git('--git-dir', store, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', url, ...new Set(fresh.map(tipOf)));
  const seen = {};
  for (const ref of refs) {
    const tip = tipOf(ref);
    seen[ref] = { looked: now, tip, since: !tip ? null : fresh.includes(ref) ? boxSince(await git('--git-dir', store, 'log', '--format=%H %ct %s', tip)) : known[ref].since };
  }
  return seen;
}

/** The ones of `refs`, each `<owner>/<repository>#<number>`, that a Dev Box has now, in the shape of `cardSessions`. `at` is when
 *  its claim was last read and stood. A repository that can't be asked keeps its last answer, which gets older and then lapses. */
export async function boxesOn(refs, file, { now = Date.now(), base = 'https://github.com/' } = {}) {
  const wanted = [...new Set(refs)], before = readJson(file) ?? {};
  const known = Object.fromEntries(wanted.filter((r) => before[r]).map((r) => [r, before[r]])), due = new Map();
  for (const r of wanted.filter((r) => !known[r] || now - known[r].looked >= LOOK_MS)) due.set(r.split('#')[0], [...due.get(r.split('#')[0]) ?? [], r]);
  if (due.size) {
    const store = file.replace(/(\.json)?$/, '.git');
    await run('git', ['init', '-q', '--bare', store], { timeout: TRY_MS, killSignal: 'SIGKILL' }); // each time: one cut off half-way is mended
    await Promise.all([...due].map(async ([repo, some]) => {
      try { Object.assign(known, await look(repo, some, store, known, now, base)); }
      catch (e) { console.error(`Could not ask ${repo} who has its issues: ${String(e.stderr || e.message).trim().split('\n')[0]}`); }
    }));
    fs.writeFileSync(file, JSON.stringify(known), { mode: 0o600 });
  }
  return new Map(Object.entries(known).filter(([, k]) => k.since && now - k.since < LAPSED_MS).map(([ref, k]) => [ref, [{ host: BOX, at: k.looked }]]));
}
