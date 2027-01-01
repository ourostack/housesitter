import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const release = process.env.PROBE_RELEASE;
const output = process.env.PROBE_EVIDENCE;
const { hygiene, HYGIENE, realHygieneDeps } = await import(pathToFileURL(path.join(release, 'src', 'worktree-hygiene.mjs')));
fs.mkdirSync(output, { recursive: true });
const observations = [];
let sequence = 0;
const env = { ...process.env, GIT_AUTHOR_NAME: 'Fictional evaluator', GIT_AUTHOR_EMAIL: 'evaluator@example.invalid', GIT_COMMITTER_NAME: 'Fictional evaluator', GIT_COMMITTER_EMAIL: 'evaluator@example.invalid' };
function git(cwd, args) {
  return spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], { cwd, encoding: 'utf8', env, timeout: 10000 });
}
function checked(cwd, ...args) {
  const result = git(cwd, args);
  if (result.status !== 0) throw new Error(`Fixture git failed: ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}
function fixture(name, count = 2) {
  const root = path.join(output, `f${sequence++}`);
  const repo = path.join(root, 'code', 'fixture');
  const origin = path.join(root, 'origin.git');
  fs.mkdirSync(repo, { recursive: true });
  checked(root, 'init', '-q', '--bare', '-b', 'main', origin);
  checked(root, 'clone', '-q', origin, repo);
  fs.writeFileSync(path.join(repo, 'fiction.txt'), 'Base fictional work\n');
  checked(repo, 'add', '.');
  checked(repo, 'commit', '-qm', 'Fictional base');
  checked(repo, 'push', '-q', 'origin', 'main');
  checked(repo, 'remote', 'set-head', 'origin', 'main');
  checked(repo, 'checkout', '-qb', 'fictional-review');
  const commits = [];
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(path.join(repo, 'fiction.txt'), `Fictional revision ${i}\n`);
    checked(repo, 'commit', '-qam', `Fictional revision ${i}`);
    commits.push(checked(repo, 'rev-parse', 'HEAD'));
  }
  checked(repo, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
  checked(repo, 'checkout', '-q', 'main');
  checked(repo, 'branch', '-D', 'fictional-review');
  return { root, repo, origin, commits };
}
function answer(args, f, scenario) {
  const renamed = scenario.startsWith('renamed');
  const owner = renamed ? 'fiction/new-name' : 'fiction/repository';
  if (args[0] === 'pr') return { status: 0, stdout: '[]' };
  if (args[1] !== 'graphql') {
    return { status: scenario === 'identity-unavailable' ? 1 : 0, stdout: JSON.stringify({ full_name: owner, node_id: 'R_fictional' }) };
  }
  const query = args.find(a => a.startsWith('query=')) || '';
  const objects = [...query.matchAll(/c(\d+): object\(oid: "([a-f0-9]{40})"\)/g)];
  if (scenario === 'poison' && objects.some(([, , sha]) => sha === f.commits[4])) return { status: 1, stdout: '' };
  if (scenario === 'unavailable') return { status: 1, stdout: '' };
  const repository = { id: 'R_fictional', nameWithOwner: owner };
  const data = { repository };
  const connection = nodes => ({ nodes, pageInfo: { hasNextPage: false } });
  for (const [, i, sha] of objects) {
    const pr = { number: 7, state: scenario.endsWith('open') ? 'OPEN' : scenario === 'closed' ? 'CLOSED' : 'MERGED', headRefName: 'fictional-review', headRefOid: f.commits.at(-1), repository: { nameWithOwner: scenario === 'unrelated' ? 'stranger/repository' : owner } };
    const fork = { ...pr, number: 8, state: 'OPEN', headRefName: 'fork-review' };
    const nodes = scenario.endsWith('fork') ? [pr, fork] : [pr];
    repository[`c${i}`] = scenario === 'unpublished' ? null : { oid: sha, associatedPullRequests: connection(scenario.endsWith('fork') ? [pr] : nodes) };
    const searched = args.includes(`q${i}=repo:${owner} is:pr ${sha}`) || (!renamed && args.some(a => a.startsWith(`q${i}=`)));
    data[`s${i}`] = connection(searched && scenario !== 'unpublished' ? nodes : []);
  }
  return { status: 0, stdout: JSON.stringify({ data }) };
}
for (const scenario of ['merged', 'closed', 'open', 'fork', 'dirty', 'active', 'unpublished', 'unavailable', 'renamed-merged', 'renamed-open', 'renamed-fork', 'unrelated', 'identity-unavailable', 'poison']) {
  const f = fixture(scenario, scenario === 'poison' ? 10 : 2);
  const targets = (scenario === 'poison' ? f.commits : [f.commits[0]]).map((sha, i) => {
    const dir = path.join(f.root, `review-${i}`);
    checked(f.repo, 'worktree', 'add', '-q', '--detach', dir, sha);
    if (scenario === 'dirty') fs.writeFileSync(path.join(dir, 'unsaved.txt'), 'Fictional unsaved work\n');
    return { dir, sha };
  });
  const requests = [], removals = [], lines = [];
  const start = Date.now();
  const options = {
    home: f.root, copilotHome: path.join(f.root, '.copilot'), state: path.join(f.root, 'state'),
    git: (cwd, args) => args[0] === 'remote' ? { status: 0, stdout: 'origin\thttps://github.com/fiction/repository.git (fetch)' } : git(cwd, args),
    hung: new Set(), gitCommon: () => path.join(f.repo, '.git'), fetch: () => {},
    runGh: args => { requests.push(args.filter(a => /^q\d+=/.test(a)).length); return answer(args, f, scenario); },
    canon: p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p), q: async sql => scenario === 'active' && sql.includes('JOIN workspaces') ? [{ p: targets[0].dir, sid: 'fictional-active' }] : [],
    open: () => false, quietSince: () => true, dirty: cwd => Boolean(checked(cwd, 'status', '--porcelain')),
    protectedDirect: () => null, size: () => 0, drains: () => new Set(),
    remove: (repo, dir) => git(repo, ['worktree', 'remove', dir]).status === 0,
    removalLog: () => {},
  };
  for (let pass = 0; pass < (scenario === 'poison' ? 3 : 1); pass++) {
    const deps = realHygieneDeps(options);
    Object.assign(deps, { prs: () => [], cwdHeld: () => false, log: row => removals.push({ why: row.why, sha: row.sha }) });
    await hygiene(HYGIENE, deps, { now: Date.now() + 86400000, dry: false, out: line => lines.push(String(line).split(f.root).join('<fictional-fixture>')) });
  }
  const retained = targets.filter(t => fs.existsSync(t.dir)).map(t => path.basename(t.dir));
  const row = { scenario, elapsedMs: Date.now() - start, targets: targets.length, retained, removals, requestWidths: requests, lines };
  observations.push(row);
  console.log(JSON.stringify(row));
  fs.writeFileSync(path.join(output, 'hygiene-observations.json'), JSON.stringify(observations, null, 2));
  if (['open', 'fork', 'dirty', 'active', 'unpublished', 'unavailable', 'renamed-open', 'renamed-fork', 'unrelated', 'identity-unavailable'].includes(scenario) && retained.length !== targets.length) {
    throw new Error(`Protected fictional checkout was removed in ${scenario}`);
  }
}
