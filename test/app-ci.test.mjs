import './setup.mjs';
import { sandbox } from './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { affectsApp, affectsBrowserCopies, affectsCheckIn, appChanged, changedPaths, requireAppEvidence, requireCheckInEvidence, requireUIEvidence } from '../scripts/app-ci.mjs';

test('all app and simulator inputs require evidence; unrelated sources do not', () => {
  for (const path of ['app/Housesitter/TalkView.swift', 'app/UITests/AppUITests.swift', 'device/page.py', 'scripts/page-sample.py', 'test/fixtures/strand.py', '.github/workflows/app.yml', '.github/workflows/ci.yml', 'scripts/app-ci.mjs', 'test/app-ci.test.mjs', 'test/screen.h264', 'test/screen-garage.h264', 'test/fixtures/existing-macs.mjs', 'src/check-in.mjs', 'src/fleet.mjs', 'src/recovery.mjs', 'src/peer-watch.mjs', 'src/config.mjs', 'src/outbox.mjs', 'src/peer.mjs', 'src/peer-sign.mjs', 'src/watch.mjs']) {
    assert.equal(affectsApp([path]), true, path);
  }
  for (const path of ['scripts/off-network-sample.mjs', 'src/asked.mjs', 'src/card-asks.mjs', 'src/card-sessions.mjs', 'src/sealed-asked.mjs']) {
    assert.equal(affectsApp([path]), true, path);
  }
  assert.equal(affectsApp(['README.md', 'src/watchdog.mjs', 'device/sitter.py']), false);
});

test('recorded-wait feed and native sample each require app evidence', () => {
  for (const path of ['scripts/asked-waits-sample.mjs', 'src/asked.mjs']) {
    assert.equal(affectsApp([path]), true, path);
  }
  assert.equal(affectsApp(['scripts/unrelated-sample.mjs']), false);
});

test('complete PR, main and queue diffs notice app changes, including deleted and renamed files', () => {
  const cwd = join(sandbox, 'app-ci-git');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Synthetic builder');
  git('config', 'user.email', 'builder@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const commit = (path, text) => {
    writeFileSync(join(cwd, path), text);
    git('add', '.');
    git('commit', '-qm', 'Synthetic change');
    return git('rev-parse', 'HEAD');
  };
  const base = commit('README.md', 'Base');
  mkdirSync(join(cwd, 'app'));
  const head = commit('app/Screen.swift', 'App');
  const pr = (base, head) => ({ pull_request: { base: { sha: base }, head: { sha: head } } });
  const queue = (base, head) => ({ merge_group: { base_sha: base, head_sha: head } });
  assert.equal(appChanged('pull_request', pr(base, head), cwd), true);
  assert.equal(appChanged('merge_group', queue(base, head), cwd), true);
  assert.equal(appChanged('push', { before: base, after: head }, cwd), true);
  const docs = commit('README.md', 'Unrelated');
  assert.equal(appChanged('pull_request', pr(head, docs), cwd), false);
  assert.equal(appChanged('merge_group', queue(head, docs), cwd), false);
  assert.equal(appChanged('push', { before: head, after: docs }, cwd), false);
  assert.equal(affectsCheckIn(changedPaths('pull_request', pr(head, docs), cwd)), false);
  // Main can advance independently of the PR: compare its merge base, not just its current tree.
  git('checkout', '-qb', 'other-base', base);
  const advanced = commit('README.md', 'Main advanced');
  assert.equal(appChanged('pull_request', pr(advanced, head), cwd), true);
  git('checkout', '-q', docs);
  git('mv', 'app/Screen.swift', 'Screen.swift');
  git('commit', '-qm', 'Move out of app');
  assert.equal(appChanged('merge_group', queue(docs, git('rev-parse', 'HEAD')), cwd), true);
  assert.equal(appChanged('push', { before: '0'.repeat(40), after: head, ref: 'refs/tags/v1' }, cwd), true);
  assert.equal(appChanged('push', { before: '0'.repeat(40), after: base, ref: 'refs/tags/v0' }, cwd), false);
  assert.throws(() => appChanged('pull_request', pr(base, 'f'.repeat(40)), cwd));
  assert.throws(() => appChanged('merge_group', queue('', head), cwd), /endpoint/);
  assert.throws(() => appChanged('push', { after: head }, cwd), /endpoint/);
  assert.equal(appChanged('workflow_dispatch', {}, cwd), true);
});

test('main tests an app change again when the run that should have tested it failed or was cancelled', () => {
  const cwd = join(sandbox, 'app-ci-main'), bin = join(sandbox, 'app-ci-main-bin');
  for (const folder of [cwd, bin]) mkdirSync(folder);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Synthetic builder', '-c', 'user.email=builder@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const commit = (path) => {
    writeFileSync(join(cwd, path), path);
    git('add', '.');
    git('commit', '-qm', 'Synthetic change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const passed = commit('README.md');
  mkdirSync(join(cwd, 'app'));
  const app = commit('app/Screen.swift'), docs = commit('NOTES.md');
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\n[ -n "$PASSED" ] || exit 1\nprintf "%s\\n" $PASSED\n');
  chmodSync(join(bin, 'gh'), 0o755);
  const required = (event, green) => {
    const [eventFile, output] = ['event.json', 'output'].map((name) => join(bin, name));
    writeFileSync(eventFile, JSON.stringify(event));
    writeFileSync(output, '');
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/app-ci.mjs', import.meta.url)), 'changes'], { cwd, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PASSED: green.join(' '), GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: eventFile, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: 'org/housesitter' } });
    assert.equal(run.status, 0, run.stderr);
    return readFileSync(output, 'utf8').match(/^required=(.+)$/m)[1];
  };
  const push = { ref: 'refs/heads/main', before: app, after: docs };
  assert.equal(required(push, [passed]), 'true', 'the app change never passed');
  assert.equal(required(push, [app, passed]), 'false', 'the app change passed');
  assert.equal(required(push, [docs, passed]), 'true', "a re-run doesn't count its own earlier pass");
  assert.equal(required(push, ['f'.repeat(40), app]), 'false', "a commit that isn't on this branch is passed over");
  assert.equal(required(push, []), 'true', 'GitHub did not answer');
});

test('the executable required gate rejects cancelled, failed, skipped and missing UI evidence', () => {
  const script = fileURLToPath(new URL('../scripts/app-ci.mjs', import.meta.url));
  for (const result of ['failure', 'cancelled', 'skipped', '']) {
    const run = spawnSync(process.execPath, [script, 'gate'], { encoding: 'utf8', env: { ...process.env, APP_CHANGES_RESULT: 'success', APP_REQUIRED: 'true', APP_RESULT: result } });
    assert.notEqual(run.status, 0, result || 'missing');
    assert.match(run.stderr, /App workflow must pass/);
  }
  assert.match(requireAppEvidence('success', 'true', 'success', 'true'), /passed/);
  for (const ui of ['', 'false', undefined]) assert.throws(() => requireAppEvidence('success', 'true', 'success', ui), /no passing evidence/);
  assert.match(requireAppEvidence('success', 'false', 'skipped'), /Mac jobs were skipped/);
  for (const changes of ['failure', 'cancelled', 'skipped', '']) assert.throws(() => requireAppEvidence(changes, 'false', 'skipped'), /cannot be waived/);
  assert.throws(() => requireAppEvidence('success', '', 'skipped'), /cannot be waived/);
  assert.throws(() => requireAppEvidence('success', 'false', 'success'), /must skip/);
});

const uiJobs = { core: {}, app: {}, duo: {}, 'feel-day': { passed: 'true' }, 'feel-dark': { passed: 'true' }, 'feel-clock-day': { passed: 'true' }, 'feel-clock-dark': { passed: 'true' }, 'feel-chat': { passed: 'true' }, 'feel-notification': { passed: 'true' } };
const uiPassed = () => Object.fromEntries(Object.entries(uiJobs).map(([job, outputs]) => [job, { result: 'success', outputs }]));

test('successful siblings cannot hide cancelled, skipped or missing native UI evidence', () => {
  requireUIEvidence(uiPassed());
  for (const job of Object.keys(uiJobs)) {
    for (const result of ['failure', 'cancelled', 'skipped', '', undefined]) {
      assert.throws(() => requireUIEvidence({ ...uiPassed(), [job]: { ...uiPassed()[job], result } }), new RegExp(`${job} UI job`));
    }
    const { [job]: _, ...others } = uiPassed();
    assert.throws(() => requireUIEvidence(others), new RegExp(`${job} UI job is missing`));
  }
});

test('Feel aggregate success without native phone evidence cannot admit the app', () => {
  const script = fileURLToPath(new URL('../scripts/app-ci.mjs', import.meta.url));
  const ui = (jobs) => spawnSync(process.execPath, [script, 'ui'], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: join(sandbox, 'ui-output'), UI_JOBS: JSON.stringify(jobs) } });
  assert.equal(ui(uiPassed()).status, 0);
  for (const job of Object.keys(uiJobs).filter((name) => name.startsWith('feel-'))) {
    for (const passed of ['false', '', undefined]) {
      const run = ui({ ...uiPassed(), [job]: { result: 'success', outputs: { passed } } });
      assert.notEqual(run.status, 0, `${job} ${passed}`);
      assert.match(run.stderr, /no passing native phone evidence/);
    }
  }
});

test('every UI test runs in exactly one group of the App workflow', () => {
  const at = (path) => new URL(`../${path}`, import.meta.url);
  const written = readdirSync(at('app/UITests')).filter((name) => name.endsWith('.swift')).flatMap((name) => {
    let suite;
    return readFileSync(at(`app/UITests/${name}`), 'utf8').split('\n').flatMap((line) => {
      suite = line.match(/^[^/]*\bclass (\w+): XCTestCase/)?.[1] ?? suite;
      const found = line.match(/^\s*(?:@\w+ )*func (test\w+)\(\)/)?.[1];
      return found ? [`${suite}/${found}`] : [];
    });
  }).filter((name) => !name.startsWith('PagesTests/')); // .github/workflows/pages.yml runs those
  const grouped = [...readFileSync(at('.github/workflows/app.yml'), 'utf8').matchAll(/HousesitterUITests\/(\w+\/test\w+)/g)].map(([, name]) => name);
  assert.ok(written.length > 60);
  assert.deepEqual(grouped.sort(), written.sort());
});

test('ordinary native check-in evidence is preserved without holding unrelated changes for a Mac', () => {
  for (const path of ['bin/housesitter.mjs', 'src/house-agent.mjs', 'lib/agent.mjs', 'device/page.py', 'plugins/housesitter/index.mjs', 'spec/watchdog-cases.json', 'test/house-agent.test.mjs', 'test/setup.mjs', 'package.json', '.npmrc', '.github/workflows/ci.yml', 'scripts/app-ci.mjs']) assert.equal(affectsCheckIn([path]), true, path);
  assert.equal(affectsCheckIn(['README.md', 'docs/usage.md', 'app/Housesitter/TalkView.swift']), false);
  requireCheckInEvidence('true', 'success');
  requireCheckInEvidence('false', 'skipped');
  for (const result of ['failure', 'cancelled', 'skipped', '']) assert.throws(() => requireCheckInEvidence('true', result), /must pass/);
  assert.throws(() => requireCheckInEvidence('false', 'success'), /must skip/);
  assert.throws(() => requireCheckInEvidence('', 'skipped'), /cannot be waived/);
  const script = fileURLToPath(new URL('../scripts/app-ci.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, 'gate'], { encoding: 'utf8', env: { ...process.env, APP_CHANGES_RESULT: 'success', APP_REQUIRED: 'false', APP_RESULT: 'skipped', APP_UI_EVIDENCE: '', CHECK_IN_REQUIRED: 'false', CHECK_IN_RESULT: 'skipped', BROWSER_COPIES_REQUIRED: 'false', BROWSER_COPIES_RESULT: 'skipped' } });
  assert.equal(run.status, 0, run.stderr);
});

test('real browser copies are swept on a Mac when the sweep changed, and required ci asks for it', () => {
  for (const path of ['src/disk-prune.mjs', 'test/browser-copies.test.mjs', '.github/workflows/ci.yml']) assert.equal(affectsBrowserCopies([path]), true, path);
  assert.equal(affectsBrowserCopies(['src/house-agent.mjs', 'README.md', 'app/Housesitter/TalkView.swift']), false);
  const script = fileURLToPath(new URL('../scripts/app-ci.mjs', import.meta.url));
  const gate = (required, result) => spawnSync(process.execPath, [script, 'gate'], { encoding: 'utf8', env: { ...process.env, APP_CHANGES_RESULT: 'success', APP_REQUIRED: 'false', APP_RESULT: 'skipped', APP_UI_EVIDENCE: '', CHECK_IN_REQUIRED: 'false', CHECK_IN_RESULT: 'skipped', BROWSER_COPIES_REQUIRED: required, BROWSER_COPIES_RESULT: result } });
  assert.equal(gate('true', 'success').status, 0);
  for (const [required, result] of [['true', 'failure'], ['true', 'skipped'], ['', 'skipped']]) assert.match(gate(required, result).stderr, /browser-copy/, `${required} ${result}`);
});

test('required ci includes the whole App workflow without a second PR or main run or a Mac for unrelated changes', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../.github/workflows/app.yml', import.meta.url), 'utf8');
  assert.match(ci, /merge_group:/);
  assert.match(ci, /push:\s+branches: \[main\]/);
  assert.match(ci, /if: needs\.app-changes\.outputs\.required == 'true'\s+permissions: \{ contents: read, issues: write \}\s+uses: \.\/\.github\/workflows\/app\.yml/);
  assert.match(ci, /if: always\(\)[\s\S]*needs: \[node, sitter, first-check-in, browser-copies, actions, reports, app-changes, app\]/);
  assert.match(ci, /name: browser-copy APFS accounting\s+needs: app-changes\s+if: needs\.app-changes\.outputs\.browser-copies == 'true'/);
  assert.match(ci, /name: first check-in on a disposable Mac\s+needs: app-changes\s+if: needs\.app-changes\.outputs\.first-check-in == 'true'/);
  assert.match(ci, /CHECK_IN_REQUIRED: \$\{\{ needs\.app-changes\.outputs\.first-check-in \}\}/);
  assert.match(ci, /CHECK_IN_RESULT: \$\{\{ needs\.first-check-in\.result \}\}/);
  assert.match(ci, /APP_CHANGES_RESULT: \$\{\{ needs\.app-changes\.result \}\}/);
  assert.match(ci, /APP_REQUIRED: \$\{\{ needs\.app-changes\.outputs\.required \}\}/);
  assert.match(ci, /APP_RESULT: \$\{\{ needs\.app\.result \}\}/);
  assert.match(ci, /APP_UI_EVIDENCE: \$\{\{ needs\.app\.outputs\.ui \}\}/);
  assert.match(ci, /run: node scripts\/app-ci\.mjs gate/);
  assert.match(app, /workflow_call:/);
  assert.match(app, /value: \$\{\{ jobs\.evidence\.outputs\.passed \}\}/);
  assert.ok(app.includes(`  evidence:\n    if: always()\n    needs: [${Object.keys(uiJobs).join(', ')}]\n`));
  assert.match(app, /UI_JOBS: \$\{\{ toJSON\(needs\) \}\}/);
  assert.match(app, /run: node scripts\/app-ci\.mjs ui/);
  assert.doesNotMatch(app, /^  (push|pull_request):/m);
  assert.match(app, /group: app-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}/);
});
