import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { assertInventory, createPlan, reference, selectJob, verifyRecordings } from '../scripts/native-plan.mjs';

// Deliberately synthetic verifier inputs, never presented as native execution or footage.
function recordings() {
  return createPlan().jobs.map((job) => {
    const artifacts = [];
    const cases = job.expected.map((expected) => {
      const attachments = expected.attachments;
      for (const attachment of attachments) {
        const shot = expected.shots.find((shot) => shot.label === attachment.name || shot.name === `${attachment.name}.png`);
        artifacts.push({
          name: attachment.type === 'public.png' ? `${attachment.name}.png` : attachment.name,
          method: expected.method, bytes: 10, ...(shot ? { width: shot.width, height: shot.height } : {}),
        });
      }
      if (['fold', 'duo'].includes(job.family)) {
        artifacts.push(...expected.shots.map((shot) => ({ ...shot, method: expected.method, bytes: 10 })));
      }
      return { method: expected.method, result: expected.result, seconds: 1,
        contexts: /^(Feel|Duo)Tests\//.test(expected.method) ? [{ job: job.id, method: expected.method, scenario: job.scenario }] : [],
        activities: [...job.scenes, ...job.checks.find(({ method }) => method === expected.method).titles],
        attachments,
      };
    });
    if (job.movie) artifacts.push({ name: job.movie.name, movie: true, bytes: 100 });
    return { job: job.id, seconds: 550, producers: job.producer, shutdown: 'verified-owned', movieSeconds: 12.9,
      attempts: [{ job: job.id, cases, artifacts }],
    };
  });
}
const reject = (mutate, pattern) => {
  const proof = recordings();
  mutate(proof);
  assert.throws(() => verifyRecordings(proof), pattern);
};

test('the measured plan preserves all original families, delegated skips and complete finite fixture states', () => {
  assertInventory();
  const plan = createPlan();
  const result = verifyRecordings(recordings());
  assert.equal(result.originalRecords, 65);
  assert.equal(reference.cases.filter(({ family }) => family === 'app').length, 47);
  const delegated = plan.jobs.filter(({ family }) => family === 'app').flatMap(({ expected }) => expected).filter(({ result }) => result === 'skipped');
  assert.equal(delegated.length, 9);
  for (const posture of ['open', 'half open']) for (const hour of ['13', '22']) {
    const routes = plan.jobs.filter((job) => job.family === 'fold' && job.scenario.posture === posture && job.scenario.hour === hour)
      .flatMap((job) => job.scenario.routes);
    assert.deepEqual(routes.sort(), ['chat', 'house', 'mac', 'part']);
    const scenes = plan.jobs.filter((job) => job.family === 'fold' && job.scenario.posture === posture && job.scenario.hour === hour)
      .flatMap((job) => job.scenes);
    assert.equal(scenes.length, 10);
    assert.equal(new Set(scenes).size, 10);
  }
  for (const hour of ['13', '22']) {
    const house = selectJob(`duo-houses-${hour}`);
    assert.equal(house.expected[0].shots.length, 8); // All four fixtures, shut and open, at this hour.
    assert.deepEqual(selectJob(`feel-screens-${hour}`).scenario.routes, ['house', 'part', 'mac', 'chat']);
  }
  assert.deepEqual(JSON.parse(readFileSync(new URL('../app/UITests/NativeCases.json', import.meta.url))), plan);
});

test('one strict CI selector rejects empty, unknown, malformed and inconsistent scenario/selector input', () => {
  for (const id of [undefined, '', ' ', 'feel-screens-99', 'feel-screens-13,feel-screens-22', 'HousesitterUITests/FeelTests', '{}']) {
    assert.throws(() => selectJob(id), /Native proof:/);
  }
  const plan = createPlan();
  plan.jobs.find(({ id }) => id === 'feel-screens-13').scenario.hour = '99';
  assert.throws(() => assertInventory(plan), /inconsistent/);
  const omitted = createPlan();
  omitted.jobs = omitted.jobs.filter(({ family }) => family !== 'off-network');
  assert.throws(() => assertInventory(omitted), /inventory/);
  const selector = createPlan();
  selector.jobs[0].selectors.push('HousesitterUITests/AppUITests/testDoesNotExist');
  assert.throws(() => assertInventory(selector), /inconsistent/);
});

test('missing, extra, duplicate, nonexistent, skipped and scenario-inconsistent native records fail closed', () => {
  reject((proof) => proof.pop(), /missing jobs/);
  reject((proof) => proof.push(proof[0]), /duplicate recording/);
  reject((proof) => { proof[0].attempts[0].cases.pop(); }, /missing\/extra/);
  reject((proof) => { proof[0].attempts[0].cases[1] = proof[0].attempts[0].cases[0]; }, /duplicate method/);
  reject((proof) => { proof[0].attempts[0].cases[0].method = 'AppUITests/testDoesNotExist()'; }, /method/);
  reject((proof) => { proof[0].attempts[0].cases[0].result = 'skipped'; }, /no new skips/);
  reject((proof) => { proof.find(({ job }) => job === 'feel-screens-13').attempts[0].cases[0].contexts = []; }, /scenario/);
  reject((proof) => { proof.find(({ job }) => job === 'feel-screens-13').attempts[0].cases[0].contexts[0].scenario = { hour: '22' }; }, /scenario/);
  reject((proof) => { const actual = proof.find(({ job }) => job === 'duo-houses-13').attempts[0].cases[0]; actual.contexts.push(actual.contexts[0]); }, /scenario/);
});

test('each state needs its actual checks and named real exported attachments, not just global method equality', () => {
  reject((proof) => { proof.find(({ job }) => job === 'fold-open-13-chat').attempts[0].cases[0].activities.shift(); }, /missing scene/);
  reject((proof) => { proof.find(({ job }) => job === 'fold-open-13-chat').attempts[0].cases[0].activities.pop(); }, /scenario checks/);
  reject((proof) => { proof.find(({ job }) => job === 'feel-screens-13').attempts[0].cases[0].attachments = []; }, /attachment records/);
  reject((proof) => { proof.find(({ job }) => job === 'feel-clock').attempts[0].artifacts.pop(); }, /screenshot|exported attachments/);
  reject((proof) => { proof.find(({ job }) => job === 'duo-houses-13').attempts[0].artifacts[0].width++; }, /dimension/);
  reject((proof) => { const attempt = proof.find(({ job }) => job === 'duo-houses-13').attempts[0]; attempt.artifacts.push(attempt.artifacts[0]); }, /duplicate/);
  reject((proof) => { proof[0].attempts[0].artifacts.find(({ movie }) => movie).movie = false; }, /real midnight movie/);
  reject((proof) => { proof[0].movieSeconds = 0; }, /real midnight movie/);
  reject((proof) => { proof[0].seconds = 600; }, /below 600/);
  reject((proof) => { proof[0].producers = []; }, /producer/);
});

test('raw attempts are retained and an exact failure-only retry cannot hide unrun tests', () => {
  const proof = recordings();
  const recording = proof.find(({ job }) => job === 'duo-chat');
  const first = recording.attempts[0];
  recording.attempts.push(structuredClone(first));
  first.cases[0].result = 'failed';
  assert.equal(verifyRecordings(proof).jobs, createPlan().jobs.length);
  assert.equal(first.cases[0].result, 'failed');
  reject((proof) => {
    const recording = proof.find(({ job }) => job === 'duo-chat');
    recording.attempts[0].cases[0].result = 'failed';
    recording.attempts.push({ job: recording.job, cases: [], artifacts: [] });
  }, /no-test retry/);
  reject((proof) => { proof[0].attempts.push(structuredClone(proof[0].attempts[0])); }, /unneeded/);
});

test('the actual reader retains repeated original methods and rejects unfinished/no-case native logs', () => {
  const python = spawnSync('python', ['-c', `
import runpy
from pathlib import Path
from unittest.mock import patch
m=runpy.run_path('scripts/native-results.py')
text="""Test Case '-[HousesitterUITests.FeelTests testEveryScreen]' started.
    t = 1.0s HOUSESITTER_NATIVE_CONTEXT {"job":"feel-screens-13","method":"FeelTests/testEveryScreen()","scenario":{"hour":"13"}}
Test Case '-[HousesitterUITests.FeelTests testEveryScreen]' passed (1.0 seconds).
Test Case '-[HousesitterUITests.FeelTests testEveryScreen]' started.
Test Case '-[HousesitterUITests.FeelTests testEveryScreen]' passed (2.0 seconds).
"""
with patch.object(Path,'read_text',return_value=text):
    cases=m['log_cases'](Path('test.log'),Path('.'))
assert len(cases)==2 and cases[0]['seconds']==1 and cases[1]['seconds']==2
assert cases[0]['contexts'][0]['job']=='feel-screens-13'
with patch.object(Path,'read_text',return_value=text.splitlines()[0]):
    try: m['log_cases'](Path('test.log'),Path('.'))
    except ValueError: pass
    else: raise AssertionError('unfinished case accepted')
with patch.object(Path,'rglob',return_value=iter([])):
    try: m['read_cases'](Path('.'))
    except ValueError: pass
    else: raise AssertionError('no cases accepted')
`], { encoding: 'utf8' });
  assert.equal(python.status, 0, python.stderr);
});
