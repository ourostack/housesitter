// A restart of the Copilot app must lose nothing: every thing that lives only in the app's memory holds it back, and what is on
// disk is compared before and after.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openRequests, backgroundOf, promiseOf, draftText, tabDrafts, draftsOf, staleQueued, compareStates, gitState, FRESH_MS } from '../src/restart-guards.mjs';

const ev = (type, data = {}, extra = {}) => JSON.stringify({ type, data, timestamp: '2026-11-18T10:00:00Z', id: Math.random().toString(36), ...extra });
const NOW = Date.parse('2026-11-19T02:00:00Z');
const SID = '34c6f98e-cbf9-44e5-ae9a-d0c524a64f08';

test('an unanswered ask_user, plan or permission wait is seen until it is answered', () => {
  for (const t of ['user_input', 'exit_plan_mode', 'permission', 'elicitation']) {
    const l = [ev(`${t}.requested`, { requestId: 'r1' })];
    assert.equal(openRequests(l).waits.length, 1, t);
    assert.equal(openRequests([...l, ev(`${t}.completed`, { requestId: 'r1' })]).waits.length, 0, t);
  }
  assert.deepEqual(openRequests([ev('tool.execution_start', { toolCallId: 'x', toolName: 'ask_user' })]).waits, ['ask_user']);
});

test('a stop, a shutdown or a resume closes what was open before it', () => {
  const open = ev('tool.execution_start', { toolCallId: 'a', toolName: 'bash' });
  for (const end of [ev('abort', { reason: 'user_initiated' }), ev('session.shutdown'), ev('session.resume')]) assert.deepEqual(openRequests([open, end]).tools, []);
});

test('a background shell or agent a session owns is named', () => {
  const l = [ev('session.start'), ev('tool.execution_start', { toolCallId: 'b', toolName: 'bash', arguments: { mode: 'async', shellId: 'dev', description: 'dev server' } }),
    ev('tool.execution_complete', { toolCallId: 'b', result: 'shellId: dev' }), ev('assistant.message', { toolRequests: [] }), ev('assistant.turn_end')];
  assert.deepEqual(backgroundOf(l), ['shell "dev server"']);
  assert.deepEqual(backgroundOf([...l, ev('system.notification', { kind: { shellId: 'dev' } })]), []);
});

test('a background shell still counts after the agent marks its task complete, until it ends', () => {
  const l = [ev('session.start'), ev('user.message'), ev('tool.execution_start', { toolCallId: 'b', toolName: 'bash', arguments: { mode: 'async', shellId: 'rel', description: 'release watch' } }),
    ev('tool.execution_complete', { toolCallId: 'b', result: 'shellId: rel' }), ev('assistant.message', { content: 'Done.', toolRequests: [{ name: 'task_complete' }] })];
  for (const end of [[ev('session.task_complete')], [ev('session.task_complete'), ev('assistant.turn_end')], [ev('assistant.turn_end'), ev('session.task_complete')]]) {
    assert.deepEqual(backgroundOf([...l, ...end]), ['shell "release watch"']);
    assert.deepEqual(backgroundOf([...l, ev('system.notification', { kind: { shellId: 'rel' } }), ...end]), []);
  }
});

test('a shell counts whichever event came last, but not one that died when the app shut the session down', () => {
  const l = [ev('session.start'), ev('user.message'), ev('tool.execution_start', { toolCallId: 'b', toolName: 'bash', arguments: { mode: 'async', shellId: 'dev', description: 'dev server' } }),
    ev('tool.execution_complete', { toolCallId: 'b', result: 'shellId: dev' }), ev('assistant.message', { content: 'Done.', toolRequests: [{ name: 'task_complete' }] })];
  const done = [ev('session.task_complete'), ev('assistant.turn_end')];
  assert.deepEqual(backgroundOf([...l, ...done, ev('session.shutdown')]), []);
  for (const end of [[ev('session.task_complete'), ev('tool.execution_complete', { toolCallId: 'c' })], [ev('abort', { reason: 'user_initiated' })]]) {
    assert.deepEqual(backgroundOf([...l, ...end]), ['shell "dev server"']);
    assert.deepEqual(backgroundOf([...l, ev('system.notification', { kind: { shellId: 'dev' } }), ...end]), []);
  }
  assert.equal(promiseOf([...l, ev('assistant.message', { content: 'Still waiting for the release.' }), ...done, ev('session.shutdown')]), 'Still waiting for the release.', 'words outlive a shutdown');
});

const TO_COME = ["I'll look at 9am.", 'Merged. I will check the release once it is out.', 'Fixed, not merged and still waiting for review.', 'Checks: pending', 'Checking again at 14:00.', '**Next look:** tomorrow',
  "If you want it sooner, say so; I'll look again at 9am.", 'The fix has been waiting for a review for two days.', 'I’ll tell you when it ships.', 'Nothing failed, still waiting for the release.', "I'm watching the release and will tell you when it ships.",
  'Will update you at 9am.', 'Next update at 9am.', 'Back at 9am.', 'I plan to look at 9am.', "I've set a watcher and will let you know.", "I'll merge it on Friday; let me know if you object.", "I won't merge until the review lands.", "I'll follow up on Monday.",
  'Release 1.2.0 is pending.', 'Version 2.0 is waiting for approval.', 'Nothing to do but wait for the release.', 'The PR was left waiting for review.', "I can't finish without waiting for the release.", 'The PR waits for your review.', 'Not merged, pending review.',
  'Pending: no answer from the vendor yet.', 'Pending: 0.6.280 release.', 'Waiting for review: no reviewer yet.', 'Only the pending release is left.', 'My next check is at 9am.', 'Next check: 9am.', 'The next look is tomorrow.',
  "I'll leave the watcher running and tell you the result.", 'I started the release and will tell you when it ships.', 'CI was still pending when I stopped.', "It's not merged pending review.", "I'll send it this evening; let me know if you object.", 'Blocked on review.',
  'Back in the morning.', 'Checking back in the morning.', 'Next update after the release.', 'Next update in the morning.', "The deploy can't go out until Monday.", "The rollout won't start until the review lands.", "#12 can't merge until the review lands.",
  'Opened PR #12 with pending review.', 'Merged with pending checks.', 'Please wait for the release.', "The PR can't merge until the review lands.", 'Pushed the fix, pending review.', 'The watcher is still running.', 'Blocked by the review.', 'The release will ship tomorrow.',
  'Fixed the build — waiting for Sam.', 'Tested locally - waiting for QA to sign off.', 'The rollout is blocked by the outage.', 'The job is blocked by Sam.', 'Next update from me once it ships.', 'Back to #12 once CI passes.', 'Back to the release tomorrow.', 'I started it and left the timer on.', "The app can't go out until the review lands.", "The app can't ship until Monday.", 'Back at 9 PT.', 'Next look at 9 PT.', 'Opened the PR with pending design review.', "The deploy won't start until you approve."];
const FINISHED = ['Fixed and released.', 'Nothing is left waiting for anyone.', 'No checks are pending.', '0 pending.', "It isn't waiting for a review.", 'It was waiting for a lock; that is fixed.', "If you want, I'll add a test.", "I'll stop here.",
  'Done.\n```\nwaiting for lock\n```', '> I will look at 9am\n\nThat is done.', 'I will not touch the old one.', 'Fixed the pending badge.', 'The worker now waits for the lock.', 'Fixed the bug where jobs kept waiting for a lock.', 'The command will report errors.',
  'Pending: none.', 'Waiting on: nothing.', 'Still to come: nothing.', "I'll mark this complete.", "I'm going to call this done.", "I'll leave the old branch as it is.", "If you want, I'll test it against Safari.", "If you want, I'll clean up everything.",
  'Back on main.', 'Debounced the search box with a timer.', "The app won't start until the config is valid.", "You can't merge without a review now.", 'Checking in the lockfile fixed it.', "If you want, I'll add it in a test.",
  'Tests now wait for the server.', 'Added tests for pending jobs.', 'The job will retry once after a failure.', 'The button now says "Waiting for approval".',
  'I have fixed the timer.', 'I left the timer code alone.', 'I started from the old watcher and rewrote it.', 'We have a test for the reminder now.', "If you want, I'll tell you more.", "If you need it, I'll share the results.",
  'Fixed jobs blocked on a lock.', 'Users are blocked by the new rule.', 'The next update shows when it is ready.', 'Back to one retry until the next failure.', 'The app will start in 2 seconds now.',
  "The page won't load until you sign in.", "The dialog won't close until you answer.", "The button can't be clicked until the checks finish.", 'The digest will run in the morning.', 'Opened a PR with pending jobs sorted by review date.', 'Fixed the jobs waiting for a lock.', "If you want - I'll add a test."];
test('promiseOf: the last words that say something is still to come, and none from a finished report, a denial or an offer', () => {
  const says = (content) => promiseOf([ev('user.message', { content: "I'll check at 9am" }), ev('assistant.message', { content })]);
  assert.deepEqual(TO_COME.filter((t) => !says(t)), []);
  assert.deepEqual(FINISHED.filter((t) => says(t)), []);
});

for (const [waiting, words] of [
  [true, ['The check will run tomorrow.', 'CI is still running.', 'On hold until the review lands.',
    "The app can't be released until Apple approves it.", 'Let me check in the morning.', 'Reminder set for 9am.',
    'Blocked by design review.', 'Waiting for review: not done.', 'Back to the app when CI passes.',
    "We can't fail over until we rule out any more writes.", 'Resuming work on the app layout when the build finishes.',
    "QA signed off, but we're still blocked by Design.", 'The release check will run tomorrow.',
    'Back to the remaining fixes for the app layout when the build finishes.',
    'The build is still going.', 'The release is still in progress.', 'Parked until Apple answers.', 'This is parked until the vendor replies.', 'Alarm set for 07:30.', 'Set an alarm for 07:30.',
    'Nothing more to do here until the certificate arrives.', "There's nothing left for me to do until you approve it.", 'Waiting for CI: passed on one Mac so far.']],
  [false, ['Everything is blocked by design now.', 'Back to the old layout when the window is small.',
    "It can't crash before login any more.", 'Waiting for review: done.', 'CI is no longer running.',
    'No reminder set for 9am.', 'The job is not on hold until Friday.', 'No check will run tomorrow.',
    "It can't crash before login any more, even offline.", 'Returning to the old layout when the window is small.',
    'Back to the old layout when the app window is small.',
    'Waiting for CI: passed.', 'Waiting for approval: approved.', 'No builds are still going.', 'No alarm set for 07:30.', 'Nothing happens until you click Save.', 'Nothing more to do.']],
]) {
  for (const content of words) test(`promiseOf: ${waiting ? 'keep' : 'finished'}: ${content}`, () => {
    const expected = waiting ? content : null;
    assert.equal(promiseOf([ev('assistant.message', { content })]), expected);
    assert.equal(promiseOf([ev('session.task_complete', { summary: content })]), expected);
  });
}

for (const [content, summary, waiting] of [
  ["I'll look again when CI passes.", 'All tests pass. Opened the PR.', true],
  ["I'll look again when CI passes.", 'All tests passed.', true],
  ["I'll look again when CI passes.", 'Opened PR #12: CI queued after local tests passed.', true],
  ["I'll look again when CI passes.", 'CI checks passed locally. CI is queued.', true],
  ['Waiting for CI.', 'Opened PR #12: CI checks queued after local tests passed.', true],
  ["I'll check it once CI finishes.", 'CI completed successfully.', false],
  ["I'll check it once CI is done.", 'CI is done. Checked it.', false],
  ["I'll check it once CI finishes.", 'CI checks passed. Checked it.', false],
  ["I'll merge once CI passes.", 'CI completed with failures.', true],
  ['Waiting for CI.', 'All queued checks passed.', false],
  ['Waiting for review.', 'Reviewed the code and opened the PR.', true],
  ['Waiting for review.', 'Reviewed the README and opened the PR.', true],
  ['Waiting for review.', 'I just reviewed the code and opened the PR.', true],
  ['Waiting for approval.', 'Sam reviewed the code and requested changes.', true],
  ['Waiting for review.', 'Sam reviewed the code.', false],
  ['Waiting for review.', 'Reviewed by Sam.', false],
  ["I'll check #12 once it is approved.", 'Merged the docs fix.', true],
  ["I'll check #12 once it is approved.", 'PR #12 was approved.', false],
  ['Waiting for CI on #12.', 'Opened PR #13: CI passed.', true],
  ['Waiting for CI on #12.', 'CI: passed.', false],
  ['Waiting for CI.', "Opened PR #12: CI hasn't passed.", true],
  ['The build is still going.', 'Opened the PR.', true],
  ['The build is still going.', 'The build passed.', false],
  ['Parked until Apple answers.', 'Merged the docs fix.', true],
  ['Parked until Apple answers.', 'Apple answered: approved.', false],
  ['Nothing more to do here until the certificate arrives.', 'Merged the docs fix.', true],
  ['Nothing more to do here until the certificate arrives.', 'The certificate arrived. Installed it.', false],
  ['Waiting for the release.', 'The release notes are out of date.', true],
  ['Waiting for the release.', 'The release is out.', false],
  ['Waiting for the server to start.', 'Fixed and tested the client.', true],
  ['Waiting for the server to start.', 'Fixed and tested. The server failed to start.', true],
  ['Waiting for the server to start.', 'Fixed and tested. The server failed to start. The app is up.', true],
  ['Waiting for the server to start.', 'Fixed and tested. Startup failed again.', true],
  ['Waiting for the server to start.', 'Fixed and tested. The server is still starting.', true],
  ['Waiting for the server to start.', 'The server failed to start. The server is ready. Fixed and tested.', false],
  ['Waiting for the server to start.', 'The server is up. Fixed and tested.', false],
  ['Waiting for the subagents to finish.', 'Some reviews are in.', true],
  ['Waiting for the subagents to finish.', 'All three reviews are in progress.', true],
  ['Waiting for the subagents to finish.', 'All three reviews are in: no changes needed.', false],
  ["I'll set the flag when the app starts.", 'Set the timer.', true],
  ["I'll set the flag when the app starts.", 'I need to set the flag.', true],
  ["I'll set the logging flag when the app starts.", 'Set the logging flag: TODO.', true],
  ["I'll fix the login bug when the app starts.", 'The app is up. Fixed the login bug.', false],
  ["I'll restart the app when the server starts.", 'I successfully restarted the app.', false],
  ["I'll verify the fix once the server starts.", 'Verified the docs.', true],
  ["I'll verify the login flow once the server starts.", 'Verified the login flow diagram. The server failed to start.', true],
  ["I'll verify the login flow once the server starts.", 'Verified the login flow diagram.', true],
  ["I'll check the logs after the deploy.", 'Deployed and checked the docs.', true],
  ["I'll check the logs after the deploy.", 'Checked the logs first, then deployed.', true],
  ["I'll check the production logs after the deploy.", 'Deployed. Checked the production logs beforehand.', true],
  ["I'll check the logs after the deploy.", 'Checked the logs after I deployed.', false],
  ["I'll push after the review.", 'Reviewed but not pushed.', true],
  ['Waiting for the server to start.', 'Fixed and tested.', false],
  ['Waiting for the subagents to finish.', 'All three reviews are in.', false],
  ["I'll set the flag when the app starts.", 'Set the flag at start. Released.', false],
  ["I'll verify the fix once the server starts.", 'Verified the fix. Released.', false],
  ["I'll test it once the server is up.", 'Tested it; it works.', false],
  ['Waiting for CI.', 'Opened PR #12: CI passed.', false],
  ['Waiting for the agents to finish.', 'The agents finished: no changes needed.', false],
  ['Waiting for the agents to finish.', 'The agents finished with no changes needed.', false],
  ["I'll check the logs after the deploy.", 'Deployed and checked the logs.', false],
  ["I'll check the logs after the deploy.", 'Deployed and checked the logs with no errors.', false],
  ["I'll push after the review.", 'Reviewed and pushed.', false],
]) test(`promiseOf: ${content} / ${summary}`, () => {
  const said = ev('assistant.message', { content }), done = ev('session.task_complete', { summary });
  assert.equal(promiseOf([said]), content);
  for (const work of [[], [ev('tool.execution_start', { toolName: 'bash' })]]) {
    assert.equal(promiseOf([said, ...work, done]), waiting ? content : null);
  }
});

test('promiseOf: a wait for news from outside outlives other work, until newer words are about it', () => {
  const said = (content) => ev('assistant.message', { content }), done = (summary) => ev('session.task_complete', { summary });
  const asked = (content) => ev('user.message', { content }), tool = ev('tool.execution_start', { toolName: 'bash' }), woken = ev('system.notification');
  const cases = (wait, ask, words) => [[said(wait), asked(ask), tool, said(words)], [said(wait), asked(ask), tool, done(words)], [said(wait), asked(ask), said('Looking.'), tool, said(words), done('Finished.')]];
  for (const [wait, other, news] of [
    ['Waiting for the release.', ['Merged the docs fix.', 'Published the docs page.', 'Updated the release notes.', 'Cancelled the stale CI run and fixed the docs.', 'Closed #9 as superseded by #10.', 'Fixed the docs. Nothing else is left on the docs.', 'Fixed the docs. The release is not out yet.',
      'Fixed the docs. Ran npm test: all pass.', 'Bumped lodash to 4.17.21.', 'Installed the linter and fixed the docs.', 'The page scores 99.5 now.', 'The docs site is live.'],
      ['The release is out and the fix is in it.', 'Released in 1.2.0.', 'Yes, v1.2.0 is available on npm and the fix works.', 'The release finished. The fix works in the installed app.', 'Yes. Installed v1.2.0; the fix works.', 'Deployed v1.2.0 on both Macs.', 'The fix is in v1.2.0 and works.', 'I am no longer waiting for the release.', 'The release was cancelled.', 'Fixed the docs. Nothing is left.', 'The fix is live.', 'Published to the App Store.', 'All done. The card is closed.']],
    ["Merged. I'll check it once it ships.", ['Merged the docs fix.'], ['v1.2.0 is out.', "It's live now.", 'Checked it: the fix works.']],
    ["I'll tell you when the release is out.", ['Fixed the docs.'], ['It shipped.']],
    ["Merged #12. I'll check the site once it is released.", ['Checked the links in the docs.'], ['Checked the site. The fix works.']],
    ["I'll verify it after the deploy.", ['Fixed the docs.'], ['Verified on the site: the new page loads.']],
    ['Waiting for the deploy to finish.', ['Merged the docs fix.'], ['Deploy succeeded. The page loads.']],
    ['Parked until Apple answers.', ['Merged the docs fix.'], ['Apple answered.', 'They approved it.']],
    ['Waiting for approval from Apple.', ['Merged the docs fix.', 'Fixed the Apple sign-in button.'], ['Apple said yes.']],
    ['Parked until the vendor replies.', ['Merged the docs fix.'], ['The vendor sent the file.']],
    ['Nothing more to do here until the certificate arrives.', ['Merged the docs fix.'], ['Installed the certificate.']],
  ]) {
    for (const words of other) {
      for (const history of [...cases(wait, 'Also fix the docs.', words), [said(wait), woken, tool, said(words)]]) assert.equal(promiseOf(history) != null, true, `${wait} / ${words}`);
    }
    for (const words of news) {
      for (const history of [...cases(wait, 'Any news?', words), [said(wait), woken, tool, said(words)]]) assert.equal(promiseOf(history), null, `${wait} / ${words}`);
      assert.equal(promiseOf([said(wait), asked('Also fix the docs.'), said(other[0]), asked('Any news?'), said(words), asked('And a typo.'), said('Fixed the typo.')]), null, `${wait} / ${words}, then more work`);
    }
  }
  assert.equal(promiseOf([said('Waiting for the release.'), asked('Also fix the docs.'), said('Merged the docs fix.')]), 'Waiting for the release.', 'listed with the words of the wait');
  const out = asked('Is the release out?');
  assert.equal(promiseOf([said('Waiting for the release.'), out, said('Checking.'), tool, said('Yes, and the fix works.')]), null, 'an answer about it');
  for (const end of [[said('Not yet.')], [said('Checking.'), tool, said('Not yet.')], [said('Let me look at the release.'), tool, said('It is not out yet.')], [said('Not yet.'), asked('Fix the docs.'), said('Fixed the docs.')]]) assert.ok(promiseOf([said('Waiting for the release.'), out, ...end]), 'an answer that it is still to come');
  for (const stop of ['Never mind, stop.', 'close out', 'ok, stop waiting for it']) assert.equal(promiseOf([said('Waiting for the release.'), asked(stop), said('Stopped.')]), null, stop);
  // The clean-up keeps a session whose pull request is open by itself, and these end when it merges, whatever the agent then says.
  for (const wait of ['Opened #12. Waiting for review.', 'Waiting for #12 to merge.', "Opened PR #12. Waiting for Sam's approval of #12.", 'Waiting for the reviewer to approve #12.']) assert.equal(promiseOf([said(wait), asked('Merge it.'), tool, said('Squash-merged and deleted the branch.')]), null, wait);
  // A task summary can be all the agent says in a turn.
  const only = [asked('Fix it.'), tool, done('Merged #12. Waiting for the release.')];
  for (const next of [asked('Also fix the docs.'), woken]) assert.equal(promiseOf([...only, next, tool, said('Fixed the docs.')]), 'Waiting for the release.');
  assert.equal(promiseOf([...only, asked('Never mind.'), tool, said('Fixed the docs.')]), null);
  assert.equal(promiseOf([said('Waiting for the release.'), asked('Is the release out?'), tool, done('Yes. The fix works.')]), null);
  for (const [wait, go, words] of [
    ['PR #12 is open. Waiting for your approval before I push.', 'yes, go ahead', 'Pushed to main. All done.'],
    ['Waiting for your approval to delete the old branches.', 'go ahead', 'Deleted the 14 old branches.'],
    ['The plan is above. Waiting for approval.', 'looks good', 'Done. The settings page now uses the new layout.'],
    ['I will start once you approve.', 'ok', 'Built it. Tests pass.'],
    ['Waiting for your answer.', 'the second one', 'Fixed the docs.'],
  ]) {
    for (const history of cases(wait, go, words)) assert.equal(promiseOf(history), null, `${wait} / ${go}`);
    assert.ok(promiseOf([said(wait), woken, tool, said('Fixed the docs.')]), `${wait} / nobody wrote`);
  }
  for (const own of ['Waiting for the tests to finish.', 'Alarm set for 07:30.', "I'll look at the release at 9am.", 'Waiting for Docker to start.']) assert.equal(promiseOf([said(own), asked('Fix the docs.'), said('Fixed the docs.')]), null, own);
  assert.equal(promiseOf([said('Waiting for the review.'), tool, said('Fixed the docs.')]), null, 'words said on the way, in a turn that went on');
});

test('promiseOf: a long history with many open waits is read quickly', () => {
  const words = 'The page now loads its list in one request, and the older path stays for the Macs that need it. '.repeat(6);
  const lines = Array.from({ length: 400 }, (_, i) => [ev('user.message', { content: 'Next.' }), ev('assistant.message', { content: `${words}Opened #${i + 1}. Waiting for ${i % 2 ? 'the release' : `Vendor${i} approval`}.` })]).flat();
  const start = performance.now();
  assert.equal(promiseOf(lines), 'Waiting for the release.');
  assert.ok(performance.now() - start < 5000, `took ${Math.round(performance.now() - start)} ms`);
});

test('promiseOf: only what was still to come when the agent finished', () => {
  const said = (content) => ev('assistant.message', { content });
  const done = (summary) => ev('session.task_complete', { summary });
  const tool = (toolName) => ev('tool.execution_start', { toolCallId: toolName, toolName });
  assert.equal(promiseOf([said("I'll run the tests now."), tool('bash'), said(''), tool('task_complete'), done('Fixed and released.')]), null, 'the work it announced is done');
  for (const t of ["Merged. I'll look at the release at 9am.", 'Merged. Still waiting for the release.', "I'll tell you as soon as the release ships.", "Still waiting for the release; I'll post the result."]) {
    assert.ok(promiseOf([said(t), tool('sql')]), t);
    assert.ok(promiseOf([said(t), tool('sql'), tool('task_complete'), done('Merged the fix.')]), t);
  }
  for (const t of ["I'll check in the morning.", "I'll look again later.", "I'll check after the release.", "I'll check back every hour.", "I'll check again next week.", "I'll keep you posted.", "I'll follow up on the release.", "I'll keep an eye on the release.", "I'm watching the release; I'll merge the rest.", "I'll look at 9am."]) {
    assert.ok(promiseOf([said(t), tool('sql')]), t);
    assert.ok(promiseOf([said(t), tool('sql'), done('Merged the fix.')]), t);
  }
  for (const [t, end] of [['Waiting for CI to finish.', 'CI passed. Merged and released.'], ['CI is still pending.', 'CI passed, merged.'], ["I'll merge once CI passes.", 'CI passed and it is merged.'], ["I'll run the tests when the build finishes.", 'Fixed and released.'],
    ['Checking again in 2 minutes.', 'Released.'], ["Tests pass, so I'll push and share the result.", 'Pushed and released.'], ["I'll run the tests again.", 'Fixed and released.'], ['Still waiting for the release.', 'Released.']]) assert.equal(promiseOf([said(t), tool('bash'), done(end)]), null, t);
  for (const [t, end] of [["I'll open the PR after that.", 'Merged PR #12.'], ["After that, I'll update the docs.", 'Fixed the bug and the docs. Released.'], ["I'll run the tests after this edit.", 'Fixed and released.'], ["I'll fix it after reading the file.", 'Fixed and released.'], ["I'll check the logs after the restart.", 'Fixed and released.'],
    ["I'll merge #12 once CI passes.", 'Merged.'], ["I'll merge #12 once CI passes.", 'Merged and released.'], ['Waiting for CI on #12.', 'CI passed. Merged.'], ['Waiting for CI to finish.', 'Fixed the crash. CI passed with no failures.'], ['Waiting for CI to finish.', 'CI: passed.'], ['Waiting for CI to finish.', 'All tests pass.'],
    ['Waiting for the tests to finish.', 'Tests: 40 passed.'], ["I'll run the tests until they pass.", 'Fixed. All tests pass.'], ['Waiting for the vendor.', 'The vendor answered.'], ["I'll merge once CI passes.", 'Merged PR #12.'], ['Waiting for CI to finish.', 'Merged PR #12.'], ['Waiting for the tests to finish.', 'All tests pass. Pushed the fix.'], ['Checking again in 2 minutes.', 'CI passed. Merged.'],
    ['Waiting for the build.', 'The build finished. Fixed.'], ['Waiting for the install to finish.', 'Installed and fixed.'], ["I'll write the report once the agents finish.", 'Wrote the report.'], ["I'll push once the lint is clean.", 'Pushed the fix.'],
    ["I'll split this in 2 commits.", 'Pushed both commits.'], ["I'll look at 3 files first.", 'Fixed and released.'], ["I'll fix the pending badge.", 'Fixed the badge.'], ["I'll fix the watch mode.", 'Fixed watch mode.']]) assert.equal(promiseOf([said(t), tool('bash'), done(end)]), null, t);
  for (const [t, end] of [["I'll verify the release once it is out.", 'Verified the fix locally and merged it.'], ["I'll test it on the phone when it ships.", 'Tested locally. Merged.'], ["I'll verify it when CI passes.", 'Verified locally. Opened the PR.'], ["I'll review it again when Sam answers.", 'Reviewed the change.'],
    ["Tested locally. I'll test it on the phone once it ships.", 'Tested locally and merged.'], ['Waiting for review.', 'The PR can be merged.'], ['Waiting for approval.', 'It must be approved by Sam.'], ["I'll check the release when it ships.", 'It can be released now.'], ['Waiting for the release.', 'The release is being published.'],
    ['Waiting for Sam to check the tests.', 'All tests pass.'], ["I'll fix the rest when Sam answers.", 'Fixed the first half.'], ["I'll look at 9 PT.", 'Merged.'], ["I'll look by 5 today.", 'Merged.'], ["I'll check the release when it ships.", "Merged. It hasn't shipped yet."], ["I'll look at the release once it is out.", "Merged. The release hasn't been published yet."], ["I'll look again when CI passes.", "CI hasn't passed yet."], ["I'll check #12 once it is approved.", 'Merged #11 and opened #12.'],
    ['Waiting for approval.', "Tests pass. The PR hasn't been approved."], ['Waiting for the release.', 'Nothing is released yet.'], ['Waiting for CI on #12.', 'Released 1.4 and opened #12.'], ["I'll leave it running and report the result.", 'Merged the fix.'], ["I'll look at 9am.", 'Released.']]) {
    assert.ok(promiseOf([said(t), done(end)]), t);
    assert.ok(promiseOf([said(t), tool('bash'), done(end)]), t);
  }
  // An event the agent waits for is not its own next step, and what it had already reported is not news.
  for (const [t, end] of [["I'll check it after it ships.", 'Merged the fix.'], ["I'll verify it after the 1.5 release.", 'Merged the fix.'], ["I'll look again after it is approved.", 'Opened the PR.'], ["I'll check it after the PR merges.", 'Opened the PR.'], ["I'll merge after QA signs off.", 'Opened the PR.'],
    ["I already verified the fix locally. I'll verify the fix once the server starts.", 'Verified the fix locally without a server.'],
    ["Merged #12, and I'll look again once CI on main passes.", 'Merged #12.'], ["The fix is merged and I'll verify it when CI on main passes.", 'Merged the fix.'], ['Merged #12 and waiting for CI on main to finish.', 'Merged #12.'], ['Merged the fix, waiting for CI on main.', 'Merged the fix.'], ['Merged the fix. Waiting for CI on main.', 'Merged the fix.']]) {
    assert.ok(promiseOf([said(t), done(end)]), t);
    assert.ok(promiseOf([said(t), tool('bash'), done(end)]), t);
  }
  assert.ok(promiseOf([said("I'll check it after it ships."), tool('bash')]));
  // A named person, tool or service has answered once the summary says so, or says the step that needed them is done.
  for (const [t, end] of [["I'll merge when Sam approves.", 'Merged PR #12.'], ["Waiting for Sam's review.", 'Merged PR #12.'], ['Waiting for Copilot to review.', 'Addressed the review and merged PR #12.'], ['Waiting for Playwright tests to finish.', 'All tests pass. Merged.'],
    ['Waiting for Docker to start.', 'Docker is ready. Fixed and released.'], ['Waiting for Vercel to deploy.', 'Deployed.'],
    ["Merged #11, and I'll merge #12 once CI passes.", 'Merged #12.']]) {
    assert.equal(promiseOf([said(t), done(end)]), null, t);
    assert.equal(promiseOf([said(t), tool('bash'), done(end)]), null, t);
  }
  for (const t of ["I'll look again soon.", "I'll revisit this soon.", "I'll check it after lunch.", "I'll merge after Sam looks.", "I'll merge after the vendor confirms.", "I'll be back soon."]) {
    assert.ok(promiseOf([said(t), tool('sql')]), t);
    assert.ok(promiseOf([said(t), tool('sql'), done('Merged the fix.')]), t);
  }
  for (const [t, end] of [['Still waiting for the release.', 'Merged, not released yet.'], ['Waiting for review.', 'Tests passed. Opened the PR.'], ['Waiting for the vendor.', 'Released.'], ['Merged. CI on main is still pending.', 'Merged the fix.']]) assert.ok(promiseOf([said(t), tool('bash'), done(end)]), t);
  assert.equal(promiseOf([said("I'll look at 9am."), ev('user.message'), tool('bash'), done('Looked at 9am. All good.')]), null, 'a later turn kept it');
  assert.equal(promiseOf([said("I'll look at 9am."), ev('user.message'), said('Looked. All good.')]), null);
  assert.equal(promiseOf([said("I'll look at 9am."), ev('user.message'), ev('abort', { reason: 'user_initiated' })]), "I'll look at 9am.", 'a turn that said nothing settles nothing');
  assert.equal(promiseOf([said("I'll look at 9am."), tool('task_complete'), done('Merged.')]), "I'll look at 9am.");
  assert.equal(promiseOf([said('Merged.'), done('Still waiting for the release')]), 'Still waiting for the release');
  assert.equal(promiseOf([said('Done.'), ev('assistant.message', { content: "I'll look at 9am" }, { agentId: 'sub' })]), null, "a subagent's words are not the agent's");
});

test('an unsent composer draft is read from disk', () => {
  const d = (text) => ({ key: `session-composer-draft:${SID}`, value: JSON.stringify({ state: { promptText: text }, version: 1 }) });
  assert.equal(draftText(d('  ').value), '');
  assert.deepEqual(draftsOf([d('half a thought'), d('')]), [{ key: `session-composer-draft:${SID}`, session: SID, text: 'half a thought' }]);
  assert.equal(draftsOf(null), null, 'an unreadable store stays unreadable');
});

test('a draft recorded before the restart that is not back after is reported, with its text kept', () => {
  const st = (drafts) => ({ at: new Date(NOW).toISOString(), sessions: [], trees: {}, automations: [], drafts });
  const a = { key: `workspace-tabs draft ${SID}`, session: SID, text: 'half a thought' };
  const b = { key: 'home-composer-draft:main', session: null, text: 'another' };
  assert.equal(compareStates(st([a, b]), st([{ ...a, text: 'half a thought, edited' }, b])).ok, true, 'back, edited since');
  const lost = compareStates(st([a, b]), st([b])).problems;
  assert.deepEqual(lost.map((p) => [p.what, p.session]), [['draft-lost', SID]]);
  assert.match(lost[0].why, /before\.drafts/);
  assert.deepEqual(compareStates(st([a]), st(null)).problems.map((p) => p.what), ['drafts-unreadable']);
  assert.equal(compareStates(st(null), st(null)).ok, true, 'a snapshot without drafts compares as before');
});

const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
test('uncommitted and untracked files and the branch are compared before and after', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-g-'));
  try {
    git(d, 'init', '-q', '-b', 'work'); git(d, 'config', 'user.email', 'a@b'); git(d, 'config', 'user.name', 'a');
    fs.writeFileSync(path.join(d, 'a.txt'), '1'); git(d, 'add', '.'); git(d, 'commit', '-qm', 'one');
    fs.writeFileSync(path.join(d, 'a.txt'), '2'); fs.writeFileSync(path.join(d, 'new.txt'), 'x');
    const b = gitState(d);
    assert.equal(b.branch, 'work'); assert.equal(b.files, 2);
    assert.deepEqual(gitState(d), b);
    const st = (tree) => ({ sessions: [{ id: SID, title: 't', mode: 'autopilot' }], trees: { [SID]: tree }, automations: [] });
    assert.equal(compareStates(st(b), st(gitState(d))).ok, true);
    fs.unlinkSync(path.join(d, 'new.txt'));
    assert.equal(compareStates(st(b), st(gitState(d))).problems[0].what, 'files-changed');
    assert.equal(gitState(path.join(d, 'nope')), null);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('after a restart a missing session, a lost branch or an unarmed schedule is reported', () => {
  const before = { sessions: [{ id: SID, title: 't', mode: 'plan' }, { id: 'b'.repeat(8), title: 'u', mode: null }], trees: { [SID]: { path: '/x', branch: 'w', status: 's' } }, automations: [{ id: 'au', paused: false, next_run_at: 'z' }, { id: 'ap', paused: false, next_run_at: 'z' }] };
  const after = { sessions: [{ id: SID, title: 't', mode: 'plan' }], trees: { [SID]: { path: '/x', branch: 'other', status: 's' } }, automations: [{ id: 'au', paused: false, next_run_at: null }] };
  assert.deepEqual(compareStates(before, after).problems.map((p) => p.what), ['session-missing', 'branch-changed', 'schedule-unarmed', 'schedule-missing']);
  assert.equal(compareStates(before, before).ok, true);
});

test('after a restart a schedule that fell due and did not run is reported; one that ran or is not yet due is not', () => {
  const at = '2026-12-05T01:00:00Z';
  const au = (id, next) => ({ id, paused: false, next_run_at: next });
  const before = { sessions: [], trees: {}, automations: [au('ran', '2026-12-05T00:50:00Z'), au('stuck', '2026-12-05T00:50:00Z'), au('later', '2026-12-05T01:30:00Z'), au('just', '2026-12-05T00:59:30Z')] };
  const after = { at, sessions: [], trees: {}, automations: [au('ran', '2026-12-05T01:20:00Z'), au('stuck', '2026-12-05T00:50:00Z'), au('later', '2026-12-05T01:30:00Z'), au('just', '2026-12-05T00:59:30Z')] };
  assert.deepEqual(compareStates(before, after).problems.map((p) => `${p.what} ${p.why.split(' ')[1]}`), ['schedule-missed stuck']);
});

test('per-session drafts inside workspace-tabs are drafts; empty ones are not', () => {
  const tabs = { key: 'workspace-tabs', value: JSON.stringify({ state: { workspaceSessions: {
    'aaaaaaaa-1111-2222-3333-444444444444': { sessionId: 'aaaaaaaa-1111-2222-3333-444444444444', draftPrompt: 'otherwise, half a thought', draftAttachments: [] },
    'bbbbbbbb-1111-2222-3333-444444444444': { sessionId: 'bbbbbbbb-1111-2222-3333-444444444444', draftPrompt: '  ', draftAttachments: [] },
    'cccccccc-1111-2222-3333-444444444444': { sessionId: 'cccccccc-1111-2222-3333-444444444444', draftPrompt: '', draftAttachments: [{ name: 'shot.png' }] },
  } }, version: 5 }) };
  const d = tabDrafts([tabs, { key: 'other', value: '{}' }]);
  assert.deepEqual(d.map((x) => x.key.slice(-36, -28)), ['aaaaaaaa', 'cccccccc']);
  assert.deepEqual(draftsOf([tabs]).map((x) => [x.session.slice(0, 8), x.text]), [['aaaaaaaa', 'otherwise, half a thought'], ['cccccccc', '1 attachment(s)']], 'each is recorded for the check after');
});

test('a queued message still undelivered a day after it was typed is stale; a fresh one is not', () => {
  const now = Date.parse('2026-11-19T05:00:00Z');
  const rows = [{ key: 'session-queued-restart-recovery:34c6f98e-cbf9-44e5-ae9a-d0c524a64f08:main', value: JSON.stringify({ messages: [
    { text: 'was not me!!!', createdAt: '2026-11-12T21:31:55.895Z', messageId: 'm1' },
    { text: 'just now', createdAt: '2026-11-19T04:50:00Z', messageId: 'm2' },
  ] }) }, { key: 'session-queued-restart-recovery-steering-cancellations', value: '{}' }];
  assert.deepEqual(staleQueued(rows, now), [{ session: '34c6f98e-cbf9-44e5-ae9a-d0c524a64f08', id: 'm1', createdAt: '2026-11-12T21:31:55.895Z', text: 'was not me!!!' }]);
});

test('a session archived before the restart, and its schedule, are expected (#902)', () => {
  const before = { sessions: [{ id: 'aaaaaaaa1', mode: 'x' }, { id: 'bbbbbbbb2', mode: 'x' }], trees: { aaaaaaaa1: { path: '/w', branch: 'm', status: '' } }, automations: [{ id: 'auto1', session_id: 'aaaaaaaa1', next_run_at: null, paused: false }], drafts: [] };
  const after = { at: new Date().toISOString(), sessions: [{ id: 'bbbbbbbb2', mode: 'x' }], trees: {}, automations: [], drafts: [], archived: ['aaaaaaaa1'] };
  assert.equal(compareStates(before, after).ok, true);
  assert.equal(compareStates(before, { ...after, archived: [] }).ok, false, 'without the archive it is still a problem');
});
