import './setup.mjs';
import { sandbox } from './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { affectsApp, affectsBrowserCopies, affectsCheckIn, appChanged, changedPaths, requireAppEvidence, requireCheckInEvidence, requireUIEvidence } from '../scripts/app-ci.mjs';

test('all app and simulator inputs require evidence; unrelated sources do not', () => {
  for (const path of ['app/Housesitter/TalkView.swift', 'app/UITests/AppUITests.swift', 'device/page.py', 'scripts/page-sample.py', '.github/workflows/app.yml', '.github/workflows/ci.yml', 'scripts/app-ci.mjs', 'test/app-ci.test.mjs', 'test/screen.h264', 'test/screen-garage.h264', 'test/fixtures/existing-macs.mjs', 'src/check-in.mjs', 'src/fleet.mjs', 'src/recovery.mjs', 'src/peer-watch.mjs', 'src/config.mjs', 'src/outbox.mjs', 'src/peer.mjs', 'src/peer-sign.mjs', 'src/watch.mjs']) {
    assert.equal(affectsApp([path]), true, path);
  }
  for (const path of ['.github/workflows/off-network.yml', 'scripts/off-network-sample.mjs', 'src/asked.mjs', 'src/card-sessions.mjs', 'src/sealed-asked.mjs']) {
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

test('successful siblings cannot hide cancelled, skipped or missing native UI evidence', () => {
  requireUIEvidence('success', 'success', 'success', 'true');
  for (const result of ['failure', 'cancelled', 'skipped', '', undefined]) {
    assert.throws(() => requireUIEvidence(result, 'success', 'success', 'true'), /app UI job/);
    assert.throws(() => requireUIEvidence('success', result, 'success', 'true'), /duo UI job/);
    assert.throws(() => requireUIEvidence('success', 'success', result, 'true'), /feel UI job/);
  }
});

test('Feel aggregate success without native phone evidence cannot admit the app', () => {
  const script = fileURLToPath(new URL('../scripts/app-ci.mjs', import.meta.url));
  for (const evidence of ['false', '', undefined]) {
    assert.throws(() => requireUIEvidence('success', 'success', 'success', evidence), /no passing native phone evidence/);
    const run = spawnSync(process.execPath, [script, 'ui'], {
      encoding: 'utf8',
      env: { ...process.env, UI_APP_RESULT: 'success', UI_DUO_RESULT: 'success', UI_FEEL_RESULT: 'success', UI_FEEL_EVIDENCE: evidence },
    });
    assert.notEqual(run.status, 0, evidence || 'missing');
    assert.match(run.stderr, /no passing native phone evidence/);
  }
});

test('the actual CI emitter refuses absent native proof even when every aggregate flag passes', () => {
  const script = fileURLToPath(new URL('../scripts/app-ci.mjs', import.meta.url));
  const recordings = join(sandbox, 'native-ci-recordings.json'), output = join(sandbox, 'native-ci-output');
  writeFileSync(recordings, '[]');
  writeFileSync(output, '');
  for (const input of [recordings, '']) {
    const run = spawnSync(process.execPath, [script, 'ui'], { encoding: 'utf8', env: {
      ...process.env, UI_APP_RESULT: 'success', UI_DUO_RESULT: 'success', UI_FEEL_RESULT: 'success',
      UI_FEEL_EVIDENCE: 'true', UI_NATIVE_RECORDINGS: input, GITHUB_OUTPUT: output,
    } });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /no complete native recording|missing jobs/);
    assert.equal(readFileSync(output, 'utf8'), '');
  }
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
  assert.match(app, /evidence:\s+if: always\(\)\s+needs: \[native, duo, feel-screens-13, feel-screens-22, feel-clock, feel-chat-notifications\]/);
  assert.match(app, /UI_APP_RESULT: \$\{\{ needs\.native\.result \}\}/);
  assert.match(app, /UI_DUO_RESULT: \$\{\{ needs\.duo\.result \}\}/);
  const feelResult = app.match(/UI_FEEL_RESULT: (.+)/)[1];
  const feelEvidence = app.match(/UI_FEEL_EVIDENCE: (.+)/)[1];
  for (const id of ['feel-screens-13', 'feel-screens-22', 'feel-clock', 'feel-chat-notifications']) {
    assert.ok(feelResult.includes(`needs.${id}.result`), id);
    assert.ok(feelEvidence.includes(`needs.${id}.outputs.passed == 'true'`), id);
  }
  assert.doesNotMatch(app, /UI_FEEL_EVIDENCE:.*needs\.feel\.outputs/);
  assert.match(app, /run: node scripts\/app-ci\.mjs ui/);
  assert.doesNotMatch(app, /^  (push|pull_request):/m);
  assert.match(app, /group: app-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}/);
});

test('native app retries reuse one build and the midnight movie uses the tested phone and products', () => {
  const app = readFileSync(new URL('../.github/workflows/app.yml', import.meta.url), 'utf8');
  assert.equal((app.match(/xcodebuild build-for-testing/g) ?? []).length, 1);
  assert.equal((app.match(/^  build-(app|duo|feel):/gm) ?? []).length, 3);
  assert.match(app, /needs: \[plan, build-app\]/);
  assert.match(app, /needs: \[plan, build-duo\]/);
  assert.equal((app.match(/needs: \[plan, build-feel\]/g) ?? []).length, 4);
  assert.match(app, /ci-products\.py check[\s\S]*ci-simulator\.py start[\s\S]*tests\(\)/);
  assert.match(app, /xcodebuild test-without-building -xctestrun "\$REUSED_XCTESTRUN"[\s\S]*-parallel-testing-enabled NO/);
  assert.match(app, /tests second \$failed/);
  assert.match(app, /echo "\$phone" > "\$RUNNER_TEMP\/app\/phone"/);
  assert.match(app, /phone=\$\(cat "\$RUNNER_TEMP\/app\/phone"\)/);
  assert.match(app, /simctl install "\$phone" "\$RUNNER_TEMP\/app-build\/Build\/Products\/Debug-iphonesimulator\/Housesitter\.app"/);
  assert.doesNotMatch(app, /find ~\/Library\/Developer\/Xcode\/DerivedData/);
  const movie = app.slice(app.indexOf('- name: Record the midnight show'), app.indexOf('- name: Keep every raw native case and attachment'));
  assert.doesNotMatch(movie, /continue-on-error/);
  assert.match(movie, /if: matrix\.movie/);
  assert.match(app, /movie:\(\.movie!=null\)/);
  assert.match(app, /sealed:any\(\.selectors\[\];startswith\("HousesitterUITests\/OffNetworkTests\/"\)\)/);
  assert.match(movie, /grep -q "Wrote video"/);
  assert.match(movie, /stop_child "\$rec" recorder INT 30/);
  assert.doesNotMatch(movie, /kill[^\n]+\|\| true/);
  assert.match(app, /trap stop_fixtures EXIT/);
  assert.match(app, /name: "native-\$\{\{ matrix\.id \}\}"[^\n]*compression-level: 0/);
  assert.match(app, /name: "native-pictures-\$\{\{ matrix\.id \}\}"[^\n]*compression-level: 0/);
});

test('off-network proof builds before booting and retains both native cases and all producer evidence', () => {
  const proof = readFileSync(new URL('../.github/workflows/off-network.yml', import.meta.url), 'utf8');
  assert.equal((proof.match(/xcodebuild build-for-testing/g) ?? []).length, 1);
  assert.match(proof, /build-for-testing[\s\S]*ci-simulator\.py" start[\s\S]*test-without-building/);
  assert.equal((proof.match(/-derivedDataPath "\$RUNNER_TEMP\/off-network-build"/g) ?? []).length, 2);
  assert.match(proof, /-parallel-testing-enabled NO/);
  assert.match(proof, /-only-testing:HousesitterUITests\/OffNetworkTests/);
  assert.match(proof, /node --test test\/sealed-asked\.test\.mjs/);
  assert.match(proof, /HS_SYNTHETIC_SEALED_FIXTURE=[^\n]+swift test[^\n]+--filter SealedAskedTests/);
  assert.match(proof, /name: synthetic-off-network-evidence\s+compression-level: 0/);
  for (const path of ['off-network.xcresult', 'off-network-pictures', 'sealed-sample.log']) {
    assert.ok(proof.includes(path), path);
  }
});

test('native proofs prepare the same phone model through released Ouro', () => {
  for (const name of ['app', 'off-network']) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    if (name === 'app') {
      assert.match(workflow, /OURO_TAG: v\d+\.\d+\.\d+/);
      assert.match(workflow, /repository: ourostack\/ouro-ui-apple\s+ref: \$\{\{ env\.OURO_TAG \}\}/);
      assert.match(workflow, /OURO_RECORD_SIMULATOR: "1"/);
      assert.match(workflow, /ci-simulator\.py start housesitter-native --no-first-boot-jobs/);
      assert.match(workflow, /ci-simulator\.py wait housesitter-native 1200 --no-first-boot-jobs/);
      assert.match(workflow, /ci-simulator\.py finish housesitter-native/);
      assert.match(workflow, /cp "\$RUNNER_TEMP\/ci-simulator\/housesitter-native\.owned\.json" "\$RUNNER_TEMP\/app\/housesitter-native\.owned\.json"/);
    } else {
      assert.match(workflow, /ouro-ui-apple\/v\d+\.\d+\.\d+\/scripts\/ci-simulator\.py/);
      assert.match(workflow, /ci-simulator\.py" start housesitter-[a-z-]+ --no-first-boot-jobs/);
      assert.match(workflow, /ci-simulator\.py" wait housesitter-[a-z-]+ 1200 --no-first-boot-jobs/);
      assert.match(workflow, /if \[ "\$state" != Shutdown \]; then xcrun simctl shutdown "\$UDID"; fi/);
      assert.match(workflow, /test "\$state" = Shutdown \|\| \{ echo "::error::The proof's simulator did not shut down"; exit 1; \}/);
      assert.doesNotMatch(workflow, /^  pull_request:/m);
    }
    assert.match(workflow, /OURO_SIM_DEVICE=.*select\(\.name \| startswith\("iPhone"\)\)\]\[0\]\.name/);
    assert.match(workflow, /OURO_SIM_DEVICE=.*jq -er /);
    assert.doesNotMatch(workflow, /export OURO_SIM_DEVICE=\$\(/);
    assert.match(workflow, /echo "OURO_SIM_DEVICE=\$OURO_SIM_DEVICE" >> "\$GITHUB_ENV"/);
    assert.match(workflow, /phone="\$UDID"/);
  }
});
