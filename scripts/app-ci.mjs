import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const inputs = new Set([
  'device/page.py', 'scripts/page-sample.py', 'scripts/off-network-sample.mjs', 'scripts/asked-waits-sample.mjs',
  '.github/workflows/app.yml', '.github/workflows/ci.yml', '.github/workflows/off-network.yml',
  'scripts/app-ci.mjs', 'test/app-ci.test.mjs',
  'scripts/native-plan.mjs', 'scripts/native-results.py', 'scripts/native-movie.swift', 'spec/native-reference.json', 'spec/native-duo-sdk.json', 'spec/native-fold-sdk.json', 'test/native-plan.test.mjs', 'test/test_native_results.py',
  'test/screen.h264', 'test/screen-garage.h264', 'test/fixtures/existing-macs.mjs',
  'src/check-in.mjs', 'src/fleet.mjs', 'src/recovery.mjs', 'src/peer-watch.mjs',
  'src/config.mjs', 'src/outbox.mjs', 'src/peer.mjs', 'src/peer-sign.mjs', 'src/watch.mjs',
  'src/asked.mjs', 'src/card-sessions.mjs', 'src/sealed-asked.mjs',
]);

export const affectsApp = (paths) => paths.some((path) => path.startsWith('app/') || inputs.has(path));
export const affectsCheckIn = (paths) => paths.some((path) =>
  /^(bin|src|lib|device|plugins|spec|test)\//.test(path) ||
  ['package.json', '.npmrc', 'assets/evening.json', 'docs/tailnet-policy.hujson', '.github/workflows/ci.yml', 'scripts/app-ci.mjs'].includes(path));

// Only what a sweep of real browser copies runs through: hosted Macs queue too long to ask for one more often.
const browserCopyInputs = new Set(['src/disk-prune.mjs', 'src/idle-agents.mjs', 'test/browser-copies.test.mjs', 'test/setup.mjs', 'package.json', '.github/workflows/ci.yml', 'scripts/app-ci.mjs']);
export const affectsBrowserCopies = (paths) => paths.some((path) => browserCopyInputs.has(path));

/** Use the complete Git diff, not GitHub's bounded workflow path filters or changed-file API. */
export function changedPaths(eventName, event, cwd) {
  if (eventName === 'workflow_dispatch') return null;
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const sha = (value) => {
    if (!/^[a-f0-9]{40}$/.test(value ?? '') || /^0+$/.test(value)) throw new Error('The app diff has no valid commit endpoint');
    return value;
  };
  let paths;
  if (eventName === 'pull_request') {
    paths = git('diff', '--name-only', '-z', '--no-renames', `${sha(event.pull_request?.base?.sha)}...${sha(event.pull_request?.head?.sha)}`);
  } else if (eventName === 'merge_group') {
    paths = git('diff', '--name-only', '-z', '--no-renames', sha(event.merge_group?.base_sha), sha(event.merge_group?.head_sha));
  } else if (eventName === 'push') {
    const head = sha(event.after);
    // A newly created branch or release tag has no before commit. Compare the whole tree conservatively.
    paths = /^0{40}$/.test(event.before ?? '')
      ? git('ls-tree', '-r', '--name-only', '-z', head)
      : git('diff', '--name-only', '-z', '--no-renames', sha(event.before), head);
  } else {
    throw new Error(`No app diff is defined for ${eventName}`);
  }
  return paths.split('\0').filter(Boolean);
}

/**
 * A push to main is compared with the last commit there that passed CI. The push before it may have failed, or been
 * cancelled while it waited, and then nobody has tested what it changed. passed: the commits whose CI run passed, newest first.
 */
export function sincePassed(event, passed, cwd) {
  const before = passed.find((sha) => sha !== event.after
    && spawnSync('git', ['merge-base', '--is-ancestor', sha, event.after], { cwd }).status === 0);
  return { ...event, before: before ?? '0'.repeat(40) };
}

export function appChanged(eventName, event, cwd) {
  const paths = changedPaths(eventName, event, cwd);
  return paths === null || affectsApp(paths);
}

export function requireUIEvidence(app, duo, feel, feelEvidence) {
  for (const [job, result] of Object.entries({ app, duo, feel })) {
    if (result !== 'success') throw new Error(`The ${job} UI job is ${result || 'missing'}; every UI job must pass`);
  }
  if (feelEvidence !== 'true') throw new Error('The Feel workflow has no passing native phone evidence');
}

export function requireAppEvidence(changes, required, result, ui) {
  if (changes !== 'success' || !['true', 'false'].includes(required)) throw new Error('App change detection did not complete; UI evidence cannot be waived');
  if (required === 'true' && result !== 'success') throw new Error(`The app changed but its UI evidence is ${result || 'missing'}; the App workflow must pass`);
  if (required === 'true' && ui !== 'true') throw new Error('The App workflow has no passing evidence from every UI job');
  if (required === 'false' && result !== 'skipped') throw new Error(`An unrelated change must skip the App workflow, not report ${result || 'no result'}`);
  return required === 'true' ? 'The app changed, and its App workflow passed.' : 'Nothing affecting the app changed; its Mac jobs were skipped.';
}

export function requireCheckInEvidence(required, result, job = 'check-in') {
  if (!['true', 'false'].includes(required)) throw new Error(`The ${job} inputs were not classified; native evidence cannot be waived`);
  if (result !== (required === 'true' ? 'success' : 'skipped')) throw new Error(`The native ${job} job is ${result || 'missing'}; it must ${required === 'true' ? 'pass' : 'skip unchanged inputs'}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'changes') {
    let event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    if (process.env.GITHUB_EVENT_NAME === 'push' && event.ref === 'refs/heads/main') {
      // If GitHub doesn't answer, nothing counts as passed, and everything is tested.
      const asked = spawnSync('gh', ['api', `repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=100`, '--jq', '.workflow_runs[].head_sha'], { encoding: 'utf8' });
      event = sincePassed(event, asked.status === 0 ? asked.stdout.split('\n').filter(Boolean) : [], process.cwd());
      console.log(`Comparing with ${event.before}, the last commit on main that passed CI (all zeros: none known, so everything is tested).`);
    }
    const paths = changedPaths(process.env.GITHUB_EVENT_NAME, event);
    const required = paths === null || affectsApp(paths), checkIn = paths === null || affectsCheckIn(paths);
    appendFileSync(process.env.GITHUB_OUTPUT, `required=${required}\nfirst-check-in=${checkIn}\nbrowser-copies=${paths === null || affectsBrowserCopies(paths)}\n`);
    console.log(required ? 'App inputs changed; the App workflow is required.' : 'No app inputs changed; skip the App workflow.');
  } else if (process.argv[2] === 'gate') {
    console.log(requireAppEvidence(process.env.APP_CHANGES_RESULT, process.env.APP_REQUIRED, process.env.APP_RESULT, process.env.APP_UI_EVIDENCE));
    requireCheckInEvidence(process.env.CHECK_IN_REQUIRED, process.env.CHECK_IN_RESULT);
    requireCheckInEvidence(process.env.BROWSER_COPIES_REQUIRED, process.env.BROWSER_COPIES_RESULT, 'browser-copy');
  } else if (process.argv[2] === 'ui') {
    requireUIEvidence(process.env.UI_APP_RESULT, process.env.UI_DUO_RESULT, process.env.UI_FEEL_RESULT, process.env.UI_FEEL_EVIDENCE);
    if (Object.hasOwn(process.env, 'UI_NATIVE_RECORDINGS')) {
      if (!process.env.UI_NATIVE_RECORDINGS) throw new Error('The App workflow has no complete native recording file');
      const { verifyRecordings } = await import('./native-plan.mjs');
      console.log(JSON.stringify(verifyRecordings(JSON.parse(readFileSync(process.env.UI_NATIVE_RECORDINGS, 'utf8')))));
    }
    appendFileSync(process.env.GITHUB_OUTPUT, 'passed=true\n');
    console.log('The native app, Duo and Feel UI jobs all passed.');
  } else {
    throw new Error('Use app-ci.mjs changes, app-ci.mjs ui or app-ci.mjs gate');
  }
}
