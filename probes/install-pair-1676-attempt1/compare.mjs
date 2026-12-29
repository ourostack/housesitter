import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const READER = 'e83e350e7319042c7e2a945f8abeb9536f31f8aa';
const CURRENT = 'ed8f720ccd1c244bff80bc655f2a8f946d2e4f7e';
const OLDER = '8b8e4f782a6ef39fd927cec0714b27951c464f0f';
const PUBLICATION = '79adefc38f574261a3956139d29e670316ef21d1';
const revisions = [CURRENT, OLDER];
const root = path.join(process.env.RUNNER_TEMP, 'install-pair-1676-attempt1');
const evidence = path.join(root, 'evidence');
const reader = path.join(root, 'reader');
const repo = path.join(root, 'ouro-ui');
const home = path.join(root, 'home');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const safe = text => String(text).replaceAll(root, '<probe>').replaceAll(process.env.GITHUB_WORKSPACE || root, '<checkout>');
const env = {
  PATH: process.env.PATH, HOME: home, TMPDIR: root,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
  GH_CONFIG_DIR: path.join(root, 'gh-config'), GH_HOST: 'github.com',
  GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
  CI: 'true', npm_config_cache: path.join(root, 'npm-cache'),
};
const run = (bin, args, cwd = root, extra = {}) => execFileSync(bin, args, {
  cwd, env, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, ...extra,
});
const git = (cwd, ...args) => run('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args]);
const save = (name, data) => {
  const text = safe(typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  assert.ok(Buffer.byteLength(text) < 1024 * 1024, 'each evidence file must be below 1 MiB');
  fs.writeFileSync(path.join(evidence, name), text);
};
const listFile = (sha, extension) => `${sha.slice(0, 2)}/${sha}.${extension}`;
const blob = (sha, extension) => git(repo, 'show', `${PUBLICATION}:${listFile(sha, extension)}`);
const list = sha => new Map(blob(sha, 'sha256').trimEnd().split('\n').map(line => {
  const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
  assert.ok(match, 'published list syntax');
  assert.ok(!path.isAbsolute(match[2]) && !match[2].split('/').some(part => part === '..' || part === '.git'));
  return [match[2], match[1]];
}));
const installed = sha => path.join(root, `install-${sha}`);
const gh = () => run('/usr/bin/which', ['gh']).trim();
const verifierArgs = sha => [
  'attestation', 'verify', `${sha}.sha256`, '--bundle', `${sha}.sigstore.json`,
  '--repo', 'ourostack/ouro-ui',
  '--signer-workflow', 'ourostack/ouro-ui/.github/workflows/install-outputs.yml@refs/heads/main',
  '--source-ref', 'refs/heads/main', '--deny-self-hosted-runners', '--format', 'json',
];

function pins() {
  assert.equal(git(reader, 'rev-parse', 'HEAD').trim(), READER);
  assert.equal(git(repo, 'rev-parse', 'refs/remotes/origin/main').trim(), CURRENT);
  assert.equal(git(repo, 'rev-parse', 'refs/remotes/origin/install-outputs').trim(), PUBLICATION);
  assert.equal(git(repo, 'merge-base', '--all', CURRENT, OLDER).trim(), OLDER);
  assert.ok(git(repo, 'rev-list', '--first-parent', CURRENT).split('\n').includes(OLDER));
  assert.equal(git(repo, 'rev-parse', '--is-shallow-repository').trim(), 'false');
}

function immutableInputs() {
  const files = git(reader, 'ls-files', '-z').split('\0').filter(Boolean);
  return {
    reader: hash(files.map(name => `${name}\0${hash(fs.readFileSync(path.join(reader, name)))}\n`).join('')),
    verifier: hash(fs.readFileSync(gh())),
    pairs: revisions.map(sha => ({
      sha, list: hash(blob(sha, 'sha256')), proof: hash(blob(sha, 'sigstore.json')),
    })),
  };
}

function prepare() {
  assert.ok(!fs.existsSync(root), 'single-use probe root already exists');
  fs.mkdirSync(evidence, { recursive: true });
  fs.mkdirSync(home);
  run('/usr/bin/git', ['clone', '--quiet', '--no-checkout', 'https://github.com/ourostack/housesitter.git', reader]);
  git(reader, 'checkout', '--quiet', '--detach', READER);
  run('/usr/bin/git', ['clone', '--quiet', '--no-checkout', '--single-branch', '--branch', 'main', 'https://github.com/ourostack/ouro-ui.git', repo]);
  git(repo, 'config', '--unset-all', 'remote.origin.fetch');
  git(repo, 'config', '--add', 'remote.origin.fetch', `+${CURRENT}:refs/remotes/origin/main`);
  git(repo, 'config', '--add', 'remote.origin.fetch', `+${PUBLICATION}:refs/remotes/origin/install-outputs`);
  git(repo, 'fetch', '--quiet', 'origin');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  pins();
  for (const sha of revisions) {
    const dir = path.join(root, `verified-${sha}`);
    fs.mkdirSync(dir);
    for (const extension of ['sha256', 'sigstore.json']) {
      fs.writeFileSync(path.join(dir, `${sha}.${extension}`), blob(sha, extension), { flag: 'wx', mode: 0o400 });
    }
    const verified = JSON.parse(run(gh(), verifierArgs(sha), dir, { timeout: 30000 }));
    assert.equal(verified.length, 1, 'one verified statement');
    const subjects = verified[0]?.verificationResult?.statement?.subject;
    assert.ok(Array.isArray(subjects));
    const named = subjects.filter(subject => subject.name === `${sha}.sha256`);
    assert.equal(named.length, 1, 'one subject naming the exact install revision');
    assert.equal(named[0].digest.sha256, hash(blob(sha, 'sha256')));
    save(`verified-${sha}.json`, verified);
  }
  save('pins.json', {
    reader: READER, current: CURRENT, older: OLDER, publication: PUBLICATION,
    probe: process.env.GITHUB_SHA, node: process.version, gh: run(gh(), ['--version']),
    inputs: immutableInputs(),
  });
}

function outputs(dir) {
  return git(dir, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z')
    .split('\0').filter(name => name && !name.split('/').includes('node_modules'));
}

function snapshot(dir) {
  const entries = [];
  function walk(at, prefix = '') {
    for (const name of fs.readdirSync(at).sort()) {
      if (name === 'node_modules') continue;
      const relative = prefix ? `${prefix}/${name}` : name;
      const file = path.join(at, name), stat = fs.lstatSync(file);
      entries.push([relative, stat.mode, stat.size, stat.mtimeMs,
        stat.isSymbolicLink() ? fs.readlinkSync(file) : stat.isFile() ? hash(fs.readFileSync(file)) : 'directory']);
      if (stat.isDirectory()) walk(file, relative);
    }
  }
  walk(dir);
  const index = git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim();
  const stat = fs.statSync(index);
  return hash(JSON.stringify({
    entries, index: [hash(fs.readFileSync(index)), stat.size, stat.mtimeMs],
    refs: git(repo, 'show-ref'), head: git(dir, 'rev-parse', 'HEAD'),
  }));
}

function copyOutputs(sha, dir) {
  for (const name of outputs(installed(sha))) {
    const source = path.join(installed(sha), name);
    assert.ok(fs.lstatSync(source).isFile(), `not a regular install output: ${name}`);
    const dest = path.join(dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
  }
}

async function compare() {
  pins();
  const saved = JSON.parse(fs.readFileSync(path.join(evidence, 'pins.json'), 'utf8'));
  assert.deepEqual(immutableInputs(), saved.inputs, 'inputs changed while reader dependencies installed');
  const { realDiskDeps } = await import(pathToFileURL(path.join(reader, 'src', 'disk-prune.mjs')));
  const { whyKeepTip } = await import(pathToFileURL(path.join(reader, 'src', 'worktree-hygiene.mjs')));
  const versions = {};
  for (const sha of revisions) {
    const dir = installed(sha);
    git(repo, 'worktree', 'add', '--quiet', '--detach', dir, sha);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.match(pkg.packageManager, /^pnpm@10\.\d+\.\d+$/);
    const version = pkg.packageManager.slice(5);
    const result = spawnSync('npx', ['--yes', `pnpm@${version}`, 'i', '--frozen-lockfile'], {
      cwd: dir, env, encoding: 'utf8', timeout: 10 * 60 * 1000, killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    });
    save(`install-${sha}.txt`, `${result.stdout || ''}\n${result.stderr || ''}`.slice(-80000));
    assert.ifError(result.error);
    assert.equal(result.status, 0, `real frozen pnpm install failed at ${sha}`);
    assert.equal(git(dir, 'status', '--porcelain', '--untracked-files=all'), '', 'install changed tracked files or added unignored files');
    const actual = outputs(dir);
    assert.ok(actual.length > 0, 'install generated no ignored files outside node_modules');
    const expected = list(sha);
    const mismatches = actual.filter(name => !expected.has(name) || hash(fs.readFileSync(path.join(dir, name))) !== expected.get(name));
    versions[sha] = { pnpm: version, actualFiles: actual.length, listedFiles: expected.size, mismatches };
  }
  save('install-comparison.json', versions);
  pins();
  assert.deepEqual(immutableInputs(), saved.inputs, 'install changed reader, verifier or published pairs');

  const deps = realDiskDeps({ home, ghPath: gh(), keepIgnored: true });
  deps.hygieneDeps().fetch(repo);
  pins();
  const rows = [];
  const lists = new Map(revisions.map(sha => [sha, list(sha)]));
  const expectedReason = 'it has uncommitted, untracked or unsaved ignored files';
  const observe = (sha, name, dir, expectedDirty, readerDeps = deps) => {
    const before = snapshot(dir);
    const facts = readerDeps.git(dir);
    const tip = readerDeps.hygieneDeps().tip(repo, { dir, sha, detached: true, prs: [] });
    const reason = whyKeepTip(tip);
    const unchanged = snapshot(dir) === before;
    const passed = facts.dirty === expectedDirty && facts.unpushed === false && facts.unknown === false &&
      tip.dirty === expectedDirty && reason === (expectedDirty ? expectedReason : null) && unchanged;
    rows.push({ revision: sha, case: name, expectedDirty, facts, tip, reason, unchanged, passed });
    save('results.json', rows);
  };

  for (const sha of revisions) {
    observe(sha, 'unchanged real install', installed(sha), false);
    const own = lists.get(sha), other = sha === CURRENT ? OLDER : CURRENT;
    const otherList = lists.get(other);
    const available = outputs(installed(sha));
    const edited = available.find(name => own.has(name) && name.startsWith('docs/') && name.endsWith('.md'));
    const mixed = available.find(name => own.has(name) && otherList.has(name) &&
      own.get(name) !== otherList.get(name) && fs.existsSync(path.join(installed(other), name)));
    assert.ok(edited && mixed, 'controls need real generated files and a shared path with different version bytes');
    assert.equal(hash(fs.readFileSync(path.join(installed(other), mixed))), otherList.get(mixed), 'mixed control bytes must match the other signed version');
    for (const name of ['edited-file', 'extra-file', 'mixed-version', 'unavailable-verifier']) {
      const dir = path.join(root, `${name}-${sha}`);
      git(repo, 'worktree', 'add', '--quiet', '--detach', dir, sha);
      copyOutputs(sha, dir);
      let readerDeps = deps;
      if (name === 'edited-file') fs.appendFileSync(path.join(dir, edited), '\nprobe edit\n');
      if (name === 'extra-file') {
        const extra = path.posix.join(path.posix.dirname(edited), 'probe-unsaved-note.md');
        assert.ok(!own.has(extra));
        fs.writeFileSync(path.join(dir, extra), 'synthetic unsaved note\n', { flag: 'wx' });
        assert.equal(git(dir, 'check-ignore', '--', extra).trim(), extra, 'extra-file control must be ignored');
      }
      if (name === 'mixed-version') fs.copyFileSync(path.join(installed(other), mixed), path.join(dir, mixed));
      if (name === 'unavailable-verifier') {
        const missing = path.join(root, 'deliberately-absent-gh');
        assert.equal(fs.existsSync(missing), false);
        const failed = spawnSync(missing, verifierArgs(sha), { cwd: root, env });
        assert.equal(failed.error?.code, 'ENOENT');
        readerDeps = realDiskDeps({ home, ghPath: missing, keepIgnored: true });
        save(`unavailable-verifier-${sha}.json`, { code: failed.error.code, listDigest: hash(blob(sha, 'sha256')) });
      }
      const bad = outputs(dir).filter(file => !own.has(file) || hash(fs.readFileSync(path.join(dir, file))) !== own.get(file));
      assert.equal(bad.length, name === 'unavailable-verifier' ? versions[sha].mismatches.length : versions[sha].mismatches.length + 1,
        'each file control must independently change exactly one output');
      observe(sha, name, dir, true, readerDeps);
    }
  }
  pins();
  assert.deepEqual(immutableInputs(), saved.inputs);
  const lines = [
    '## Held reader: disposable install comparison',
    `Reader: \`${READER}\`; publication: \`${PUBLICATION}\`.`,
    '',
    '| Install | Case | Expected | Observed | Files unchanged by observation | Match |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map(row => `| ${row.revision.slice(0, 8)} | ${row.case} | ${row.expectedDirty ? 'keep' : 'eligible'} | ${row.facts.dirty ? 'keep' : 'eligible'} | ${row.unchanged} | ${row.passed} |`),
    '',
    'Eligibility means the actual ignored-output and saved-tip checks only, not permission to remove anything.',
    'No cleanup entry point was called. App/session, quiet-age, open-process and final-removal gates were not evaluated.',
    'The unverifiable control uses a genuinely missing verifier (ENOENT), not a changed list, forged bundle or verifier stub.',
    'File controls use separate worktrees and copy actual non-node_modules install outputs; unchanged cases use the actual installed worktrees.',
    'Snapshots cover non-node_modules worktree contents and metadata, index digest/mtime, HEAD and repository refs.',
    'No visual UI was exercised or screenshot captured. Raw bounded JSON and install logs are the evidence.',
  ];
  save('summary.md', lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
  assert.ok(rows.every(row => row.passed), 'comparison mismatches: see results.json; do not certify or fix the held reader');
}

try {
  if (process.argv[2] === 'prepare') prepare();
  else if (process.argv[2] === 'compare') await compare();
  else throw new Error('Use prepare or compare');
} catch (error) {
  if (fs.existsSync(evidence)) save('error.txt', safe(error.stack || error.message).slice(0, 32000));
  console.error(safe(error.stack || error.message));
  process.exitCode = 1;
}
