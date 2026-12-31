// Release (.github/workflows/release.yml) run for real: its job condition and its script, with GitHub's API answered from a
// made-up Git repository in the test's temporary folder, so trees, commits and refs behave as Git's do and a tag is only
// ever created if it isn't there yet. Nothing here reaches GitHub. The manifests are the real ones at a made-up version.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { sandbox } from './setup.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const workflow = read('.github/workflows/release.yml');
const condition = workflow.match(/^    if: (.+)$/m)[1];
const script = workflow.split('          script: |\n')[1];
const constant = (name) => runInNewContext(script.match(new RegExp(`const ${name} = (\\[[^\\]]*\\]);`))[1]);
const RUNTIME = constant('RUNTIME');
const MANIFESTS = constant('MANIFESTS');
const LOCK = 'upstream-sources.lock.json';
// The checks main's ruleset requires.
const REQUIRED = ['ci', 'xray', 'action-claims', 'ax-census'];
const ZERO = '0'.repeat(40);
const error = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
const parts = (name) => name.slice(1).split('.').map(Number);
const byVersion = (a, b) => parts(a)[0] - parts(b)[0] || parts(a)[1] - parts(b)[1] || parts(a)[2] - parts(b)[2];

const at = (version) => {
  const files = {
    [MANIFESTS[0]]: read(MANIFESTS[0]).replace(/("version": )"[^"]+"/, `$1"${version}"`),
    [MANIFESTS[1]]: read(MANIFESTS[1]).replace(/("version": )"[^"]+"/, `$1"${version}"`),
    [MANIFESTS[2]]: read(MANIFESTS[2]).replace(/^VERSION = "[^"]+"$/m, `VERSION = "${version}"`),
  };
  assert.ok(Object.values(files).every((text) => text.includes(`"${version}"`)));
  return files;
};

const BASE = {
  ...at('1.2.9'),
  [LOCK]: read(LOCK),
  'test/setup.mjs': read('test/setup.mjs'),
  'test/version-sync.test.mjs': read('test/version-sync.test.mjs'),
  'bin/housesitter.mjs': '// the CLI\n',
  'src/hold.mjs': '// hold\n',
  'src/cli-table.mjs': '// the command table\n',
  'device/sitter.py': '# the sitter\n',
  'device/page/ouro/ouro-base.css': '/* from Ouro UI */\n',
  'lib/ouro-ui/registry/ouro/ax/cli.ts': '// from Ouro UI\n',
  'app/Housesitter/App.swift': '// the iPhone app\n',
  'README.md': '# housesitter\n',
};

let made = 0;
function fixture(files = BASE) {
  const dir = path.join(sandbox, `release-${++made}`);
  fs.mkdirSync(dir);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const spawn = (args, { input, index } = {}) => spawnSync('git', args, { cwd: dir, input, env: index ? { ...env, GIT_INDEX_FILE: index } : env, maxBuffer: 1 << 26 });
  const git = (args, options) => {
    const r = spawn(args, options);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const out = (args, options) => git(args, options).toString().trim();
  // Git objects never change, so each is read once.
  const memo = new Map();
  const once = (key, load) => (memo.has(key) ? memo.get(key) : memo.set(key, load()).get(key));
  git(['init', '-q', '-b', 'main']);

  // A fixture commit at `ref`, in one fast-import: `parent`'s files with `files` changed (null removes one).
  let clock = 0;
  const data = (text) => `data ${Buffer.byteLength(text)}\n${text}`;
  function commit(ref, parent, files, message) {
    const lines = [`commit ${ref}`, `committer Fixture <fixture@example.invalid> ${1800000000 + ++clock} +0000`, data(message), ...(parent ? [`from ${parent}`] : []),
      ...Object.entries(files).map(([file, content]) => (content === null ? `D ${file}` : `M 100644 inline ${file}\n${data(content)}`))];
    git(['fast-import', '--quiet'], { input: `${lines.join('\n')}\n` });
    return out(['rev-parse', ref]);
  }
  let head = null, sides = 0;
  const merge = (files, message = 'Merge a change') => (head = commit('refs/heads/main', head, files, message));
  const side = (parent, files, message = 'A change on a branch') => commit(`refs/fixture/side-${++sides}`, parent, files, message);

  let indexes = 0;
  function tree(base, changes) {
    const index = path.join(dir, '.git', `fixture-index-${++indexes}`);
    git(['read-tree', base], { index });
    const entries = changes.map(({ path: file, mode, content }) => `${mode} ${out(['hash-object', '-w', '--stdin'], { input: content })}\t${file}`);
    git(['update-index', '--index-info'], { index, input: `${entries.join('\n')}\n` });
    return out(['write-tree'], { index });
  }
  function blobs(shas) {
    const missing = [...new Set(shas)].filter((sha) => !memo.has(`blob ${sha}`));
    if (!missing.length) return;
    const output = git(['cat-file', '--batch'], { input: `${missing.join('\n')}\n` });
    let at = 0;
    for (const sha of missing) {
      const end = output.indexOf(10, at);
      const size = Number(output.subarray(at, end).toString().split(' ')[2]);
      memo.set(`blob ${sha}`, output.subarray(end + 1, end + 1 + size));
      at = end + size + 2;
    }
  }

  const checks = new Map();
  // Every required check finished and passed, except where `except` says otherwise; { missing: true } never started.
  const green = (sha, except = {}) => checks.set(sha, REQUIRED.filter((name) => !except[name]?.missing)
    .map((name, i) => ({ id: i + 1, name, head_sha: sha, status: 'completed', conclusion: 'success', ...except[name] })));

  const api = {
    git: {
      async getCommit({ commit_sha }) {
        const commit = once(`commit ${commit_sha}`, () => {
          const r = spawn(['cat-file', 'commit', commit_sha]);
          if (r.status !== 0) return null;
          const [header, ...message] = r.stdout.toString().split('\n\n');
          const lines = header.split('\n');
          return { sha: commit_sha, tree: { sha: lines[0].slice('tree '.length) }, message: message.join('\n\n').trim(),
            parents: lines.filter((l) => l.startsWith('parent ')).map((l) => ({ sha: l.slice('parent '.length) })) };
        });
        if (!commit) throw error(404);
        return { data: commit };
      },
      async getTree({ tree_sha, recursive }) {
        return { data: once(`tree ${tree_sha} ${!!recursive}`, () => {
          const entries = git(['ls-tree', '-z', ...(recursive ? ['-r', '-t'] : []), tree_sha]).toString().split('\0').filter(Boolean).map((line) => {
            const [meta, file] = line.split('\t');
            const [mode, type, sha] = meta.split(' ');
            return { path: file, mode, type, sha };
          });
          blobs(entries.filter((e) => e.type === 'blob').map((e) => e.sha));
          return { sha: tree_sha, truncated: false, tree: entries };
        }) };
      },
      async getBlob({ file_sha }) {
        blobs([file_sha]);
        const bytes = memo.get(`blob ${file_sha}`);
        return { data: { sha: file_sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') } };
      },
      async createTree({ base_tree, tree: changes }) {
        return { data: { sha: tree(base_tree, changes) } };
      },
      async createCommit({ tree: root, parents, message }) {
        const sha = out(['commit-tree', root, ...parents.flatMap((p) => ['-p', p]), '-m', message]);
        return { data: { sha, tree: { sha: root }, parents: parents.map((p) => ({ sha: p })) } };
      },
      async getRef({ ref }) {
        const [sha, type] = out(['for-each-ref', '--format=%(objectname) %(objecttype)', `refs/${ref}`]).split(' ');
        if (!sha) throw error(404);
        return { data: { ref: `refs/${ref}`, object: { type, sha } } };
      },
      async getTag({ tag_sha }) {
        const lines = once(`tag ${tag_sha}`, () => out(['cat-file', 'tag', tag_sha]).split('\n'));
        const field = (key) => lines.find((l) => l.startsWith(`${key} `)).slice(key.length + 1);
        return { data: { sha: tag_sha, tag: field('tag'), object: { type: field('type'), sha: field('object') } } };
      },
      async createRef({ ref, sha }) {
        assert.match(ref, /^refs\/tags\/v\d/);
        if (spawn(['update-ref', ref, sha, ZERO]).status !== 0) throw error(422);
        return { data: { ref, object: { type: 'commit', sha } } };
      },
    },
    repos: {
      async compareCommitsWithBasehead({ basehead }) {
        const [base, other] = basehead.split('...');
        const tip = other === 'main' ? head : other;
        const common = once(`merge-base ${base} ${tip}`, () => {
          const r = spawn(['merge-base', base, tip]);
          return r.status === 0 ? r.stdout.toString().trim() : undefined;
        });
        const status = base === tip ? 'identical' : common === base ? 'ahead' : common === tip ? 'behind' : 'diverged';
        return { data: { status, base_commit: { sha: base }, merge_base_commit: { sha: common } } };
      },
      async getBranchRules({ branch, page }) {
        assert.equal(branch, 'main');
        return { data: page > 1 ? [] : [{ type: 'pull_request', parameters: {} },
          { type: 'required_status_checks', parameters: { required_status_checks: REQUIRED.map((context) => ({ context })) } }] };
      },
    },
    checks: {
      async listForRef({ ref, filter, per_page, page }) {
        assert.equal(filter, 'latest');
        const all = checks.get(ref) ?? [];
        return { data: { total_count: all.length, check_runs: all.slice((page - 1) * per_page, page * per_page) } };
      },
    },
  };
  // Two tags a page, so every run reads more than one page.
  function graphql(query, { after }) {
    const all = out(['for-each-ref', '--format=%(refname:strip=2)%00%(objectname)%00%(objecttype)%00%(subject)%00%(*subject)', 'refs/tags'])
      .split('\n').filter(Boolean).map((line) => {
        const [name, oid, type, subject, peeled] = line.split('\0');
        return { name, target: type === 'tag' ? { oid, target: { messageHeadline: peeled } } : { oid, messageHeadline: subject } };
      });
    const start = Number(after ?? 0);
    return { repository: { refs: { nodes: all.slice(start, start + 2), totalCount: all.length,
      pageInfo: { hasNextPage: start + 2 < all.length, endCursor: String(start + 2) } } } };
  }

  const f = { api, graphql, log: [], delays: [] };
  // One run of Release, as the workflow_run of CI (or `name`) finishing on `sha` starts it. Returns its last line.
  f.run = async (sha, run = {}) => {
    const workflow_run = { name: 'CI', conclusion: 'success', event: 'push', head_branch: 'main', head_sha: sha,
      head_repository: { full_name: 'org/housesitter' }, ...run };
    if (!runInNewContext(condition, { github: { event: { workflow_run }, repository: 'org/housesitter' } })) return 'not run';
    await runInNewContext(`(async () => {${script}})()`, {
      Buffer,
      github: { rest: api, graphql: (...args) => f.graphql(...args) },
      setTimeout(resolve, ms) { f.delays.push(ms); resolve(); },
      context: { repo: { owner: 'org', repo: 'housesitter' }, payload: { workflow_run } },
      core: { info: (line) => f.log.push(line), notice: (line) => f.log.push(line) },
    });
    return f.log.at(-1);
  };
  f.merge = merge;
  f.side = side;
  f.green = green;
  f.head = () => head;
  f.tag = (name, sha) => git(['update-ref', `refs/tags/${name}`, sha, ZERO]);
  f.annotate = (name, sha) => git(['tag', '-a', name, sha, '-m', name]);
  f.tags = () => Object.fromEntries(out(['for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/tags']).split('\n').filter(Boolean).map((l) => l.split(' ')));
  f.names = () => Object.keys(f.tags()).sort(byVersion);
  f.parent = (ref) => out(['rev-parse', `${out(['rev-parse', `${ref}^{commit}`])}^`]);
  f.show = (ref, file) => git(['show', `${ref}:${file}`]).toString();
  f.diff = (a, b) => out(['diff', '--name-only', a, b]).split('\n').filter(Boolean);
  f.versions = (ref) => [JSON.parse(f.show(ref, MANIFESTS[0])).version, JSON.parse(f.show(ref, MANIFESTS[1])).version,
    /^VERSION = "([^"]+)"$/m.exec(f.show(ref, MANIFESTS[2]))[1]];
  // The repository's own version check (test/version-sync.test.mjs) on the tag's files, as on a tag build.
  f.versionSync = (name) => {
    const into = fs.mkdtempSync(path.join(sandbox, 'tag-'));
    git(['archive', '-o', path.join(into, 'tag.tar'), name]);
    assert.equal(spawnSync('tar', ['-xf', 'tag.tar'], { cwd: into }).status, 0);
    const childEnv = { ...process.env, GITHUB_REF_NAME: name };
    delete childEnv.NODE_TEST_CONTEXT;
    return spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'test/version-sync.test.mjs'], { cwd: into, env: childEnv, encoding: 'utf8' });
  };
  f.base = merge(files, 'Housesitter 1.2.9');
  f.tag('v1.2.9', f.base);
  return f;
}

test('two changes a Mac runs, merged one after the other, each get the next patch once main is green, with nobody raising a version', async () => {
  const f = fixture();
  const first = f.merge({ 'src/hold.mjs': '// hold, fixed\n' });
  const second = f.merge({ 'device/sitter.py': '# the sitter, fixed\n' });
  f.green(first);
  f.green(second);
  for (const [sha, version] of [[first, '1.2.10'], [second, '1.2.11']]) {
    assert.match(await f.run(sha), new RegExp(`^Released v${version}: ${sha} `));
    const tagged = `v${version}`;
    assert.equal(f.parent(tagged), sha, 'the tag is a child of the tested commit');
    assert.deepEqual(f.diff(sha, tagged), [...MANIFESTS].sort(), 'and changes only the version');
    for (const file of MANIFESTS) assert.equal(f.show(tagged, file), f.show(sha, file).replace('1.2.9', version), file);
    assert.deepEqual(f.versions(tagged), [version, version, version]);
    assert.deepEqual(f.versions(sha), ['1.2.9', '1.2.9', '1.2.9'], 'main keeps its version');
    const sync = f.versionSync(tagged);
    assert.equal(sync.status, 0, sync.stdout + sync.stderr);
    assert.match(sync.stdout, /^# pass 2$/m);
    assert.match(sync.stdout, /^# skipped 0$/m);
  }
  const published = f.tags();
  for (const name of ['CI', 'ax']) for (const sha of [first, second]) assert.match(await f.run(sha, { name }), /already has it/);
  assert.deepEqual(f.tags(), published, 'running again changes nothing');
});

test('a hackamore pin update ships once, only after the checks pass, with the single-release installer', async () => {
  const manifest = BASE['package.json'];
  const pin = JSON.parse(manifest).dependencies['@ouro.bot/hackamore'];
  const [, tag] = /^github:ourostack\/hackamore#(v\d+\.\d+\.\d+)$/.exec(pin) ?? [];
  assert.ok(tag && byVersion(tag, 'v0.1.477') >= 0, `${pin} must include the installer fix in v0.1.477`);
  const f = fixture({ ...BASE, 'package.json': manifest.replace(pin, 'github:ourostack/hackamore#v0.1.475') });
  const update = f.merge({ 'package.json': manifest });
  f.green(update, { ci: { conclusion: 'failure' } });
  assert.match(await f.run(update), /ci ended in failure/);
  assert.deepEqual(f.names(), ['v1.2.9']);

  f.green(update);
  await f.run(update);
  assert.equal(f.show('v1.2.10', 'package.json'), manifest.replace('1.2.9', '1.2.10'));
  const unchanged = f.merge({ 'package.json': manifest });
  f.green(unchanged);
  assert.match(await f.run(unchanged), /nothing a Mac runs changed/);
  assert.deepEqual(f.names(), ['v1.2.9', 'v1.2.10']);
});

test('a red main gets no tag, and the next green commit carries what it held', async () => {
  const f = fixture();
  const red = f.merge({ 'device/sitter.py': '# the sitter, changed\n' });
  assert.equal(await f.run(red, { conclusion: 'failure' }), 'not run');
  for (const [name, check, said] of [
    ['xray', { conclusion: 'failure' }, /xray ended in failure/],
    ['action-claims', { conclusion: 'cancelled' }, /action-claims ended in cancelled/],
    ['ci', { conclusion: 'skipped' }, /ci ended in skipped/],
    ['ci', { status: 'in_progress', conclusion: null }, /ci is in_progress/],
    ['ax-census', { missing: true }, /ax-census has not started/],
  ]) {
    f.green(red, { [name]: check });
    assert.match(await f.run(red, { name: 'ax' }), said);
  }
  assert.deepEqual(f.names(), ['v1.2.9']);
  const fixed = f.merge({ 'src/hold.mjs': '// hold, fixed\n' });
  f.green(fixed);
  await f.run(fixed);
  assert.deepEqual(f.names(), ['v1.2.9', 'v1.2.10']);
  assert.equal(f.parent('v1.2.10'), fixed);
  assert.equal(f.show('v1.2.10', 'device/sitter.py'), '# the sitter, changed\n');
});

test('the iPhone app, docs, tests and an automatic Ouro UI update get no tag of their own, and go out with the next one', async () => {
  const f = fixture();
  const lock = JSON.parse(read(LOCK));
  lock.sources[0].files[0].sha256 = 'f'.repeat(64);
  for (const files of [
    { 'app/Housesitter/App.swift': '// the iPhone app, changed\n' },
    { 'README.md': '# new words\n', 'docs/usage.md': 'usage\n', 'test/hold.test.mjs': '// a test\n' },
    { 'lib/ouro-ui/registry/ouro/ax/cli.ts': '// newer Ouro UI\n', 'device/page/ouro/ouro-base.css': '/* newer */\n', [LOCK]: JSON.stringify(lock, null, 2) },
    at('1.2.15'),
  ]) {
    const sha = f.merge(files);
    f.green(sha);
    assert.match(await f.run(sha), /nothing a Mac runs changed since v1\.2\.9\.$/, Object.keys(files).join(', '));
  }
  assert.deepEqual(f.names(), ['v1.2.9']);
  const update = f.merge({ 'lib/ouro-ui/registry/ouro/ax/cli.ts': '// newest Ouro UI\n', 'src/cli-table.mjs': '// the command table, for the newest Ouro UI\n' });
  f.green(update);
  await f.run(update);
  assert.ok(f.log.includes(`Since v1.2.9, ${update} changes 1 file a Mac runs: src/cli-table.mjs.`), f.log.join('\n'));
  assert.deepEqual(f.versions('v1.2.10'), ['1.2.10', '1.2.10', '1.2.10'], 'a version raised by hand reserves nothing');
  assert.equal(f.show('v1.2.10', 'app/Housesitter/App.swift'), '// the iPhone app, changed\n');
  assert.equal(f.show('v1.2.10', 'device/page/ouro/ouro-base.css'), '/* newer */\n');
});

test('a run tags the commit that passed, never main\'s newer tip, and a failed rerun stops the next one', async () => {
  const f = fixture();
  const tested = f.merge({ 'src/hold.mjs': '// hold, fixed\n' });
  const untested = f.merge({ 'bin/housesitter.mjs': '// not tested yet\n' });
  f.green(tested);
  await f.run(tested);
  assert.equal(f.parent('v1.2.10'), tested);
  assert.equal(f.show('v1.2.10', 'bin/housesitter.mjs'), '// the CLI\n');
  f.green(untested, { xray: { status: 'queued', conclusion: null } });
  assert.match(await f.run(untested), /xray is queued/);
  // CI passed, then a rerun of it failed: the rerun is the latest check, so ax finishing tags nothing.
  f.green(untested, { ci: { conclusion: 'failure' } });
  assert.match(await f.run(untested, { name: 'ax' }), /ci ended in failure/);
  assert.deepEqual(f.names(), ['v1.2.9', 'v1.2.10']);
});

test('a pull request\'s commit is never tagged, even when its checks passed', async () => {
  const f = fixture();
  const proposed = f.side(f.head(), { 'src/hold.mjs': '// proposed\n' });
  f.green(proposed);
  for (const run of [{ event: 'pull_request' }, { head_branch: 'topic' }, { head_repository: { full_name: 'fork/housesitter' } }]) {
    assert.equal(await f.run(proposed, run), 'not run');
  }
  await assert.rejects(f.run(proposed), /is not on main/);
  assert.deepEqual(f.names(), ['v1.2.9']);
});

test('runs that race publish each tested commit at most once, in the order of main', async () => {
  for (const order of ['older first', 'newer first', 'same commit']) {
    const f = fixture();
    const first = f.merge({ 'src/hold.mjs': '// one\n' }), second = f.merge({ 'device/sitter.py': '# two\n' });
    f.green(first);
    f.green(second);
    const create = f.api.git.createRef;
    f.api.git.createRef = async (request) => {
      f.api.git.createRef = create;
      await f.run(order === 'older first' ? first : second, { name: 'ax' });
      return create(request);
    };
    await f.run(order === 'newer first' ? first : second);
    const sources = f.names().slice(1).map((name) => f.parent(name));
    assert.deepEqual(sources, order === 'older first' ? [first, second] : [second], order);
  }
});

test('a tag on main whose commit carries its version, as v0.6.190 and earlier do, counts, and the next release goes above it', async () => {
  const f = fixture();
  const byHand = f.merge({ 'src/hold.mjs': '// by hand\n', ...at('1.2.15') });
  f.annotate('v1.2.15', byHand);
  f.green(byHand);
  assert.match(await f.run(byHand), /v1\.2\.15 already has it/);
  const next = f.merge({ 'device/sitter.py': '# next\n' });
  f.green(next);
  await f.run(next);
  assert.deepEqual(f.names(), ['v1.2.9', 'v1.2.15', 'v1.2.16']);
  assert.equal(f.parent('v1.2.16'), next);
});

test('a competing tag that changes more than the version, or names the wrong one, fails closed and moves nothing', async () => {
  for (const forge of [
    (f, first) => f.side(first, { ...at('1.2.10'), 'device/sitter.py': '# never tested\n' }, 'Release v1.2.10'),
    (f) => f.base,
  ]) {
    const f = fixture();
    const first = f.merge({ 'src/hold.mjs': '// one\n' });
    f.green(first);
    const competitor = forge(f, first);
    const create = f.api.git.createRef;
    f.api.git.createRef = async (request) => {
      f.tag('v1.2.10', competitor);
      return create(request);
    };
    await assert.rejects(f.run(first), /Could not verify .* only its version set to 1\.2\.10|v1\.2\.10 points to \w+, whose versions say 1\.2\.9\. Releases stop until v1\.2\.10 is deleted/);
    assert.deepEqual(f.tags(), { 'v1.2.9': f.base, 'v1.2.10': competitor });
  }
});

test('a manifest the release could not edit stops it before any tag', async () => {
  for (const [files, said] of [
    [{ [MANIFESTS[2]]: `${at('1.2.9')[MANIFESTS[2]]}\nVERSION = "1.2.9"\n` }, /exactly one VERSION/],
    [{ [MANIFESTS[1]]: at('1.2.9')[MANIFESTS[1]].replace('"1.2.9"', '"1.2.\\u0039"') }, /plain "version"/],
    [{ [MANIFESTS[0]]: at('1.2.8')[MANIFESTS[0]] }, /Set one version/],
  ]) {
    const f = fixture();
    const sha = f.merge({ 'src/hold.mjs': '// changed\n', ...files });
    f.green(sha);
    await assert.rejects(f.run(sha), said);
    assert.deepEqual(f.names(), ['v1.2.9']);
  }
});

test('Release starts after CI or ax on main, which run every check main requires, and only its tag job can write', () => {
  assert.match(workflow, /^  workflow_run:\n(?: +#.*\n)*    workflows: \[CI, ax\]\n    types: \[completed\]\n    branches: \[main\]$/m);
  assert.match(workflow, /^permissions: \{\}$/m);
  const job = workflow.split('\n  tag:\n')[1];
  assert.match(job, /^    permissions:\n      contents: write\n      checks: read\n    steps:$/m);
  assert.doesNotMatch(job, /checkout|run:|uses: (?!actions\/github-script@[a-f0-9]{40}\b)/);
  // A job that a run started by hand renames keeps its own name, the last one, in every other run.
  const checksOf = (file) => {
    const text = read(`.github/workflows/${file}`);
    const jobs = text.split('\njobs:\n')[1];
    return { name: text.match(/^name: (.+)$/m)[1], checks: [...jobs.matchAll(/^  ([\w-]+):\n(?:    name: (.+)\n)?/gm)].map((m) => m[2]?.match(/^\$\{\{ inputs\.[\w-]+ && .+ \|\| '([\w-]+)' \}\}$/)?.[1] ?? m[2] ?? m[1]) };
  };
  const ci = checksOf('ci.yml'), ax = checksOf('ax.yml');
  assert.deepEqual([ci.name, ax.name], ['CI', 'ax']);
  assert.deepEqual(REQUIRED.filter((name) => !ci.checks.includes(name) && !ax.checks.includes(name)), []);
});

test('the list of released fixes also starts after Release, whose tags start nothing on push', () => {
  const observer = read('.github/workflows/see-it-working.yml');
  assert.match(observer, /^  workflow_run:\n    workflows: \[Release\]\n    types: \[completed\]$/m);
  const starts = (event_name, workflow_run = {}) => runInNewContext(observer.match(/^    if: (.+)$/m)[1],
    { github: { event_name, event: { workflow_run: { conclusion: 'success', ...workflow_run } } } });
  assert.equal(starts('workflow_run'), true);
  assert.equal(starts('workflow_run', { conclusion: 'failure' }), false);
  assert.equal(starts('push'), true);
});

test('every file the package ships is something a Mac runs, or words and test data that need no tag', () => {
  const words = ['README.md', 'LICENSE', 'llms.txt', 'spec'];
  const unnamed = JSON.parse(read('package.json')).files.filter((entry) => !words.includes(entry) && !RUNTIME.some((p) => entry === p || entry.startsWith(`${p}/`)));
  assert.deepEqual(unnamed, []);
  const vendored = JSON.parse(read(LOCK)).sources.flatMap((s) => s.files.map((file) => file.generatedPath));
  for (const file of ['lib/ouro-ui/registry/ouro/ax/cli.ts', 'device/page/ouro/ouro-base.css']) assert.ok(vendored.includes(file), `${file} comes from Ouro UI`);
});
